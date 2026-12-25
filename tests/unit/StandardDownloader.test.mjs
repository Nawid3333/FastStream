import {describe, expect, it, vi} from 'vitest';
import {FirstByteWait} from '../../chrome/player/network/FirstByteWait.mjs';
import {PageFetch} from '../../chrome/player/network/PageFetch.mjs';
import {StandardDownloader} from '../../chrome/player/network/StandardDownloader.mjs';

// A downloader is free for the next download once cleanup() has run. On a successful
// response it ran after the entry's own onSuccess, so anything that went wrong in there
// left the downloader busy for good: DownloadManager never gave it another download.

describe('StandardDownloader', () => {
  it('asks for what playback waits for first, and for the rest as usual', async () => {
    // Playback's requests (HLSLoader, DashLoader, MP4Player) have priority 1000; the
    // client's downloads ahead have 0. Firefox sends a host's queued requests by priority.
    globalThis.self = globalThis;
    const fetchMock = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    try {
      for (const priority of [1000, 0]) {
        const downloader = new StandardDownloader({onDownloaderFinished: vi.fn(), countDownloaded: vi.fn()});
        downloader.run({
          priority,
          config: {},
          onAbort: vi.fn(),
          getRequest: async () => ({url: 'https://example.com/a.ts', responseType: 'arraybuffer', headers: {}}),
        });
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(priority ? 1 : 2));
        downloader.abort();
      }
      expect(fetchMock.mock.calls.map(([, init]) => init.priority)).toEqual(['high', 'auto']);

      // While its player leaves the network to a watched one, the rest goes 'low'.
      const yielding = new StandardDownloader({onDownloaderFinished: vi.fn(), countDownloaded: vi.fn(), yielding: true});
      yielding.run({
        priority: 0,
        config: {},
        onAbort: vi.fn(),
        getRequest: async () => ({url: 'https://example.com/b.ts', responseType: 'arraybuffer', headers: {}}),
      });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      yielding.abort();
      expect(fetchMock.mock.calls[2][1].priority).toBe('low');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('gives an answer 30 s to start and 10 s between its pieces, unless the download says otherwise', () => {
    globalThis.self = globalThis;
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    try {
      const configs = [{}, {timeout: 20000}, {timeout: 10000, firstByteTimeout: 10000}].map((config) => {
        const downloader = new StandardDownloader({onDownloaderFinished: vi.fn(), countDownloaded: vi.fn()});
        let loaded;
        downloader.run({priority: 0, config, onAbort: vi.fn(), getRequest: () => ({then: (go) => {
          go({url: 'https://example.com/a.ts', responseType: 'arraybuffer', headers: {}});
          loaded = downloader.loader.config;
          downloader.abort();
          return {catch: () => {}};
        }})});
        return loaded;
      });
      expect(configs.map(({timeout, firstByteTimeout}) => [timeout, firstByteTimeout])).toEqual([[10000, 30000], [20000, 30000], [10000, 10000]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('gives a first try less time where the host\'s answers begin soon, but not a load without others or through the page', async () => {
    globalThis.self = globalThis;
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const firstByteWait = new FirstByteWait();
    const manager = {onDownloaderFinished: vi.fn(), countDownloaded: vi.fn(), firstByteWait};
    const url = 'https://cdn.example/a.ts';
    /** @return {Promise<*>} How long a first try and a second may wait. */
    const waits = async (config = {}) => {
      const downloader = new StandardDownloader(manager);
      downloader.run({url, priority: 0, config, onAbort: vi.fn(), getRequest: async () => ({url, responseType: 'arraybuffer', headers: {}})});
      await vi.waitFor(() => expect(downloader.loader?.config).toBeTruthy());
      const wait = downloader.loader.config.firstByteTimeout;
      downloader.abort();
      return typeof wait === 'function' ? [wait(0), wait(1)] : wait;
    };
    try {
      expect(await waits()).toEqual([30000, 30000]);
      // As answers come. A playlist says nothing of how long a file takes to begin.
      for (const [responseType, first] of [['text', 30000], ['arraybuffer', 5000]]) {
        for (let i = 0; i < 3; i++) {
          const downloader = new StandardDownloader(manager);
          downloader.entry = {url, responseType, onSuccess: vi.fn()};
          downloader.loader = {destroy: vi.fn()};
          await downloader.onSuccess({}, {loaded: 0, loading: {start: 1000, first: 1080, body: 1100, end: 2000}}, downloader.entry);
        }
        expect(await waits()).toEqual([first, 30000]);
      }
      expect(await waits({maxRetry: 2})).toEqual([5000, 30000]);
      expect(await waits({maxRetry: 0})).toBe(30000);
      expect(await waits({firstByteTimeout: 10000})).toBe(10000);
      const routes = vi.spyOn(PageFetch, 'routes').mockReturnValue(true);
      expect(await waits()).toEqual([30000, 30000]);
      routes.mockRestore();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('notes why a download failed before its player hears of it, which may stop every downloader', () => {
    const noted = [];
    const manager = {onDownloaderFinished: vi.fn(), countDownloaded: vi.fn(), client: {problemLog: {
      failed: (entry, error) => noted.push([entry.url, entry.aborted, error.code]),
    }}};
    for (const event of ['onError', 'onTimeout']) {
      const downloader = new StandardDownloader(manager);
      // As a player that gives up does (failedToLoad).
      const entry = {url: 'https://cdn.example/4.m4s', aborted: false, onFail: vi.fn(() => downloader.abort()), onAbort: vi.fn(), getRequest: () => new Promise(() => {})};
      downloader.run(entry);
      downloader[event]({loaded: 0, loading: {start: 0}, error: {code: 403, text: 'Forbidden'}}, entry, null);
      expect(entry.onFail).toHaveBeenCalledTimes(1);
    }
    expect(noted).toEqual([['https://cdn.example/4.m4s', false, 403], ['https://cdn.example/4.m4s', false, 403]]);
  });

  it('fails at once, without a request, for a local address a stream of the internet names', async () => {
    const fetch = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const download = async (source) => {
        const manager = {onDownloaderFinished: vi.fn(), countDownloaded: vi.fn(), client: {source: {url: source}}};
        const entry = {
          url: 'http://192.168.1.1/1.ts',
          onFail: vi.fn(),
          onAbort: vi.fn(),
          getRequest: async () => ({url: 'http://192.168.1.1/1.ts', responseType: 'arraybuffer'}),
        };
        const downloader = new StandardDownloader(manager);
        downloader.run(entry);
        await new Promise((resolve) => setTimeout(resolve));
        downloader.destroy();
        return entry.onFail.mock.calls.length;
      };
      expect(await download('https://cdn.example/a.m3u8')).toBe(1);
      expect(fetch).not.toHaveBeenCalled();
      expect(await download('http://192.168.1.1/a.m3u8')).toBe(0);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('is free again after a download whose entry failed to take the response', async () => {
    const manager = {onDownloaderFinished: vi.fn(), countDownloaded: vi.fn()};
    const downloader = new StandardDownloader(manager);
    // Mid-download, as run() leaves it.
    downloader.loader = {destroy: () => {}};
    downloader.entry = {
      downloader,
      onSuccess: async () => {
        throw new Error('the entry could not store the response');
      },
    };

    const stats = {loaded: 10, loading: {start: 0}};
    await expect(downloader.onSuccess({data: new ArrayBuffer(10)}, stats, null, null)).rejects.toThrow();

    expect(downloader.canHandle({})).toBe(true);
    expect(manager.onDownloaderFinished).toHaveBeenCalledTimes(1);
  });

  // An entry whose request is still being made (a DASH segment's preprocessor) can be
  // aborted, by a seek; the request failing after that failed whatever entry the
  // downloader had by then, or threw on none.
  describe('a request that fails after its download was aborted', () => {
    /** An entry whose request fails when the test says. */
    function pendingEntry() {
      const entry = {onAbort: vi.fn(), onFail: vi.fn()};
      entry.request = new Promise((resolve, reject) => {
        entry.failRequest = reject;
      });
      entry.getRequest = () => entry.request;
      return entry;
    }

    it('leaves the download the downloader has moved on to alone', async () => {
      const downloader = new StandardDownloader({onDownloaderFinished: vi.fn(), countDownloaded: vi.fn()});
      const aborted = pendingEntry();
      downloader.run(aborted);
      downloader.abort();
      const next = pendingEntry();
      downloader.run(next);

      aborted.failRequest(new Error('the preprocessor failed'));
      await new Promise((resolve) => setTimeout(resolve));

      expect(next.onFail).not.toHaveBeenCalled();
      expect(downloader.entry).toBe(next);
    });

    it('is not an error when the downloader has nothing else', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const downloader = new StandardDownloader({onDownloaderFinished: vi.fn(), countDownloaded: vi.fn()});
      const aborted = pendingEntry();
      downloader.run(aborted);
      downloader.abort();

      aborted.failRequest(new Error('the preprocessor failed'));
      await new Promise((resolve) => setTimeout(resolve));

      expect(error).not.toHaveBeenCalled();
      expect(aborted.onFail).not.toHaveBeenCalled();
      error.mockRestore();
    });
  });

  // The same after the download: while the entry delivers (an AES-128 segment's decryption
  // is awaited), a watcher can give up on it (an hls.js seek or quality switch) or the
  // downloads can be paused. The abort cleans up at once and the manager gives the
  // downloader its next entry; the delivery's own cleanup, when it ended, ended that one
  // too, which then stayed "downloading" for good.
  describe('an abort while the entry delivers', () => {
    it('leaves the download the downloader has moved on to alone', async () => {
      const manager = {onDownloaderFinished: vi.fn(), countDownloaded: vi.fn()};
      const downloader = new StandardDownloader(manager);
      let finishDelivery;
      const delivering = {
        onAbort: vi.fn(),
        getRequest: () => new Promise(() => {}),
        onSuccess: () => new Promise((resolve) => {
          finishDelivery = resolve;
        }),
      };
      downloader.run(delivering);
      const delivery = downloader.onSuccess({data: new ArrayBuffer(1)}, {loaded: 1, loading: {start: 0}}, null, null);
      downloader.abort();
      // Free, and not delivering: the next download is not one for retire() to spare.
      expect(downloader.canHandle({})).toBe(true);
      expect(downloader.delivering).toBe(false);

      const next = {onAbort: vi.fn(), onFail: vi.fn(), getRequest: () => new Promise(() => {})};
      downloader.run(next);
      const destroy = vi.spyOn(downloader.loader, 'destroy');

      finishDelivery();
      await delivery;

      expect(downloader.entry).toBe(next);
      expect(next.downloader).toBe(downloader);
      expect(destroy).not.toHaveBeenCalled();
      // The abort's only: the next download is not reported finished.
      expect(manager.onDownloaderFinished).toHaveBeenCalledTimes(1);
    });
  });
});
