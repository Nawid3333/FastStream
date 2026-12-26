import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {PLAYBACK_PRIORITY} from '../../chrome/player/network/StandardDownloader.mjs';
import {HLSLoaderFactory as hlsLoaderFactory} from '../../chrome/player/players/hls/HLSLoader.mjs';

// What HLSLoader tells hls.js on a failure decides what it does next: the playlist loader takes no
// onAbort.

/**
 * A player with just what HLSLoader reaches.
 * @param {Object|null} [stored] - The only fragment in the client's store.
 * @return {Object} The player and its spies.
 */
function makePlayer(stored = null) {
  const getFile = vi.fn(() => ({abort() {}}));
  const requestFragment = vi.fn(() => ({abort() {}}));
  const fragments = [];
  if (stored) {
    const hlsFrag = {sn: 5, ...stored.getFrag()};
    fragments[hlsFrag.sn === 'initSegment' ? -1 : 0] = {...stored, hlsFrag};
  }
  const player = {
    source: {headers: {}},
    activeRequests: [],
    loadedManifests: new Set(),
    // HLSPlayer's sound checks (unplayableAudioStreams.test.mjs).
    withPlayableAudio: (text) => text,
    checkSegmentAudio: () => {},
    getIdentifier: (trackID, level) => `${trackID}:${level}`,
    client: {getFragment: (level, index) => fragments[index], getFragments: () => (stored ? fragments : undefined)},
    getClient: () => ({downloadManager: {getFile, getIdentifier: (details) => details.url, forgetCompletedFile: vi.fn()}}),
    // decryptionFor: null for a segment FastStream does not decrypt itself
    fragmentRequester: {requestFragment, decryptionFor: () => null},
  };
  return {player, getFile, requestFragment};
}

/**
 * The callbacks hls.js's playlist loader passes, and nothing more.
 * @return {Object}
 */
function playlistCallbacks() {
  return {onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn()};
}

/**
 * The callbacks hls.js's fragment loader passes.
 * @return {Object}
 */
function fragmentCallbacks() {
  return {onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn(), onProgress: vi.fn()};
}

/**
 * A stored init segment, as HLSPlayer.trackUpdated makes one.
 * @param {Object} hlsFrag - The hls.js fragment it wraps.
 * @return {Object}
 */
function storedInit(hlsFrag) {
  return {getFrag: () => hlsFrag};
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('HLSLoader, a download that failed', () => {
  it('reports a failed playlist as an error, with its HTTP status', () => {
    const {player, getFile} = makePlayer();
    const Loader = hlsLoaderFactory(player);
    const callbacks = playlistCallbacks();
    const context = {url: 'http://127.0.0.1/missing.m3u8', type: 'manifest', responseType: 'text'};
    new Loader().load(context, {}, callbacks);

    const [, downloadCallbacks] = getFile.mock.calls[0];
    downloadCallbacks.onFail({stats: {error: {code: 404, text: 'Not Found'}}});
    vi.advanceTimersByTime(1000);

    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    const [error, errorContext] = callbacks.onError.mock.calls[0];
    expect(error).toEqual({code: 404, text: 'Not Found'});
    expect(errorContext).toBe(context);
  });

  it('asks at playback\'s priority for a playlist, a key and a segment it has no place for', () => {
    const {player, getFile} = makePlayer();
    const Loader = hlsLoaderFactory(player);
    const frag = {sn: 5, trackID: 0, level: 0};
    new Loader().load({url: 'http://127.0.0.1/a.m3u8', type: 'level', responseType: 'text'}, {}, playlistCallbacks());
    new Loader().load({url: 'http://127.0.0.1/key', frag, keyInfo: {}, responseType: 'arraybuffer'}, {}, fragmentCallbacks());
    new Loader().load({url: 'http://127.0.0.1/seg5.ts', frag}, {}, fragmentCallbacks());
    expect(getFile.mock.calls.map((call) => call[2])).toEqual([PLAYBACK_PRIORITY, PLAYBACK_PRIORITY, PLAYBACK_PRIORITY]);
  });

  it('reports a playlist the player stopped as an error, but not one hls.js stopped', () => {
    // hls.js takes no abort of a playlist: a tab put in the background stayed at "Loading".
    const {player, getFile} = makePlayer();
    const Loader = hlsLoaderFactory(player);
    const [stopped, given] = [playlistCallbacks(), playlistCallbacks()];
    new Loader().load({url: 'http://127.0.0.1/a.m3u8', type: 'manifest'}, {}, stopped);
    getFile.mock.calls[0][1].onAbort({stats: {}});
    const loader = new Loader();
    loader.load({url: 'http://127.0.0.1/b.m3u8', type: 'level'}, {}, given);
    loader.abort();
    getFile.mock.calls[1][1].onAbort({stats: {}});
    vi.advanceTimersByTime(1000);
    expect(stopped.onError).toHaveBeenCalledTimes(1);
    expect(given.onError).not.toHaveBeenCalled();
  });

  it.each(['onAbort', 'onFail'])('says nothing of a playlist hls.js stops in the second before %s is reported', (ended) => {
    const {player, getFile} = makePlayer();
    const Loader = hlsLoaderFactory(player);
    const callbacks = playlistCallbacks();
    const loader = new Loader();
    loader.load({url: 'http://127.0.0.1/a.m3u8', type: 'level'}, {}, callbacks);
    getFile.mock.calls[0][1][ended]({stats: {}});
    vi.advanceTimersByTime(500);
    // hls.js asks for the level anew: it stops the last loader, and does not destroy it.
    loader.abort();
    vi.advanceTimersByTime(500);
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  it('keeps no copy of a live playlist held back for its next part: its address is another one each time', async () => {
    const {player, getFile} = makePlayer();
    const forgetCompletedFile = vi.fn();
    player.getClient = () => ({downloadManager: {getFile, getIdentifier: (details) => details.url, forgetCompletedFile}});
    const Loader = hlsLoaderFactory(player);
    for (const [url, deliveryDirectives] of [['http://127.0.0.1/a.m3u8', null], ['http://127.0.0.1/a.m3u8?_HLS_msn=7', {msn: 7}]]) {
      const callbacks = playlistCallbacks();
      new Loader().load({url, type: 'level', responseType: 'text', deliveryDirectives}, {}, callbacks);
      await getFile.mock.lastCall[1].onSuccess({stats: {}, responseURL: url, getDataFromBlob: async () => '#EXTM3U'}, null);
      expect(callbacks.onSuccess).toHaveBeenCalledTimes(1);
    }
    expect(forgetCompletedFile.mock.calls.map(([details]) => details.url)).toEqual(['http://127.0.0.1/a.m3u8?_HLS_msn=7']);
  });

  it('reports a failed playlist without an HTTP status as an error too', () => {
    const {player, getFile} = makePlayer();
    const callbacks = playlistCallbacks();
    new (hlsLoaderFactory(player))().load({url: 'http://127.0.0.1/level.m3u8', type: 'level'}, {}, callbacks);

    getFile.mock.calls[0][1].onFail({stats: {}});
    vi.advanceTimersByTime(1000);

    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onError.mock.calls[0][0].code).toBe(0);
  });

  /**
   * Loads one segment with a new loader each time hls.js would (after an error), and fails or completes each of the
   * downloads the loaders start, as told.
   * @param {Object} player - From makePlayer.
   * @param {Function} downloads - The download callbacks of the n-th download.
   * @param {string[]} outcomes - 'fail' or 'success' per download.
   * @return {string[]} What hls.js heard after each download: 'abort', 'error <code>', 'success', or '-' for nothing
   *     yet (the loader asked again itself).
   */
  function loadRepeatedly(player, downloads, outcomes) {
    const Loader = hlsLoaderFactory(player);
    let callbacks = null;
    return outcomes.map((outcome, n) => {
      if (!callbacks) {
        callbacks = fragmentCallbacks();
        new Loader().load({url: 'http://127.0.0.1/seg5.ts', frag: {sn: 5, trackID: 0, level: 0}}, {}, callbacks);
      }
      if (outcome === 'fail') {
        // A failed download's stats say aborted too.
        downloads(n).onFail({stats: {aborted: true, error: {code: 403, text: 'Forbidden'}}});
      } else {
        downloads(n).onSuccess({stats: {}, getDataFromBlob: async () => new ArrayBuffer(1)}, {}, {}, null);
      }
      vi.advanceTimersByTime(1000);
      let heard = '-';
      if (callbacks.onAbort.mock.calls.length) heard = 'abort';
      else if (callbacks.onError.mock.calls.length) heard = 'error ' + callbacks.onError.mock.calls[0][0].code;
      else if (callbacks.onSuccess.mock.calls.length) heard = 'success';
      if (heard !== '-') callbacks = null;
      return heard;
    });
  }

  it('gives up a segment or a playlist that brings nothing after 10 s, not hls.js\'s two minutes', () => {
    // hls.js's settings for a segment's load (FragmentLoader): the longest the whole load
    // may take as `timeout`, and no retries of the loader's own.
    const hlsConfig = (timeout) => ({loadPolicy: {maxLoadTimeMs: timeout}, timeout, maxRetry: 0, retryDelay: 0, maxRetryDelay: 0});
    // One in FastStream's store, and one that is not (the direct download).
    const hlsFrag = {sn: 5, trackID: 0, level: 0, start: 50};
    const stored = makePlayer({getFrag: () => hlsFrag});
    new (hlsLoaderFactory(stored.player))().load({url: 'http://127.0.0.1/seg5.ts', frag: hlsFrag}, hlsConfig(120000), fragmentCallbacks());
    expect(stored.requestFragment.mock.calls[0][2]).toMatchObject({timeout: 10000});

    const direct = makePlayer(null);
    new (hlsLoaderFactory(direct.player))().load({url: 'http://127.0.0.1/seg5.ts', frag: hlsFrag}, hlsConfig(120000), fragmentCallbacks());
    expect(direct.getFile.mock.calls[0][0].config).toMatchObject({timeout: 10000});

    // A playlist's 20 s too.
    const playlist = makePlayer();
    new (hlsLoaderFactory(playlist.player))().load({url: 'http://127.0.0.1/a.m3u8', type: 'manifest', responseType: 'text'},
        hlsConfig(20000), playlistCallbacks());
    expect(playlist.getFile.mock.calls[0][0].config).toMatchObject({timeout: 10000, maxRetry: 0});
  });

  it('gives a segment\'s first load two retries, which go on where it was cut, and leaves later ones to hls.js', () => {
    // hls.js's loaders get no retries: one cut connection was a failed download, its bytes thrown away.
    const config = {timeout: 120000, maxRetry: 0, retryDelay: 0, maxRetryDelay: 0};
    const retries = {maxRetry: 2, retryDelay: 1000, maxRetryDelay: 2000};
    const frag = {sn: 5, trackID: 0, level: 0, start: 50};
    for (const inStore of [true, false]) {
      const {player, requestFragment, getFile} = makePlayer(inStore ? {getFrag: () => frag} : null);
      const configs = () => (inStore ? requestFragment.mock.calls.map((call) => call[2]) : getFile.mock.calls.map((call) => call[0].config));
      new (hlsLoaderFactory(player))().load({url: 'http://127.0.0.1/seg5.ts', frag}, config, fragmentCallbacks());
      expect(configs()[0]).toMatchObject({timeout: 10000, ...retries});
      // It failed for good: asked for again after a second, and from then on fails at once, as hls.js expects.
      (inStore ? requestFragment : getFile).mock.calls[0][1].onFail({stats: {error: {code: 0, text: 'NetworkError'}}});
      vi.advanceTimersByTime(1000);
      expect(configs()[1]).toMatchObject({timeout: 10000, maxRetry: 0});
    }

    // A key's and a playlist's are hls.js's to retry.
    const {player, getFile} = makePlayer();
    new (hlsLoaderFactory(player))().load({url: 'http://127.0.0.1/key', frag, keyInfo: {}, responseType: 'arraybuffer'}, config, fragmentCallbacks());
    new (hlsLoaderFactory(player))().load({url: 'http://127.0.0.1/a.m3u8', type: 'level', responseType: 'text'}, config, playlistCallbacks());
    expect(getFile.mock.calls.map((call) => call[0].config.maxRetry)).toEqual([0, 0]);
  });

  it('asks for a failing segment again itself twice, then reports an error, never an abort', () => {
    // Asked for again forever, a dead segment (an expired token's 403) kept the player spinning with no error. An
    // abort left hls.js waiting for ever when the stream's first segment failed: it asks again after an abort it did
    // not start only once a segment has loaded. Not in FastStream's store: the direct download path.
    const {player, getFile} = makePlayer(null);
    expect(loadRepeatedly(player, (n) => getFile.mock.calls[n][1], ['fail', 'fail', 'fail', 'fail']))
        .toEqual(['-', '-', 'error 403', 'error 403']);
    expect(getFile).toHaveBeenCalledTimes(4);
  });

  it('counts a stored segment\'s failures the same way', () => {
    const {player, requestFragment} = makePlayer({getFrag: () => ({})});
    expect(loadRepeatedly(player, (n) => requestFragment.mock.calls[n][1], ['fail', 'fail', 'fail']))
        .toEqual(['-', '-', 'error 403']);
  });

  it('starts counting again once the segment has loaded', () => {
    const {player, requestFragment} = makePlayer({getFrag: () => ({})});
    expect(loadRepeatedly(player, (n) => requestFragment.mock.calls[n][1], ['fail', 'fail', 'success', 'fail', 'fail', 'fail']))
        .toEqual(['-', '-', 'success', '-', '-', 'error 403']);
  });

  it('counts a stored copy that cannot be read as a failure, and gives up after three', async () => {
    // Its count was forgotten before the read failed: with a store that kept failing, it was asked for again forever.
    const {player, getFile} = makePlayer(null);
    getFile.mockImplementation((details, callbacks) => {
      if (getFile.mock.calls.length <= 10) {
        queueMicrotask(() => callbacks.onSuccess({stats: {}, getDataFromBlob: async () => {
          throw new Error('lost');
        }}));
      }
      return {abort() {}};
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const callbacks = fragmentCallbacks();
    new (hlsLoaderFactory(player))().load({url: 'http://127.0.0.1/seg5.ts', frag: {sn: 5, trackID: 0, level: 0}}, {}, callbacks);
    await vi.runAllTimersAsync();
    expect(getFile).toHaveBeenCalledTimes(3);
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onSuccess).not.toHaveBeenCalled();
  });

  it('gives hls.js a success after a retry with its stats no longer aborted', () => {
    const {player, getFile} = makePlayer(null);
    const callbacks = fragmentCallbacks();
    new (hlsLoaderFactory(player))().load({url: 'http://127.0.0.1/seg5.ts', frag: {sn: 5, trackID: 0, level: 0}}, {}, callbacks);
    getFile.mock.calls[0][1].onFail({stats: {aborted: true, error: {code: 503, text: 'Busy'}}});
    vi.advanceTimersByTime(1000);
    expect(getFile).toHaveBeenCalledTimes(2);
    let aborted = null;
    callbacks.onSuccess.mockImplementation((response, stats) => {
      aborted = stats.aborted;
    });
    getFile.mock.calls[1][1].onSuccess({stats: {loaded: 1}, getDataFromBlob: async () => new ArrayBuffer(1)}, null);
    return vi.waitFor(() => expect(aborted).toBe(false));
  });

  it('does not ask again for a segment hls.js aborted or dropped meanwhile', () => {
    for (const end of ['abort', 'destroy']) {
      const {player, getFile} = makePlayer(null);
      const callbacks = fragmentCallbacks();
      const loader = new (hlsLoaderFactory(player))();
      loader.load({url: 'http://127.0.0.1/seg5.ts', frag: {sn: 5, trackID: 0, level: 0}}, {}, callbacks);
      getFile.mock.calls[0][1].onFail({stats: {error: {code: 403, text: 'Forbidden'}}});
      loader[end]();
      vi.advanceTimersByTime(1000);
      expect(getFile).toHaveBeenCalledTimes(1);
      expect(callbacks.onError).not.toHaveBeenCalled();
    }
  });

  it('marks its stats aborted when hls.js aborts it, as hls.js\'s own loaders do', () => {
    const {player} = makePlayer(null);
    const loader = new (hlsLoaderFactory(player))();
    loader.load({url: 'http://127.0.0.1/seg5.ts', frag: {sn: 5, trackID: 0, level: 0}}, {}, fragmentCallbacks());
    expect(loader.stats.aborted).toBe(false);
    loader.abort();
    expect(loader.stats.aborted).toBe(true);
  });

  it('leaves the player\'s loading list when hls.js aborts it, while others still want the segment', async () => {
    // Every watcher of an aborted entry hears it, or the seek preview takes the segment for one
    // still loading.
    const {DownloadEntry} = await import('../../chrome/player/network/DownloadEntry.mjs');
    const {DownloadStatus} = await import('../../chrome/player/enums/DownloadStatus.mjs');
    const {player, requestFragment} = makePlayer({getFrag: () => ({})});
    const entry = new DownloadEntry({url: 'http://127.0.0.1/seg5.ts', responseType: 'arraybuffer'});
    entry.status = DownloadStatus.DOWNLOAD_INITIATED;
    entry.downloader = {abort: vi.fn()};
    entry.addWatcher({callbacks: {onSuccess() {}, onFail() {}, onAbort() {}}});
    requestFragment.mockImplementation((frag, callbacks) => {
      const watcher = {entry, callbacks, abort: () => entry.abortWatcher(watcher)};
      entry.addWatcher(watcher);
      return watcher;
    });
    const loader = new (hlsLoaderFactory(player))();
    loader.load({url: 'http://127.0.0.1/seg5.ts', frag: {sn: 5, trackID: 0, level: 0}}, {}, fragmentCallbacks());
    expect(player.activeRequests.length).toBe(1);

    loader.abort();
    expect(player.activeRequests).toEqual([]);
    // The other watcher's download goes on.
    expect(entry.downloader.abort).not.toHaveBeenCalled();
    expect(entry.watchers.length).toBe(1);
  });

  it('says nothing once hls.js has destroyed the loader', () => {
    const {player, getFile} = makePlayer();
    const callbacks = playlistCallbacks();
    const loader = new (hlsLoaderFactory(player))();
    loader.load({url: 'http://127.0.0.1/level.m3u8', type: 'level'}, {}, callbacks);

    getFile.mock.calls[0][1].onFail({stats: {}});
    loader.destroy();
    vi.advanceTimersByTime(1000);

    expect(callbacks.onError).not.toHaveBeenCalled();
  });
});

describe('HLSLoader, init segments', () => {
  const INIT = {sn: 'initSegment', url: 'http://127.0.0.1/init-a.mp4', byteRangeStartOffset: undefined, byteRangeEndOffset: undefined, trackID: 0, level: 0};

  it('serves the stored init segment for a request for it', () => {
    const {player, getFile, requestFragment} = makePlayer(storedInit(INIT));
    new (hlsLoaderFactory(player))().load({url: INIT.url, frag: {...INIT}}, {}, fragmentCallbacks());

    expect(requestFragment).toHaveBeenCalledTimes(1);
    expect(getFile).not.toHaveBeenCalled();
  });

  it('downloads an init segment the stored one is not, rather than serving the stored one', () => {
    // The playlist's EXT-X-MAP moved to another address after the level's init was stored.
    const {player, getFile, requestFragment} = makePlayer(storedInit(INIT));
    const other = {...INIT, url: 'http://127.0.0.1/init-b.mp4'};
    player.source = {url: 'http://127.0.0.1/index.m3u8', headers: {Cookie: 'session=test'}};
    player.fragmentRequester.decryptionFor = vi.fn(() => null);
    const headers = {Accept: 'application/octet-stream'};
    new (hlsLoaderFactory(player))().load({url: other.url, frag: other, headers}, {}, fragmentCallbacks());

    expect(requestFragment).not.toHaveBeenCalled();
    expect(getFile).toHaveBeenCalledTimes(1);
    expect(getFile.mock.calls[0][0]).toMatchObject({url: other.url, headers: {...headers, Cookie: 'session=test'}});
    expect(player.fragmentRequester.decryptionFor).toHaveBeenCalledWith(other, headers, PLAYBACK_PRIORITY);
  });

  it('fails a load it could not start, rather than leaving hls.js waiting for it', () => {
    // an init segment still under hls.js's key fails to hls.js, not only to the log
    const {player, requestFragment} = makePlayer(storedInit(INIT));
    requestFragment.mockImplementation(() => {
      throw new Error('unexpected decryptdata');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const callbacks = fragmentCallbacks();
    const context = {url: INIT.url, frag: {...INIT}};
    new (hlsLoaderFactory(player))().load(context, {}, callbacks);
    error.mockRestore();

    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onError.mock.calls[0][0].text).toMatch(/unexpected decryptdata/);
    expect(callbacks.onError.mock.calls[0][1]).toBe(context);
  });

  it('tells init segments in one file apart by their byte range', () => {
    const inFile = {...INIT, byteRangeStartOffset: 0, byteRangeEndOffset: 720};
    const {player, getFile, requestFragment} = makePlayer(storedInit(inFile));
    const next = {...inFile, byteRangeStartOffset: 720, byteRangeEndOffset: 1440};
    new (hlsLoaderFactory(player))().load({url: next.url, frag: next}, {}, fragmentCallbacks());

    expect(requestFragment).not.toHaveBeenCalled();
    expect(getFile).toHaveBeenCalledTimes(1);
  });
});

describe('HLSLoader, before a download has reported', () => {
  it('has the load stats hls.js reads while a load is on its way', () => {
    // A seek during a fragment load asks the loader's stats.loading.first
    // (isFragmentNearlyDownloaded), and a loader that started from {} threw there.
    const {player} = makePlayer();
    const loader = new (hlsLoaderFactory(player))();
    loader.load({url: 'http://127.0.0.1/seg5.ts', frag: {sn: 5, trackID: 0, level: 0}}, {}, fragmentCallbacks());
    const stats = loader.stats;
    expect(stats.loading).toEqual({start: 0, first: 0, end: 0});
    expect(stats.parsing).toEqual({start: 0, end: 0});
    expect(stats.buffering).toEqual({start: 0, first: 0, end: 0});
    expect(stats.total - stats.loaded).toBe(0);
    expect(stats.aborted).toBe(false);
  });
});

// A segment FastStream decrypts itself that the store has no place for is decrypted before hls.js
// gets it.
describe('HLSLoader, an encrypted segment the store has no place for', () => {
  it('is downloaded with the decryption requestFragment gives a stored one', async () => {
    const {player, getFile, requestFragment} = makePlayer();
    const decrypted = new Uint8Array([0x47, 1, 2, 3]).buffer;
    const decrypt = vi.fn(async (entry, response) => ({...response, data: decrypted}));
    player.fragmentRequester.decryptionFor = vi.fn((frag) => (frag?.fs_oldcryptdata ? decrypt : null));
    const frag = {
      sn: 0,
      trackID: 0,
      level: 0,
      url: 'http://127.0.0.1/live/seg0.ts',
      fs_oldcryptdata: {uri: 'http://127.0.0.1/key', iv: new Uint8Array(16)},
    };
    const onError = vi.spyOn(console, 'error').mockImplementation(() => {});
    new (hlsLoaderFactory(player))().load({url: frag.url, frag}, {}, fragmentCallbacks());
    onError.mockRestore();
    expect(requestFragment).not.toHaveBeenCalled();
    expect(getFile).toHaveBeenCalledTimes(1);
    const response = await getFile.mock.calls[0][0].postProcessor({}, {data: new ArrayBuffer(4)});
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(response.data).toBe(decrypted);
  });
});

// The store finds a segment by number and its URL without the query: a live stream restarting its
// numbering gets no old bytes.
describe('HLSLoader, a live stream that started its numbering again', () => {
  const STORED = {sn: 0, url: 'http://127.0.0.1/live/seg-1000.ts?token=a', start: 0, duration: 4};

  /**
   * Loads segment 0 as the given hls.js fragment.
   * @param {Object} fields - The request fragment's url, start and duration.
   * @return {{getFile: Function, requestFragment: Function}}
   */
  function load(fields) {
    const {player, getFile, requestFragment} = makePlayer({getFrag: () => STORED});
    const frag = {sn: 0, trackID: 0, level: 0, ...fields};
    const onError = vi.spyOn(console, 'error').mockImplementation(() => {});
    new (hlsLoaderFactory(player))().load({url: frag.url, frag}, {}, fragmentCallbacks());
    onError.mockRestore();
    return {getFile, requestFragment};
  }

  it('downloads the segment that took a stored one\'s number', () => {
    const {getFile, requestFragment} = load({url: 'http://127.0.0.1/live/seg-9000.ts?token=b', start: 4 * 3600, duration: 4});
    expect(requestFragment).not.toHaveBeenCalled();
    expect(getFile).toHaveBeenCalledTimes(1);
  });

  it('serves the stored one through a rotated token and a moved start', () => {
    const rotated = load({url: 'http://127.0.0.1/live/seg-1000.ts?token=z', start: 3600, duration: 4});
    expect(rotated.requestFragment).toHaveBeenCalledTimes(1);
    expect(rotated.getFile).not.toHaveBeenCalled();
    // A token in the path, at the same place in the stream.
    const inPath = load({url: 'http://127.0.0.1/live/tok-z/seg-1000.ts', start: 0.4, duration: 4});
    expect(inPath.requestFragment).toHaveBeenCalledTimes(1);
  });
});
