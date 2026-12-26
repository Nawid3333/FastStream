import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {DownloadStatus} from '../../chrome/player/enums/DownloadStatus.mjs';

// FSBlob keeps downloaded data in the browser's storage, which a unit test has none of,
// and imports the player's UI on the way. DownloadManager only opens and closes it here.
vi.mock('../../chrome/player/modules/FSBlob.mjs', () => ({
  FSBlob: class {
    constructor({memoryOnly = false} = {}) {
      this.memoryOnly = memoryOnly;
    }
    setMemoryOnly(memoryOnly) {
      this.memoryOnly = memoryOnly;
    }
    close() {}
    async clear() {}
  },
}));

const {DownloadManager} = await import('../../chrome/player/network/DownloadManager.mjs');
const {EnvUtils} = await import('../../chrome/player/utils/EnvUtils.mjs');
const {StandardDownloader} = await import('../../chrome/player/network/StandardDownloader.mjs');
const {DownloadScheduler} = await import('../../chrome/player/network/DownloadScheduler.mjs');
const {PageFetch} = await import('../../chrome/player/network/PageFetch.mjs');

describe('DownloadManager', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the buffer off the disk with "Keep video on disk" off, and in a private window always', () => {
    // The option: what does not fit in the RAM budget is let go of instead
    // (DownloadScheduler.keepWithinMemoryBudget asks canSpill).
    expect(new DownloadManager(null).canSpill()).toBe(true);
    const manager = new DownloadManager({options: {bufferToDisk: false}});
    expect(manager.canSpill()).toBe(false);
    manager.setBufferToDisk(true);
    expect(manager.canSpill()).toBe(true);
    manager.setBufferToDisk(false);
    expect(manager.canSpill()).toBe(false);

    const incognito = vi.spyOn(EnvUtils, 'isIncognito').mockReturnValue(true);
    try {
      const privateManager = new DownloadManager({options: {bufferToDisk: true}});
      expect(privateManager.canSpill()).toBe(false);
      privateManager.setBufferToDisk(true);
      expect(privateManager.canSpill()).toBe(false);
    } finally {
      incognito.mockRestore();
    }
  });

  it('keeps a range asked for from a byte in it as the same download, and tells its loader where (tailFrom)', async () => {
    const {DownloadEntry} = await import('../../chrome/player/network/DownloadEntry.mjs');
    const manager = new DownloadManager(null);
    const details = {url: 'https://cdn.example/v.mp4', rangeStart: 0, rangeEnd: 100, responseType: 'arraybuffer'};
    expect(manager.getIdentifier({...details, tailFrom: 40})).toBe(manager.getIdentifier(details));
    expect(await new DownloadEntry({...details, tailFrom: 40}).getRequest()).toMatchObject({rangeStart: 0, rangeEnd: 100, tailFrom: 40});
    expect(await new DownloadEntry(details).getRequest()).not.toHaveProperty('tailFrom');
  });

  describe('ranges the page answers one after the other', () => {
    /**
     * A manager told of finished ranges of 1 MB, 500 ms each: five that came in turn, then four of the trial.
     * @param {{viaPage?: boolean, trialMs?: number, before?: (manager: Object) => void}} [setup]
     */
    const told = ({viaPage = true, trialMs = 500, before} = {}) => {
      vi.spyOn(PageFetch, 'routes').mockReturnValue(viaPage);
      const client = {updatePeers: vi.fn(), resetFailed: vi.fn()};
      const manager = new DownloadManager(client, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
      manager.downloaders = Array.from({length: 3}, () => new StandardDownloader(manager));
      before?.(manager);
      const finish = (sn, asked, first, last) => {
        const downloader = {stats: {loading: {start: asked, first: asked, body: first, end: last}, loaded: 1e6}, getSpeed: () => 0};
        const entry = {url: 'https://cdn.example/v.mp4', rangeStart: sn * 1e6, rangeEnd: (sn + 1) * 1e6, status: DownloadStatus.DOWNLOAD_COMPLETE};
        manager.onDownloaderFinished(downloader, entry);
      };
      const now = performance.now() + 1000;
      for (let i = 0; i < 5; i++) finish(i, now, now + i * 500, now + (i + 1) * 500);
      const apart = manager.rangesApart(false, 1e6);
      for (let i = 0; i < 4; i++) finish(20 + i * 7, now, now + 100, now + 100 + trialMs);
      return {manager, apart};
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('asks for them apart, on every connection, once a trial shows that each brings its own speed', () => {
      const {manager, apart} = told();
      expect(apart).toBeGreaterThan(5e6);
      expect(manager.rangesApart(true, 0)).toBe(apart);
      expect(manager.testing).toBe(false);
      expect(manager.sharesLine()).toBe(false);
      expect(manager.downloaders.length).toBe(manager.downloaderLimit());
      expect(manager.urgentParallel()).toBe(manager.downloaderLimit());
    });

    it('leaves the speed test its verdict where the trial shows one shared line', () => {
      const {manager} = told({trialMs: 2000});
      expect(manager.rangesApart(false, 1e6)).toBe(0);
      expect(manager.testing).toBe(true);
    });

    it('adds no connection a server has just asked to give up', () => {
      const {manager} = told({before: (it) => it.slowDown(0)});
      expect(manager.rangesApart(false, 1e6)).toBeGreaterThan(0);
      expect(manager.downloaders.length).toBe(1);
    });

    it('takes no notice of ranges that do not come through the page, and forgets with the video', async () => {
      expect(told({viaPage: false}).apart).toBe(0);
      const {manager} = told();
      await manager.reset();
      expect(manager.rangesApart(false, 1e6)).toBe(0);
    });
  });

  it('leaves no retry behind once destroyed', () => {
    // Right after a failed download, queueNext waits a second before the next one.
    const manager = new DownloadManager(null);
    manager.queue.push({status: DownloadStatus.ENQUEUED, details: {}});
    manager.lastFailed = Date.now();
    manager.queueNext();

    manager.destroy();

    // the wait ends without a TypeError on a manager with no downloaders
    expect(() => vi.advanceTimersByTime(2000)).not.toThrow();
  });

  it('when the network is back, retries at once and sets the fragments that failed offline waiting again', () => {
    // Failed fragments wait again when the network comes back, and a retry in its backoff goes at
    // once.
    const window = new EventTarget();
    vi.stubGlobal('addEventListener', window.addEventListener.bind(window));
    vi.stubGlobal('removeEventListener', window.removeEventListener.bind(window));
    try {
      const client = {resetFailed: vi.fn()};
      const scheduler = {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()};
      const manager = new DownloadManager(client, scheduler);
      manager.testing = false;
      const waiting = {retryNow: vi.fn(() => true)};
      const downloader = /** @type {any} */ ({loader: waiting, destroy: vi.fn()});
      // One still making its request holds a stand-in without retryNow (StandardDownloader.run).
      const making = /** @type {any} */ ({loader: {abort() {}, destroy() {}}, destroy: vi.fn()});
      manager.downloaders.push(making, downloader);

      // Nothing failed offline: the waiting retry goes, and nothing failed for good (a 403
      // online) is tried again at each return of a flapping Wi-Fi.
      window.dispatchEvent(new Event('online'));
      expect(waiting.retryNow).toHaveBeenCalledTimes(1);
      expect(client.resetFailed).not.toHaveBeenCalled();

      // A download failed offline: no downloader taken away, and its fragment waits again once.
      vi.stubGlobal('navigator', {onLine: false});
      manager.onDownloaderFinished(downloader, /** @type {any} */ ({status: DownloadStatus.DOWNLOAD_FAILED, aborted: false}));
      expect(manager.downloaders).toHaveLength(2);
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('online'));
      expect(client.resetFailed).toHaveBeenCalledTimes(1);
      expect(waiting.retryNow).toHaveBeenCalledTimes(3);

      // gone with the player: not listening
      manager.onDownloaderFinished(downloader, /** @type {any} */ ({status: DownloadStatus.DOWNLOAD_FAILED, aborted: false}));
      manager.destroy();
      window.dispatchEvent(new Event('online'));
      expect(client.resetFailed).toHaveBeenCalledTimes(1);
      expect(waiting.retryNow).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('stays destroyed when a reset comes after it', async () => {
    // a reset as the player goes copes with downloaders already gone
    const manager = new DownloadManager({}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    manager.destroy();
    await expect(manager.reset()).resolves.toBeUndefined();
    expect(manager.downloaders).toBe(null);
  });

  /** A downloader that takes one download and keeps it. */
  function idleDownloader() {
    const downloader = {
      entry: null,
      canHandle: () => !downloader.entry,
      run: (entry) => {
        downloader.entry = entry;
      },
      abort: () => {
        downloader.entry = null;
      },
    };
    return downloader;
  }

  it('starts a queued download on every free downloader once a failure\'s wait is over', () => {
    // The wait after a failure ends in one queueNext, which started one download: with
    // three free downloaders and five queued downloads, one ran at a time.
    const manager = new DownloadManager(null);
    manager.downloaders = [idleDownloader(), idleDownloader(), idleDownloader()];
    for (let i = 0; i < 5; i++) manager.queue.push({status: DownloadStatus.ENQUEUED, details: {}});
    manager.lastFailed = Date.now();
    manager.queueNext();
    expect(manager.downloaders.filter((downloader) => downloader.entry)).toHaveLength(0);

    vi.advanceTimersByTime(1100);
    expect(manager.downloaders.filter((downloader) => downloader.entry)).toHaveLength(3);
    expect(manager.queue).toHaveLength(2);
  });

  it('gives a downloader dropped for a failed download back once downloads succeed again', () => {
    // A failure takes one away; it never came back, so a few failures in a long video
    // left half the downloaders for the rest of it.
    vi.stubGlobal('navigator', {onLine: true});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const client = {resetFailed: vi.fn()};
    const scheduler = {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()};
    const manager = new DownloadManager(client, scheduler);
    manager.testing = false;
    const [failed, other] = [idleDownloader(), idleDownloader()];
    manager.downloaders = [failed, other];
    const succeed = () => manager.onDownloaderFinished(other, {status: DownloadStatus.DOWNLOAD_COMPLETE});

    manager.onDownloaderFinished(failed, {status: DownloadStatus.DOWNLOAD_FAILED});
    expect(manager.downloaders).toEqual([other]);

    // Not while failures are recent.
    vi.advanceTimersByTime(DownloadManager.FailureRecoveryMs / 2);
    succeed();
    expect(manager.downloaders).toHaveLength(1);

    vi.advanceTimersByTime(DownloadManager.FailureRecoveryMs);
    succeed();
    expect(manager.downloaders).toHaveLength(2);
    // And no more than were taken away.
    succeed();
    expect(manager.downloaders).toHaveLength(2);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('a file that keeps failing', () => {
    const file = (name) => ({url: `https://cdn.example/${name}`, rangeStart: undefined, rangeEnd: undefined, responseType: 'arraybuffer'});
    /** @param {Object} [options] - A manager with six downloaders, each asked beside all of them. */
    const failing = (options = {}) => {
      vi.stubGlobal('navigator', {onLine: true});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const client = {resetFailed: vi.fn(), options};
      const manager = new DownloadManager(client, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
      manager.testing = false;
      manager.downloaders = Array.from({length: 6}, idleDownloader);
      const finish = (name, status, beside = manager.downloaders.length) => {
        vi.advanceTimersByTime(100);
        const downloader = manager.downloaders.at(-1);
        downloader.beside = beside;
        downloader.getSpeed = () => 1;
        manager.onDownloaderFinished(downloader, {...file(name), status});
      };
      const comes = (name, beside) => finish(name, DownloadStatus.DOWNLOAD_COMPLETE, beside);
      const fails = (name, beside) => finish(name, DownloadStatus.DOWNLOAD_FAILED, beside);
      return {client, manager, comes, fails};
    };

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('costs no downloader once the others of its host come', () => {
      // A segment gone from the server (404) was asked for again after each failure, until one downloader was left.
      const {client, manager, comes, fails} = failing();
      fails('gone.ts');
      expect(manager.downloaders).toHaveLength(5);
      expect(client.resetFailed).toHaveBeenCalledTimes(1);

      comes('1.ts');
      const held = manager.lastFailed;
      fails('gone.ts');
      expect(manager.downloaders).toHaveLength(6);
      expect(client.resetFailed).toHaveBeenCalledTimes(1);
      expect(manager.lastFailed).toBe(held);

      // Asked for again later (playback, another file's failure): given back once only.
      comes('2.ts');
      fails('gone.ts');
      expect(manager.downloaders).toHaveLength(6);
      expect(manager.droppedDownloaders).toBe(0);
    });

    it('takes downloaders away while a server refuses one connection too many, each time the nearest file', () => {
      // Four connections allowed, 403 to any more: files come, but none asked for beside as many as the refused one.
      const {client, manager, comes, fails} = failing();
      fails('5.ts');
      comes('1.ts', 4);
      fails('5.ts');
      comes('2.ts', 4);
      expect(manager.downloaders).toHaveLength(4);
      expect(client.resetFailed).toHaveBeenCalledTimes(2);
      // A different file each time as well.
      fails('6.ts');
      expect(manager.downloaders).toHaveLength(3);
    });

    it('counts a file that came in between as well again, and starts anew with the next video', async () => {
      const {manager, comes, fails} = failing();
      fails('a.ts');
      comes('a.ts');
      comes('b.ts');
      fails('a.ts');
      expect(manager.downloaders).toHaveLength(4);
      manager.downloaders = [];
      await manager.reset();
      expect(manager.failedFiles.size).toBe(0);
    });

    it('does not end the speed test', () => {
      const {manager, comes, fails} = failing();
      manager.testing = true;
      fails('gone.ts');
      for (let i = 0; i < 5; i++) {
        comes(`${i}.ts`);
        fails('gone.ts');
      }
      expect(manager.testing).toBe(true);
    });
  });

  it('gives none back past the most downloaders allowed', () => {
    // The speed test went on adding up to the limit after the failure, and the one given back
    // made one more than the option allows.
    vi.stubGlobal('navigator', {onLine: true});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const manager = new DownloadManager({resetFailed: vi.fn(), options: {maximumDownloaders: 2}}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    manager.testing = false;
    const [failed, other] = [idleDownloader(), idleDownloader()];
    manager.downloaders = [failed, other];
    manager.onDownloaderFinished(failed, {status: DownloadStatus.DOWNLOAD_FAILED});
    manager.downloaders.push(idleDownloader());
    vi.advanceTimersByTime(DownloadManager.FailureRecoveryMs * 2);
    manager.onDownloaderFinished(other, {status: DownloadStatus.DOWNLOAD_COMPLETE});
    expect(manager.downloaders).toHaveLength(2);
    expect(manager.droppedDownloaders).toBe(0);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('raises the priority of a download playback starts waiting for while it runs', () => {
    // A download ahead (priority 0) that the player now needs (1000): a retry of it must
    // go out first in Firefox's queue (StandardDownloader asks entry.priority each attempt).
    const manager = new DownloadManager(null);
    manager.downloaders = [idleDownloader()];
    const details = {url: 'https://example.com/a.ts', responseType: 'arraybuffer'};
    const entry = manager.getFile(details, {}, 0).entry;
    expect(manager.downloaders[0].entry).toBe(entry);
    entry.status = DownloadStatus.DOWNLOAD_INITIATED; // as StandardDownloader.run() leaves it

    manager.getFile(details, {}, 1000);
    expect(entry.priority).toBe(1000);
    // A lower one leaves it.
    manager.getFile(details, {}, 0);
    expect(entry.priority).toBe(1000);
  });

  it('downloads again a fragment whose stored data can no longer be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new DownloadManager(null);
    manager.blobStore = {deleteBlob: vi.fn(), close() {}};
    manager.downloaders = [idleDownloader()];
    const details = {url: 'https://example.com/a.ts', responseType: 'arraybuffer'};
    const entry = manager.getFile(details, {}, 0).entry;
    entry.status = DownloadStatus.DOWNLOAD_COMPLETE;
    entry.data = () => undefined;

    await expect(entry.getDataFromBlob()).rejects.toThrow();

    expect(manager.getEntry(details)).toBeUndefined();
    expect(manager.blobStore.deleteBlob).toHaveBeenCalledTimes(1);
    // The next request makes a new download of it.
    const again = manager.getFile(details, {}, 1000).entry;
    expect(again).not.toBe(entry);
    vi.restoreAllMocks();
  });

  it('takes a queued download it removes out of the queue, where it held up every download ahead', () => {
    // A level switch frees the old level's downloads ahead (client.freeLevel), queued ones
    // too. Left in the queue, failed, they kept canGetFile saying no to the new level's.
    const manager = new DownloadManager(null);
    manager.blobStore = {deleteBlob: vi.fn(), close() {}};
    const downloader = idleDownloader();
    manager.downloaders = [downloader];
    const at = (n) => ({url: `https://example.com/${n}.ts`, responseType: 'arraybuffer'});
    manager.getFile(at(0), {}, 0);
    manager.getFile(at(1), {}, 0);
    manager.getFile(at(2), {}, 0);
    expect(manager.queue).toHaveLength(2);

    manager.removeFile(at(1));
    manager.removeFile(at(2));
    expect(manager.queue).toEqual([]);
    // The downloader free again, the next download ahead is answered at once.
    downloader.entry = null;
    expect(manager.canGetFile(at(3))).toBe(true);
  });

  it('yielding cancels the downloads ahead, one nearly done too, not what playback waits for', () => {
    // Another player short of video (PlayerPeers.shouldYield) cancels downloads ahead
    // (cancelIfCheap), nearly done too.
    const client = {};
    const scheduler = {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()};
    const manager = new DownloadManager(client, scheduler);
    const running = (priority, loaded, total, delivering = false) => {
      const entry = {priority, abort: vi.fn()};
      return {entry, delivering, stats: total ? {loaded, total} : null};
    };
    const ahead = running(0, 100, 1000);
    const unknownSize = running(0, 0, 0);
    const playback = running(1000, 0, 1000);
    const nearlyDone = running(0, 600, 1000);
    const delivering = running(0, 0, 1000, true);
    manager.downloaders = [ahead, unknownSize, playback, nearlyDone, delivering, {entry: null}];

    manager.setYield(true);
    expect(manager.yielding).toBe(true);
    expect(ahead.entry.abort).toHaveBeenCalledTimes(1);
    expect(unknownSize.entry.abort).toHaveBeenCalledTimes(1);
    expect(playback.entry.abort).not.toHaveBeenCalled();
    expect(nearlyDone.entry.abort).toHaveBeenCalledTimes(1);
    expect(delivering.entry.abort).not.toHaveBeenCalled();
    // Once, not on every tick.
    manager.setYield(true);
    expect(ahead.entry.abort).toHaveBeenCalledTimes(1);

    // Taking the network back starts the downloads ahead again.
    manager.setYield(false);
    expect(manager.yielding).toBe(false);
    expect(scheduler.predownloadFragments).toHaveBeenCalledTimes(1);
  });

  it('a paused player that yields holds even its playback\'s requests until it stops yielding', () => {
    // Paused MP4 players in background tabs do not ask for their own ranges ahead once those were
    // cancelled.
    const manager = new DownloadManager({}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    manager.downloaders = [idleDownloader()];
    manager.setYield(true, true);
    const entry = manager.getFile({url: 'https://example.com/range', responseType: 'arraybuffer'}, {}, 1000).entry;
    expect(manager.downloaders[0].entry).toBe(null);
    expect(entry.status).toBe(DownloadStatus.ENQUEUED);

    // Playing again (still yielding): its playback gets the network.
    manager.setYield(true, false);
    expect(manager.downloaders[0].entry).toBe(entry);
  });

  it('yielding never cancels a save, and a paused player that holds still lets a save run', () => {
    // A save downloads at priority -1 (SaveFragmentFetcher): the user asked for it.
    const manager = new DownloadManager({}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    const saving = {entry: {priority: -1, abort: vi.fn()}, delivering: false, stats: {loaded: 0, total: 100}, canHandle: () => false};
    manager.downloaders = [saving, idleDownloader()];
    const queuedAhead = {status: DownloadStatus.ENQUEUED, priority: 0, details: {}, abort: vi.fn()};
    manager.queue.push(queuedAhead);

    manager.setYield(true, true);
    expect(saving.entry.abort).not.toHaveBeenCalled();
    // A download ahead that was queued before the yield does not start behind its back.
    expect(queuedAhead.abort).toHaveBeenCalledTimes(1);
    expect(manager.queue).not.toContain(queuedAhead);

    // Held: playback's request waits, the save's next fragment goes.
    const playback = manager.getFile({url: 'https://example.com/p', responseType: 'arraybuffer'}, {}, 1000).entry;
    const save = manager.getFile({url: 'https://example.com/s', responseType: 'arraybuffer'}, {}, -1).entry;
    expect(manager.downloaders[1].entry).toBe(save);
    expect(playback.status).toBe(DownloadStatus.ENQUEUED);
  });

  it('waiting for its turn cancels nothing and holds nothing: only the client starts no more ahead', () => {
    // A player in a background tab while another's turn it is (PlayerPeers.shouldWait,
    // PlayerTurns). Soft, unlike a yield: a wait that ends a second later has cost nothing.
    const client = {};
    const scheduler = {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()};
    const manager = new DownloadManager(client, scheduler);
    const ahead = {entry: {priority: 0, abort: vi.fn()}, delivering: false, stats: null, canHandle: () => false};
    manager.downloaders = [ahead, idleDownloader()];
    const queuedAhead = {status: DownloadStatus.ENQUEUED, priority: 0, details: {}, abort: vi.fn()};
    manager.queue.push(queuedAhead);

    manager.setWaiting(true);
    expect(manager.waiting).toBe(true);
    expect(manager.yielding).toBe(false);
    expect(ahead.entry.abort).not.toHaveBeenCalled();
    expect(queuedAhead.abort).not.toHaveBeenCalled();
    expect(scheduler.predownloadFragments).not.toHaveBeenCalled();
    // Its own playback's request goes at once, paused or not.
    manager.queue.length = 0;
    const playback = manager.getFile({url: 'https://example.com/p', responseType: 'arraybuffer'}, {}, 1000).entry;
    expect(manager.downloaders[1].entry).toBe(playback);

    // Its turn: the downloads ahead start again, once.
    manager.setWaiting(false);
    manager.setWaiting(false);
    expect(manager.waiting).toBe(false);
    expect(scheduler.predownloadFragments).toHaveBeenCalledTimes(1);
  });

  it('a paused player that waits with its next seconds holds its playback\'s requests, a save\'s never', () => {
    // A paused MP4 player's own loading reads 30 ranges ahead at playback's priority: while
    // it waited for its turn, it took them all the same.
    const client = {};
    const scheduler = {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()};
    const manager = new DownloadManager(client, scheduler);
    const running = {entry: {priority: 1000, abort: vi.fn()}, delivering: false, stats: null, canHandle: () => false};
    manager.downloaders = [running, idleDownloader()];

    manager.setWaiting(true, true);
    // What runs finishes: nothing is cancelled.
    expect(running.entry.abort).not.toHaveBeenCalled();
    const playback = manager.getFile({url: 'https://example.com/p', responseType: 'arraybuffer'}, {}, 1000).entry;
    expect(playback.status).toBe(DownloadStatus.ENQUEUED);
    expect(manager.downloaders[1].entry).toBe(null);
    const save = manager.getFile({url: 'https://example.com/s', responseType: 'arraybuffer'}, {}, -1).entry;
    expect(manager.downloaders[1].entry).toBe(save);
    manager.downloaders[1].entry = null;

    // Played (still waiting: a player that plays unseen keeps its own next seconds): it goes.
    manager.setWaiting(true, false);
    expect(manager.downloaders[1].entry).toBe(playback);
    expect(scheduler.predownloadFragments).not.toHaveBeenCalled();
  });

  it('keeps a yield\'s hold when a wait\'s ends, and a wait\'s when a yield\'s ends', () => {
    const manager = new DownloadManager({}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    manager.downloaders = [idleDownloader()];
    manager.setYield(true, true);
    manager.setWaiting(true, true);
    const playback = manager.getFile({url: 'https://example.com/p', responseType: 'arraybuffer'}, {}, 1000).entry;
    manager.setWaiting(false);
    expect(playback.status).toBe(DownloadStatus.ENQUEUED);
    manager.setWaiting(true, true);
    manager.setYield(false);
    expect(playback.status).toBe(DownloadStatus.ENQUEUED);
    manager.setWaiting(false);
    expect(manager.downloaders[0].entry).toBe(playback);
  });

  it('counts what it has received: the finished downloads and what the running ones have so far', () => {
    // What a player tells the others of its speed (PlayerPeers.measure), and whether a byte
    // came at all (a dead server holds nobody).
    const manager = new DownloadManager({updatePeers: vi.fn()}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    const running = {entry: {priority: 0}, loader: {stats: {loaded: 300}}, stats: null};
    const idle = {entry: null, loader: {stats: {loaded: 999}}};
    manager.downloaders = [running, idle, {entry: {priority: 0}, loader: null}];
    expect(manager.received()).toBe(300);
    running.loader.stats.loaded = 700;
    expect(manager.received()).toBe(700);
    // Finished: counted for good, the downloader's next download starts from 0.
    const done = {entry: {status: DownloadStatus.DOWNLOAD_COMPLETE}, stats: {loaded: 1000}};
    manager.downloaders = [];
    manager.testing = false;
    manager.onDownloaderFinished(done, done.entry);
    expect(manager.received()).toBe(1000);
    // A failed one brought nothing that stays.
    const failed = {entry: {status: DownloadStatus.DOWNLOAD_FAILED, aborted: true}, stats: {loaded: 50}};
    manager.onDownloaderFinished(failed, failed.entry);
    expect(manager.received()).toBe(1000);
  });

  it('tells the other players at once when a download ends, not at the page\'s next tick', () => {
    // A hidden page's timers run late; the next player in turn starts when this one says it
    // has all it wanted (PlayerTurns), so that goes out with the download's end.
    const client = {updatePeers: vi.fn()};
    const scheduler = {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()};
    const manager = new DownloadManager(client, scheduler);
    manager.downloaders = [];
    manager.testing = false;
    const done = {entry: {status: DownloadStatus.DOWNLOAD_COMPLETE}, stats: {loaded: 1000}};
    manager.onDownloaderFinished(done, done.entry);
    expect(client.updatePeers).toHaveBeenCalledTimes(1);
    expect(manager.activeCount()).toBe(0);
  });

  it('ignores a watcher that gives up after its download is over', async () => {
    // "aborted" after "done" leaves the stored fragment as it is
    const manager = new DownloadManager(null);
    manager.blobStore = {saveBlobAsync: async () => {}, getBlob: () => null, deleteBlob() {}, close() {}};
    manager.downloaders = [idleDownloader()];
    const callbacks = {onSuccess: vi.fn(), onAbort: vi.fn(), onFail: vi.fn()};
    const watcher = manager.getFile({url: 'https://example.com/a.ts', responseType: 'arraybuffer'}, callbacks, 0);
    const entry = watcher.entry;
    entry.status = DownloadStatus.DOWNLOAD_INITIATED;
    entry.downloader = manager.downloaders[0];
    await entry.onSuccess({data: new ArrayBuffer(4), headers: {}}, {}, entry, null);
    expect(callbacks.onSuccess).toHaveBeenCalledTimes(1);
    expect(entry.status).toBe(DownloadStatus.DOWNLOAD_COMPLETE);

    watcher.abort();
    expect(callbacks.onAbort).not.toHaveBeenCalled();
    expect(entry.status).toBe(DownloadStatus.DOWNLOAD_COMPLETE);
  });

  it('reads the downloader limit the same way for the speed test and the key', () => {
    // 0 meant "never add one" to the speed test, and "no limit" to the add-downloader key.
    // 0 is the least that downloads now (1), no value the most (6).
    const limit = (maximumDownloaders) => new DownloadManager({options: {maximumDownloaders}}).downloaderLimit();
    expect([0, undefined, null, NaN, -2, 1, 3, 6, 9, 2.7].map(limit)).toEqual([1, 6, 6, 6, 6, 1, 3, 6, 6, 2]);
    expect(new DownloadManager(null).downloaderLimit()).toBe(6);
  });

  // A request queued during a reset (no downloaders) still starts: reset() starts the queue.
  describe('a request made while a reset has no downloaders', () => {
    const details = {url: 'https://cdn.example/live.mpd', responseType: 'text'};
    const callbacks = () => ({onSuccess() {}, onFail() {}, onAbort() {}});

    // Each test destroys its manager, or its retries land in the next test's stub.
    it('starts once the reset has its downloaders', async () => {
      globalThis.self = globalThis;
      vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
      let manager;
      try {
        manager = new DownloadManager({options: {maximumDownloaders: 6}, resetFailed() {}});
        const resetting = manager.reset();
        expect(manager.downloaders).toHaveLength(0);
        const watcher = manager.getFile(details, callbacks());
        expect(watcher.entry.status).toBe(DownloadStatus.ENQUEUED);
        await resetting;
        expect(watcher.entry.status).toBe(DownloadStatus.DOWNLOAD_INITIATED);
      } finally {
        manager?.destroy();
        vi.unstubAllGlobals();
      }
    });

    it('starts the next video\'s request at once after a failure in the last one', async () => {
      // A failure's one-second cooldown went on into the next video: its first downloads
      // waited, as the purpose-stops' did before.
      globalThis.self = globalThis;
      vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
      let manager;
      try {
        manager = new DownloadManager({options: {maximumDownloaders: 6}, resetFailed() {}});
        manager.lastFailed = Date.now();
        await manager.reset();
        const watcher = manager.getFile(details, callbacks());
        expect(watcher.entry.status).toBe(DownloadStatus.DOWNLOAD_INITIATED);
      } finally {
        manager?.destroy();
        vi.unstubAllGlobals();
      }
    });

    it('adds the downloaders of only the newest of two resets that overlap', async () => {
      // The first, waiting for its storage, came back and added its downloaders to the second's:
      // with a limit of one, two downloaders ran.
      globalThis.self = globalThis;
      vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
      let manager;
      try {
        manager = new DownloadManager({options: {maximumDownloaders: 1}, resetFailed() {}});
        const first = manager.reset();
        const second = manager.reset();
        await Promise.all([first, second]);
        expect(manager.downloaders).toHaveLength(1);
      } finally {
        manager?.destroy();
        vi.unstubAllGlobals();
      }
    });

    it('starts when another request joins it', () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const stranded = manager.getFile(details, callbacks());
      // Downloaders back, and no queueNext: as reset() left it.
      manager.downloaders = [idleDownloader()];
      const joined = manager.getFile(details, callbacks());
      expect(joined.entry).toBe(stranded.entry);
      expect(manager.downloaders[0].entry).toBe(stranded.entry);
      expect(manager.queue).toHaveLength(0);
    });
  });

  // The speed test starts with three downloaders and decides per sample; a 429 or 503 gets half.
  describe('a fast start that backs off when a server asks', () => {
    const client = (maximumDownloaders = 6) => ({
      options: {maximumDownloaders},
      resetFailed: vi.fn(),
    });
    /** A downloader that finished a download, failed with an HTTP status or not. */
    const finished = (code, retryAfter) => Object.assign(idleDownloader(), {
      getSpeed: () => 1e6,
      abort: vi.fn(),
      stats: code ? {error: {code, text: '', ...(retryAfter !== undefined ? {retryAfter} : {})}} : {},
    });
    const failedEntry = {status: DownloadStatus.DOWNLOAD_FAILED};
    /** A download of 1 s ends there, which brought so many bytes. */
    const brings = (manager, downloader, bytes) => {
      downloader.getSpeed = () => bytes;
      manager.countDownloaded(bytes, 1000);
      manager.onDownloaderFinished(downloader, {status: DownloadStatus.DOWNLOAD_COMPLETE});
    };

    beforeEach(() => {
      vi.stubGlobal('navigator', {onLine: true});
      vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('starts a video with three downloaders, the limit allowing, and one once a server throttled', async () => {
      const start = async (limit, throttled = false) => {
        const manager = new DownloadManager(client(limit));
        manager.throttled = throttled;
        await manager.reset();
        return manager.downloaders.length;
      };
      expect(await start(6)).toBe(3);
      expect(await start(2)).toBe(2);
      expect(await start(1)).toBe(1);
      expect(await start(6, true)).toBe(1);

      // A Retry-After held the last video's downloads; the next video's server is asked anew.
      const held = new DownloadManager(client());
      held.holdUntil = Date.now() + 20000;
      await held.reset();
      expect(held.holdUntil).toBe(0);
    });

    it('adds a downloader after each speed sample that shows a gain', () => {
      // each round (every downloader heard) is a sample
      const manager = new DownloadManager(client());
      manager.downloaders = [finished(), finished(), finished()];
      const round = (bytes) => manager.downloaders.slice().forEach((d) => brings(manager, d, bytes));
      round(1e6);
      expect(manager.downloaders).toHaveLength(4);
      round(2e6);
      expect(manager.downloaders).toHaveLength(5);
    });

    it('still decides when a sample came with no speed (a cache hit)', () => {
      // A cache answer (speed 0) still closes the round.
      const manager = new DownloadManager(client());
      manager.downloaders = [finished(), finished(), finished()];
      manager.downloaders[0].getSpeed = () => 0;
      manager.onDownloaderFinished(manager.downloaders[0], {status: DownloadStatus.DOWNLOAD_COMPLETE});
      manager.downloaders[0].getSpeed = () => 1e6;
      const round = () => manager.downloaders.slice(0, 3).forEach((d) => brings(manager, d, 1e6));
      round();
      round();
      expect(manager.downloaders).toHaveLength(4);
    });

    it('closes a round on the downloaders there, one dropped meanwhile', () => {
      // heard by downloader, not by place in the list
      const manager = new DownloadManager(client());
      const [a, b, c] = [finished(), finished(), finished()];
      manager.downloaders = [a, b, c];
      brings(manager, b, 1e6);
      manager.onDownloaderFinished(a, failedEntry);
      expect(manager.downloaders).toEqual([b, c]);
      brings(manager, c, 1e6);
      // The round closed: its sample decided, and a downloader came in for the one dropped.
      expect(manager.downloaders).toHaveLength(3);
    });

    describe('how many run at once while the player is short of video (urgentParallel)', () => {
      // PlayheadFirst runs as many as the speed test found, not two: per-connection limits need
      // more.

      /** The speed test's rounds, the total speed a function of how many downloaders there are. */
      const runTest = (manager, total) => {
        for (let i = 0; i < 40 && manager.testing; i++) {
          const count = manager.downloaders.length;
          manager.downloaders.slice().forEach((d) => brings(manager, d, total(count) / count));
        }
      };
      const fresh = () => {
        const manager = new DownloadManager(client());
        manager.downloaders = [finished(), finished(), finished()];
        return manager;
      };

      it('runs all its downloaders while the speed test measures them', () => {
        expect(fresh().urgentParallel()).toBe(3);
      });

      it('runs all of them on a server that limits each connection', () => {
        const manager = fresh();
        runTest(manager, (count) => count * 2e5);
        expect(manager.downloaders).toHaveLength(6);
        expect(manager.urgentParallel()).toBe(6);
      });

      it('runs all of them on a server that limits each connection, one failed during the test', () => {
        // A round with a dropped downloader is not read as one more's share (no 0.5 / 0).
        const manager = new DownloadManager(client());
        manager.downloaders = [finished()];
        brings(manager, manager.downloaders[0], 2e5);
        const [first, second] = manager.downloaders;
        expect(second).toBeDefined();
        // The first fails (dropped), and the one left is a little faster than the first sample.
        manager.onDownloaderFinished(first, failedEntry);
        expect(manager.downloaders).toEqual([second]);
        second.getSpeed = () => 2.2e5;
        brings(manager, second, 2.2e5);
        runTest(manager, (count) => count * 2.2e5);
        expect(manager.downloaders).toHaveLength(6);
        expect(manager.urgentParallel()).toBe(6);
      });

      it('runs two on a line the downloads share, where one more added nothing', () => {
        const manager = fresh();
        runTest(manager, () => 1.5e6);
        expect(manager.testing).toBe(false);
        expect(manager.urgentParallel()).toBe(2);
      });

      it('runs two where one more brought less than half its share', () => {
        const manager = fresh();
        // 500 kB/s per connection on a 1.6 MB/s line: the fourth adds a little, the fifth nothing.
        runTest(manager, (count) => Math.min(count * 5e5, 1.6e6));
        expect(manager.downloaders).toHaveLength(5);
        expect(manager.urgentParallel()).toBe(2);
      });

      it('runs two where each one more added a little, up to the limit (a line they share)', () => {
        const manager = fresh();
        runTest(manager, (count) => 1.5e6 + count * 1e4);
        expect(manager.downloaders).toHaveLength(6);
        expect(manager.testing).toBe(false);
        expect(manager.urgentParallel()).toBe(2);
      });

      it('tells the other players of a server that limits each connection only once the test is done', () => {
        // perConnection while the test runs, a shared line at its end: background players keep
        // waiting their turn.
        const early = fresh();
        let rounds = 0;
        for (; rounds < 40 && early.testing && early.perConnection !== true; rounds++) {
          const count = early.downloaders.length;
          early.downloaders.slice().forEach((d) => brings(early, d, (count === 3 ? 1.5e6 : 2.1e6) / count));
        }
        // Mid-test, after the gain: perConnection is true, and nobody is told so yet.
        expect(early.testing).toBe(true);
        expect(early.perConnection).toBe(true);
        expect(early.limitedPerConnection()).toBe(false);
        runTest(early, (count) => (count === 3 ? 1.5e6 : 2.1e6));
        expect(early.testing).toBe(false);
        expect(early.limitedPerConnection()).toBe(false);

        const limited = fresh();
        runTest(limited, (count) => count * 2e5);
        expect(limited.testing).toBe(false);
        expect(limited.limitedPerConnection()).toBe(true);

        // A test cut short after that gain (the user's Minus key): no verdict to tell.
        const cut = fresh();
        for (let i = 0; i < 40 && cut.testing && cut.perConnection !== true; i++) {
          const count = cut.downloaders.length;
          cut.downloaders.slice().forEach((d) => brings(cut, d, (count === 3 ? 1.5e6 : 2.1e6) / count));
        }
        expect(cut.perConnection).toBe(true);
        cut.removeDownloader();
        expect(cut.testing).toBe(false);
        expect(cut.perConnection).toBe(true);
        expect(cut.limitedPerConnection()).toBe(false);
      });

      it('runs two after a gain that came from elsewhere, once (other players stepping aside)', () => {
        const manager = fresh();
        // The line's speed doubles as the fourth is added, then stays.
        runTest(manager, (count) => (count >= 4 ? 3e6 : 1.5e6));
        expect(manager.testing).toBe(false);
        expect(manager.urgentParallel()).toBe(2);
      });

      it('runs two again once a server asks to slow down, until a probe finds more', () => {
        const manager = fresh();
        runTest(manager, (count) => count * 2e5);
        manager.slowDown(0);
        expect(manager.downloaders).toHaveLength(3);
        expect(manager.urgentParallel()).toBe(2);
      });

      it('stands still while the video waits during it, and measures afresh after (holdTest)', () => {
        // Playback's request alone has a shared line to itself: a round taken then reads as if each connection had so much.
        const line = 1.5e6;
        const alone = (manager) => manager.downloaders.slice().forEach((d) => brings(manager, d, line));
        const firstRound = (manager) => {
          manager.downloaders.slice().forEach((d) => brings(manager, d, line / 3));
          expect(manager.downloaders).toHaveLength(4);
        };

        // What the hold prevents: one more connection for a gain that was none.
        const unheld = fresh();
        firstRound(unheld);
        alone(unheld);
        expect(unheld.downloaders).toHaveLength(5);
        expect(unheld.perConnection).toBe(true);

        const held = fresh();
        firstRound(held);
        held.holdTest(true);
        alone(held);
        expect(held.testing).toBe(true);
        expect(held.downloaders).toHaveLength(4);
        held.holdTest(false);
        runTest(held, () => line);
        expect(held.downloaders).toHaveLength(4);
        expect(held.sharesLine()).toBe(true);

        // Nor does it take anything from a server that limits each connection.
        const limited = fresh();
        limited.downloaders.slice().forEach((d) => brings(limited, d, 2e5));
        limited.holdTest(true);
        limited.holdTest(false);
        runTest(limited, (count) => count * 2e5);
        expect(limited.sharesLine()).toBe(false);
        expect(limited.urgentParallel()).toBe(6);
      });

      it('holds nothing once the speed test is over (holdTest)', () => {
        const manager = fresh();
        runTest(manager, () => 1.5e6);
        manager.holdTest(true);
        expect(manager.testHeld).toBe(false);
      });

      it('tells a line the downloads share only once the speed test found it (sharesLine)', () => {
        // The client then downloads only what the playhead waits for, while it has nothing.
        expect(fresh().sharesLine()).toBe(false);
        const shared = fresh();
        runTest(shared, () => 1.5e6);
        expect(shared.sharesLine()).toBe(true);
        const perConnection = fresh();
        runTest(perConnection, (count) => count * 2e5);
        expect(perConnection.sharesLine()).toBe(false);
        // after a slow-down nothing is known until a probe measures again
        shared.downloaders.forEach((downloader) => {
          downloader.retire ??= vi.fn();
        });
        shared.slowDown(0);
        expect(shared.sharesLine()).toBe(false);
        // Found while the test still adds downloaders: not held back yet; the test goes on to the
        // limit.
        const midway = fresh();
        for (let round = 0; round < 2; round++) {
          const count = midway.downloaders.length;
          midway.downloaders.slice().forEach((downloader) => brings(midway, downloader, (1.5e6 + count * 1e4) / count));
        }
        expect(midway.testing).toBe(true);
        expect(midway.perConnection).toBe(false);
        expect(midway.sharesLine()).toBe(false);
      });

      it('knows when playback has a request downloading or queued (playbackAsked)', () => {
        const manager = fresh();
        expect(manager.playbackAsked()).toBe(false);
        manager.queue.push({priority: 0}, {priority: -1});
        expect(manager.playbackAsked()).toBe(false);
        manager.downloaders[0].entry = {priority: 1000};
        expect(manager.playbackAsked()).toBe(true);
        manager.downloaders[0].entry = null;
        manager.queue.push({priority: 1000});
        expect(manager.playbackAsked()).toBe(true);
      });
    });

    it('hears a real 429 through FetchLoader and StandardDownloader, with its Retry-After', async () => {
      globalThis.self = globalThis;
      vi.stubGlobal('fetch', vi.fn(async () => new Response('', {status: 429, statusText: 'Too Many Requests', headers: {'Retry-After': '4'}})));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const manager = new DownloadManager(client());
      manager.downloaders = Array.from({length: 4}, () => new StandardDownloader(manager));
      const entry = {
        details: {url: 'https://cdn.example/1.ts'},
        getRequest: async () => ({url: 'https://cdn.example/1.ts', responseType: 'arraybuffer', headers: {}}),
        onFail() {
          this.status = DownloadStatus.DOWNLOAD_FAILED;
        },
        onAbort() {
          this.status = DownloadStatus.DOWNLOAD_FAILED;
        },
        onProgress() {},
      };
      const start = Date.now();
      manager.downloaders[0].run(entry);
      await vi.advanceTimersByTimeAsync(10);
      expect(manager.downloaders).toHaveLength(2);
      expect(manager.throttled).toBe(true);
      expect(manager.holdUntil - start).toBeGreaterThanOrEqual(4000);
      expect(manager.holdUntil - start).toBeLessThan(4100);
    });

    it('does not read the last download\'s error as the next one\'s', () => {
      const downloader = new StandardDownloader({onDownloaderFinished: vi.fn(), countDownloaded: vi.fn()});
      downloader.stats = {error: {code: 429, text: ''}};
      downloader.run({getRequest: () => new Promise(() => {})});
      expect(downloader.stats).toBe(null);
    });

    it('keeps the one-downloader drop for other failures', () => {
      const manager = new DownloadManager(client());
      manager.testing = false;
      manager.downloaders = Array.from({length: 4}, () => finished(500));
      manager.onDownloaderFinished(manager.downloaders[0], failedEntry);
      expect(manager.downloaders).toHaveLength(3);
      expect(manager.throttled).toBe(false);
    });

    it('starts no download before the server\'s Retry-After is over, and waits 30 s at most', () => {
      const run = (retryAfter) => {
        const manager = new DownloadManager(client());
        manager.downloaders = [idleDownloader()];
        manager.slowDown(retryAfter);
        manager.queue.push({status: DownloadStatus.ENQUEUED, details: {}});
        manager.queueNext();
        return manager;
      };
      const started = (manager) => manager.downloaders.some((downloader) => downloader.entry);

      const asked = run(5000);
      vi.advanceTimersByTime(4900);
      expect(started(asked)).toBe(false);
      vi.advanceTimersByTime(300);
      expect(started(asked)).toBe(true);

      const tooLong = run(600000);
      vi.advanceTimersByTime(DownloadManager.MaxRetryAfterMs - 200);
      expect(started(tooLong)).toBe(false);
      vi.advanceTimersByTime(400);
      expect(started(tooLong)).toBe(true);
    });
  });

  describe('backing off and coming back', () => {
    const client = (maximumDownloaders = 6) => ({
      options: {maximumDownloaders},
      resetFailed: vi.fn(),
    });
    /** A downloader that is not downloading anything. slowDown() retires the ones it cuts. */
    const idleDownloader = () => ({
      canHandle: () => true,
      run(entry) {
        this.entry = entry;
      },
      abort: vi.fn(),
      retire: vi.fn(),
    });
    /** A downloader that just finished a download, failed with an HTTP status or not. */
    const finished = (code, retryAfter) => Object.assign(idleDownloader(), {
      getSpeed: () => 1e6,
      stats: code ? {error: {code, text: '', ...(retryAfter !== undefined ? {retryAfter} : {})}} : {},
    });
    const failedEntry = {status: DownloadStatus.DOWNLOAD_FAILED};

    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal('navigator', {onLine: true});
      vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('halves the downloaders once per slow-down burst, not once per answer', () => {
      const manager = new DownloadManager(client());
      manager.downloaders = Array.from({length: 8}, () => finished(429));

      manager.slowDown(0);
      expect(manager.downloaders).toHaveLength(4);
      expect(manager.slowDowns).toBe(1);

      // A second 429 or 503 inside SlowDownSettleMs is the same burst: no second halving.
      manager.slowDown(0);
      expect(manager.downloaders).toHaveLength(4);
      expect(manager.slowDowns).toBe(1);

      // One after the settle window is a new burst.
      vi.advanceTimersByTime(DownloadManager.SlowDownSettleMs);
      manager.slowDown(0);
      expect(manager.downloaders).toHaveLength(2);
      expect(manager.slowDowns).toBe(2);
    });

    it('hands the entry of a cut downloader mid-fetch back to the queue, and its watchers hear nothing', () => {
      const manager = new DownloadManager(client());
      const kept = Object.assign(finished(), {canHandle: () => !kept.entry});
      const cut = new StandardDownloader(manager);
      manager.downloaders = [kept, cut];

      const entry = {
        priority: 1,
        getRequest: () => new Promise(() => {}), // the loader is still fetching
        onAbort: vi.fn(),
        onFail: vi.fn(),
        onSuccess: vi.fn(),
        onProgress: vi.fn(),
      };
      cut.run(entry);
      expect(cut.entry).toBe(entry);
      expect(entry.status).toBe(DownloadStatus.DOWNLOAD_INITIATED);

      // Work of higher and lower priority is already waiting.
      const higher = {status: DownloadStatus.ENQUEUED, priority: 2, details: {}};
      const lower = {status: DownloadStatus.ENQUEUED, priority: 0, details: {}};
      manager.queue = [higher, lower];

      manager.slowDown(5000);

      // The cut downloader let go of the entry without telling its watchers...
      expect(manager.downloaders).toHaveLength(1);
      expect(manager.downloaders[0]).toBe(kept);
      expect(cut.entry).toBe(null);
      expect(entry.downloader).toBe(null);
      expect(entry.onAbort).not.toHaveBeenCalled();
      expect(entry.onFail).not.toHaveBeenCalled();
      // ...and put it back in the queue, after higher or equal priority work.
      expect(entry.status).toBe(DownloadStatus.ENQUEUED);
      expect(manager.queue[0]).toBe(higher);
      expect(manager.queue[1]).toBe(entry);
      expect(manager.queue[2]).toBe(lower);

      // Nothing starts while the Retry-After holds...
      vi.advanceTimersByTime(4900);
      expect(kept.entry).toBeUndefined();
      vi.advanceTimersByTime(200);
      // ...then the higher-priority entry goes first...
      expect(kept.entry).toBe(higher);
      // ...and once it is done, a kept downloader runs the handed-back entry.
      kept.entry = null;
      manager.onDownloaderFinished(kept, {status: DownloadStatus.DOWNLOAD_COMPLETE});
      expect(kept.entry).toBe(entry);
    });

    it('does not abort a cut downloader that is delivering a finished download', async () => {
      const manager = new DownloadManager(client());
      const kept = idleDownloader();
      const delivering = new StandardDownloader(manager);
      manager.downloaders = [kept, delivering];

      let finish;
      const entry = {
        getRequest: () => new Promise(() => {}),
        onSuccess() {
          entry.status = DownloadStatus.DOWNLOAD_COMPLETE;
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
        onAbort: vi.fn(),
        onFail: vi.fn(),
        onProgress: vi.fn(),
      };
      const onSuccess = vi.spyOn(entry, 'onSuccess');
      delivering.run(entry);

      // The loader handed the whole payload over; the downloader is now delivering it.
      delivering.onSuccess(new Response(''), {loaded: 1, loading: {start: 0}}, entry, null);
      await Promise.resolve();
      expect(delivering.delivering).toBe(true);
      expect(onSuccess).toHaveBeenCalled();

      manager.slowDown(0);
      expect(delivering.delivering).toBe(true);
      expect(delivering.entry).toBe(entry);
      expect(entry.onAbort).not.toHaveBeenCalled();
      expect(entry.onFail).not.toHaveBeenCalled();

      // The delivery it started finishes: the watchers get onSuccess, not an abort.
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(delivering.delivering).toBe(false);
      expect(delivering.entry).toBe(null);
      expect(entry.downloader).toBe(null);
      expect(manager.retiring.size).toBe(0);
    });

    it('still stops a downloader that was taken away while delivering when the player resets', async () => {
      const manager = new DownloadManager(client());
      const delivering = new StandardDownloader(manager);
      manager.downloaders = [idleDownloader(), delivering];
      const entry = {
        getRequest: () => new Promise(() => {}),
        onSuccess: () => new Promise(() => {}), // still delivering
        onAbort: vi.fn(),
        onFail: vi.fn(),
        onProgress: vi.fn(),
      };
      delivering.run(entry);
      delivering.onSuccess(new Response(''), {loaded: 1, loading: {start: 0}}, entry, null);
      await Promise.resolve();
      manager.slowDown(0);
      expect(manager.retiring.has(delivering)).toBe(true);

      // A new video: an old piece must not reach the player torn down for it.
      await manager.reset();
      expect(entry.onAbort).toHaveBeenCalled();
      expect(manager.retiring.size).toBe(0);
    });

    it('probes no sooner than the Retry-After hold is over', () => {
      const manager = new DownloadManager(client());
      manager.downloaders = [finished(), finished()];
      manager.slowDown(0);
      // A later answer of the same burst asks for longer than the calm period.
      manager.slowDown(DownloadManager.MaxRetryAfterMs);
      vi.advanceTimersByTime(DownloadManager.CalmPeriodMs);
      manager.onDownloaderFinished(manager.downloaders[0], {status: DownloadStatus.DOWNLOAD_COMPLETE});
      expect(manager.probing).toBe(false);
      vi.advanceTimersByTime(DownloadManager.MaxRetryAfterMs - DownloadManager.CalmPeriodMs);
      manager.onDownloaderFinished(manager.downloaders[0], {status: DownloadStatus.DOWNLOAD_COMPLETE});
      expect(manager.probing).toBe(true);
    });

    it('probes again after a calm period when the next video\'s probe was stopped short', async () => {
      const manager = new DownloadManager(client());
      manager.throttled = true;
      await manager.reset();
      expect(manager.probing).toBe(true);
      // The add-downloader key ends the speed test by hand.
      manager.addDownloader();
      expect(manager.testing).toBe(false);
      manager.downloaders.forEach((d) => {
        d.getSpeed = () => 1e6;
      });
      vi.advanceTimersByTime(DownloadManager.CalmPeriodMs);
      manager.onDownloaderFinished(manager.downloaders[0], {status: DownloadStatus.DOWNLOAD_COMPLETE});
      expect(manager.testing).toBe(true);
      expect(manager.probing).toBe(true);
    });

    it('comes back only after the calm period, probes, and calms down when the speed stops improving', () => {
      const manager = new DownloadManager(client());
      manager.slowDown(0);
      expect(manager.throttled).toBe(true);
      expect(manager.probing).toBe(false);

      // A successful download while the calm period is still running brings nothing back.
      manager.downloaders = [finished(), finished(), finished()];
      manager.onDownloaderFinished(manager.downloaders[0], {status: DownloadStatus.DOWNLOAD_COMPLETE});
      expect(manager.probing).toBe(false);
      expect(manager.testing).toBe(false);

      // Once the server has been calm for CalmPeriodMs, success starts the probe.
      vi.advanceTimersByTime(DownloadManager.CalmPeriodMs);
      manager.onDownloaderFinished(manager.downloaders[1], {status: DownloadStatus.DOWNLOAD_COMPLETE});
      expect(manager.probing).toBe(true);
      expect(manager.testing).toBe(true);

      // The speed test then adds a downloader per sample while the total speed rises, up to the
      // server's limit.
      for (let i = 0; i < 40 && manager.testing; i++) {
        manager.downloaders.slice().forEach((d) => {
          d.getSpeed = () => 1e6;
          manager.countDownloaded(1e6, 1000);
          manager.onDownloaderFinished(d, {status: DownloadStatus.DOWNLOAD_COMPLETE});
        });
      }
      expect(manager.testing).toBe(false);
      expect(manager.downloaders).toHaveLength(6);
      expect(manager.probing).toBe(false);
      expect(manager.throttled).toBe(false);
      expect(manager.slowDowns).toBe(0);
    });

    describe('how many downloads the server took (ServerLimit)', () => {
      /** @param {number} running - A manager with this many downloaders, all downloading. */
      const refusedAt = (running) => {
        const manager = new DownloadManager(client());
        manager.downloaders = Array.from({length: running}, () => Object.assign(finished(), {entry: {}}));
        manager.slowDown(0);
        return manager;
      };
      const probe = (manager) => {
        vi.advanceTimersByTime(DownloadManager.MaxCalmPeriodMs);
        for (const downloader of manager.downloaders) downloader.entry = null;
        manager.onDownloaderFinished(manager.downloaders[0], {status: DownloadStatus.DOWNLOAD_COMPLETE});
        expect(manager.probing).toBe(true);
        for (let i = 0; i < 40 && manager.testing; i++) {
          manager.downloaders.slice().forEach((d) => {
            d.getSpeed = () => 1e6;
            manager.countDownloaded(1e6, 1000);
            manager.onDownloaderFinished(d, {status: DownloadStatus.DOWNLOAD_COMPLETE});
          });
        }
      };

      it('climbs back to it and stays, instead of asking for one too many each time', () => {
        // A server allowing four connections (503 to a fifth): each probe went past it and halved them, down to two or one.
        const manager = refusedAt(5);
        expect(manager.downloaders).toHaveLength(2);
        probe(manager);
        expect(manager.downloaders).toHaveLength(4);
        expect(manager.throttled).toBe(false);
        expect(manager.limitedPerConnection()).toBe(true);
      });

      it('forgets it where the server refuses that many too: it counts something else', () => {
        const manager = refusedAt(5);
        manager.downloaders = Array.from({length: 4}, () => Object.assign(finished(), {entry: {}}));
        vi.advanceTimersByTime(DownloadManager.SlowDownSettleMs);
        manager.slowDown(0);
        expect(manager.downloaders).toHaveLength(2);
        expect(manager.serverLimit.count).toBe(null);
        probe(manager);
        expect(manager.downloaders).toHaveLength(6);
      });

      it('takes none from a download refused alone, and forgets it with the key and the next video', async () => {
        expect(refusedAt(1).serverLimit.count).toBe(null);
        const manager = refusedAt(4);
        expect(manager.serverLimit.count).toBe(3);
        manager.addDownloader();
        expect(manager.serverLimit.count).toBe(null);
        const next = refusedAt(4);
        await next.reset();
        expect(next.serverLimit.count).toBe(null);
      });

      /** One file that came, asked for beside as many as there are downloaders. */
      const comes = (manager) => {
        const last = manager.downloaders.at(-1);
        last.beside = manager.downloaders.length;
        manager.onDownloaderFinished(last, {status: DownloadStatus.DOWNLOAD_COMPLETE});
      };

      it('tries one more after a calm time: a server busy for a moment gets all again', () => {
        // Refused once with two running: one connection for the rest of the video.
        const manager = refusedAt(2);
        probe(manager);
        expect(manager.downloaders).toHaveLength(1);
        comes(manager);
        expect(manager.downloaders).toHaveLength(2);
        expect(manager.testing).toBe(false);
        // The second one's file came: the test goes on from there.
        comes(manager);
        expect(manager.serverLimit.count).toBe(null);
        expect(manager.testing).toBe(true);
        for (let i = 0; i < 40 && manager.testing; i++) {
          manager.downloaders.slice().forEach((d) => {
            d.getSpeed = () => 1e6;
            manager.countDownloaded(1e6, 1000);
            manager.onDownloaderFinished(d, {status: DownloadStatus.DOWNLOAD_COMPLETE});
          });
        }
        expect(manager.downloaders).toHaveLength(6);
        expect(manager.limitedPerConnection()).toBe(true);
      });

      it('loses only the one more when that is refused again, and waits longer each time', () => {
        const manager = refusedAt(4);
        probe(manager);
        comes(manager);
        const waits = [];
        for (let i = 0; i < 4; i++) {
          // One past the limit since the last file, all downloading.
          expect(manager.downloaders).toHaveLength(4);
          manager.downloaders.forEach((d) => Object.assign(d, {entry: {}, retire: vi.fn()}));
          const refused = Date.now();
          manager.slowDown(0);
          expect(manager.downloaders).toHaveLength(3);
          expect(manager.throttled).toBe(false);
          expect(manager.limitedPerConnection()).toBe(true);
          while (manager.downloaders.length < 4) {
            vi.advanceTimersByTime(5000);
            comes(manager);
          }
          waits.push((Date.now() - refused) / 1000);
        }
        expect(waits).toEqual([60, 120, 120, 120]);
      });

      it('learns nothing from a refusal of as many as came before, or beside another host\'s downloads', () => {
        const manager = new DownloadManager(client());
        const from = (host) => Object.assign(finished(), {beside: 2, stats: {loading: {start: 0}}, entry: {url: `https://${host}/a.ts`, responseType: 'arraybuffer'}});
        manager.downloaders = [from('cdn.example'), from('cdn.example')];
        manager.noteHost(manager.downloaders[1], {...manager.downloaders[1].entry, status: DownloadStatus.DOWNLOAD_COMPLETE});
        manager.slowDown(0, 'cdn.example');
        expect(manager.downloaders).toHaveLength(1);
        expect(manager.serverLimit.count).toBe(null);

        const mixed = new DownloadManager(client());
        mixed.downloaders = [from('cdn.example'), from('cdn.example'), from('keys.example')];
        mixed.slowDown(0, 'keys.example');
        expect(mixed.downloaders).toHaveLength(1);
        expect(mixed.serverLimit.count).toBe(null);
      });
    });

    it('doubles the calm period per slow-down in a row, up to MaxCalmPeriodMs, never below Retry-After', () => {
      const manager = new DownloadManager(client());
      const calmAfter = (retryAfter) => {
        // Each slow-down below is a burst of its own.
        vi.advanceTimersByTime(DownloadManager.SlowDownSettleMs);
        manager.slowDown(retryAfter);
        return manager.calmUntil - Date.now();
      };

      expect(calmAfter(0)).toBe(DownloadManager.CalmPeriodMs);
      expect(calmAfter(0)).toBe(2 * DownloadManager.CalmPeriodMs);
      expect(calmAfter(0)).toBe(4 * DownloadManager.CalmPeriodMs);
      expect(calmAfter(0)).toBe(DownloadManager.MaxCalmPeriodMs);
      expect(calmAfter(0)).toBe(DownloadManager.MaxCalmPeriodMs);

      // A Retry-After longer than the base calm period wins over it.
      const patient = new DownloadManager(client());
      patient.slowDown(90000);
      expect(patient.calmUntil - Date.now()).toBe(90000);
    });

    it('a final 429 or 503 in onDownloaderFinished neither halves again nor drops a downloader', () => {
      const manager = new DownloadManager(client());
      const downloaders = Array.from({length: 4}, () => finished(429));
      manager.downloaders = [...downloaders];
      manager.lastFailed = 12345;
      const slowDown = vi.spyOn(manager, 'slowDown');

      // slowDown() ran when the answer came; the final failure must not run it again.
      manager.onDownloaderFinished(downloaders[0], failedEntry);
      expect(slowDown).not.toHaveBeenCalled();
      expect(manager.downloaders).toEqual(downloaders);
      expect(manager.lastFailed).toBe(12345);
      expect(manager.throttled).toBe(false);

      // A 503 is signalled the same way and behaves the same.
      downloaders[1].stats.error.code = 503;
      manager.onDownloaderFinished(downloaders[1], failedEntry);
      expect(slowDown).not.toHaveBeenCalled();
      expect(manager.downloaders).toEqual(downloaders);
      expect(manager.lastFailed).toBe(12345);
    });

    it('retries a real 429 through FetchLoader and StandardDownloader after its Retry-After', async () => {
      globalThis.self = globalThis;
      const fetchMock = vi.fn()
          .mockResolvedValueOnce(new Response('', {
            status: 429,
            statusText: 'Too Many Requests',
            headers: {'Retry-After': '4'},
          }))
          .mockResolvedValueOnce(new Response('small body', {status: 200, headers: {'Content-Type': 'text/plain'}}));
      // only this test's own fetches count (a retry another test left running could land here)
      const fetches = [];
      vi.stubGlobal('fetch', (...args) => {
        const address = String(args[0]?.url ?? args[0]);
        if (address !== 'https://cdn.example/1.ts') return new Promise(() => {});
        fetches.push({at: Date.now() - start, stack: new Error().stack.split('\n').slice(2, 8).join(' | ')});
        return fetchMock(...args);
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const manager = new DownloadManager(client());
      manager.downloaders = Array.from({length: 4}, () => new StandardDownloader(manager));
      const start = Date.now();

      const entry = {
        details: {url: 'https://cdn.example/1.ts'},
        getRequest: async () => ({url: 'https://cdn.example/1.ts', responseType: 'arraybuffer', headers: {}}),
        onSuccess() {
          this.status = DownloadStatus.DOWNLOAD_COMPLETE;
        },
        onFail() {
          this.status = DownloadStatus.DOWNLOAD_FAILED;
        },
        onAbort() {
          this.status = DownloadStatus.DOWNLOAD_FAILED;
        },
        onProgress() {},
      };
      const onSuccess = vi.spyOn(entry, 'onSuccess');

      manager.downloaders[0].run(entry);
      // The 429 halves the pool at once and holds new downloads for its Retry-After.
      await vi.advanceTimersByTimeAsync(10);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(manager.slowDowns).toBe(1);
      expect(manager.throttled).toBe(true);
      expect(manager.downloaders).toHaveLength(2);
      expect(manager.holdUntil - start).toBeGreaterThanOrEqual(4000);
      expect(manager.holdUntil - start).toBeLessThan(4100);

      // The same downloader waits the Retry-After out...
      await vi.advanceTimersByTimeAsync(3500);
      expect(fetchMock, JSON.stringify(fetches)).toHaveBeenCalledTimes(1);
      // ...gets the whole body on the retry, and the entry succeeds.
      await vi.advanceTimersByTimeAsync(700);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onSuccess).toHaveBeenCalled();
      expect(entry.status).toBe(DownloadStatus.DOWNLOAD_COMPLETE);
      expect(manager.slowDowns).toBe(1);
    });

    it('starts the next video with one downloader after a slow-down, its speed test a probe', async () => {
      const manager = new DownloadManager(client());
      manager.downloaders = Array.from({length: 4}, () => finished(429));
      manager.slowDown(0);
      expect(manager.throttled).toBe(true);
      expect(manager.downloaders).toHaveLength(2);

      // The next video starts carefully, with one downloader, and its speed test probes.
      await manager.reset();
      expect(manager.downloaders).toHaveLength(1);
      expect(manager.slowDowns).toBe(1);
      expect(manager.testing).toBe(true);
      expect(manager.probing).toBe(true);

      // It climbs while the speed rises; reaching the limit without a slow-down ends the caution.
      for (let i = 0; i < 40 && manager.testing; i++) {
        manager.downloaders.slice().forEach((d) => {
          d.getSpeed = () => 1e6;
          manager.countDownloaded(1e6, 1000);
          manager.onDownloaderFinished(d, {status: DownloadStatus.DOWNLOAD_COMPLETE});
        });
      }
      expect(manager.downloaders).toHaveLength(6);
      expect(manager.throttled).toBe(false);
      expect(manager.slowDowns).toBe(0);
    });
  });
});

describe('DownloadManager stopping every download (a new source, a failed load)', () => {
  /**
   * Downloaders running a download each, as StandardDownloader runs them: a real entry and a
   * loader that stops when told.
   * @param {Object} manager
   * @param {number} count
   * @return {Array<Object>}
   */
  async function running(manager, count) {
    const {DownloadEntry} = await import('../../chrome/player/network/DownloadEntry.mjs');
    return Array.from({length: count}, (_, i) => {
      const downloader = new StandardDownloader(manager);
      const entry = new DownloadEntry({url: `https://cdn.test/seg-${i}.ts`});
      entry.status = DownloadStatus.DOWNLOAD_INITIATED;
      entry.downloader = downloader;
      downloader.entry = entry;
      downloader.loader = {abort: vi.fn(), destroy: vi.fn(), stats: {}, xhr: null};
      return downloader;
    });
  }

  it('stops all of them, and counts none as a failed download', async () => {
    // Stopping one is no failure: the next downloader is not skipped and no lastFailed holds the
    // next video back.
    vi.stubGlobal('navigator', {onLine: true});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const manager = new DownloadManager({resetFailed: vi.fn()}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    manager.testing = false;
    const downloaders = await running(manager, 4);
    manager.downloaders = downloaders.slice();
    manager.abortAll();
    expect(downloaders.map((downloader) => downloader.loader?.abort ? 'running' : 'stopped')).toEqual(Array(4).fill('stopped'));
    expect(downloaders.every((downloader) => downloader.entry === null)).toBe(true);
    expect(manager.lastFailed).toBe(0);
    expect(manager.droppedDownloaders).toBe(0);
    expect(manager.downloaders).toHaveLength(4);
    // ... and starts no download in the middle of the stop (the stopping flag): each stopped
    // one asked for the next fragment of the video being torn down.
    expect(manager.scheduler.predownloadFragments).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('counts a downloader taken away with the minus key as no failed download', async () => {
    vi.stubGlobal('navigator', {onLine: true});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const manager = new DownloadManager({resetFailed: vi.fn()}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    manager.testing = false;
    const downloaders = await running(manager, 3);
    manager.downloaders = downloaders.slice();
    manager.removeDownloader();
    expect(downloaders[2].entry).toBe(null);
    expect(manager.lastFailed).toBe(0);
    expect(manager.downloaders).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  it('stops all of them when the downloaders are taken away', async () => {
    vi.stubGlobal('navigator', {onLine: true});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const manager = new DownloadManager({resetFailed: vi.fn()}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    manager.testing = false;
    const downloaders = await running(manager, 3);
    manager.downloaders = downloaders.slice();
    manager.removeAllDownloaders();
    expect(downloaders.every((downloader) => downloader.entry === null)).toBe(true);
    expect(manager.lastFailed).toBe(0);
    vi.unstubAllGlobals();
  });
});

describe('DownloadManager cancelling a running download however far in (setYield, cancelIfCheap)', () => {
  // No download is spared for being half in: it shares the line with what a seek waits for.

  /**
   * A manager whose real downloaders run two downloads ahead, each answered with `sent` of its
   * 1000 bytes and then nothing more.
   * @param {number[]} sent - The bytes each download has, in order.
   * @return {Promise<{manager: DownloadManager, details: Object[], watchers: Object[]}>}
   */
  async function downloading(sent) {
    globalThis.self = globalThis;
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const bytes = sent[Number(new URL(url).pathname.match(/\d+/)[0])];
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes));
        },
      }), {status: 200, headers: {'content-length': '1000'}});
    }));
    const manager = new DownloadManager({}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    manager.downloaders = sent.map(() => new StandardDownloader(manager));
    const details = sent.map((_, i) => ({url: `https://cdn.test/seg-${i}.ts`, responseType: 'arraybuffer'}));
    const watchers = details.map((detail) => manager.getFile(detail, {onSuccess: vi.fn(), onAbort: vi.fn()}, 0));
    // Each has its bytes so far, and waits for the rest.
    await vi.waitFor(() => expect(manager.downloaders.map((downloader) => downloader.loader?.stats?.loaded)).toEqual(sent));
    return {manager, details, watchers};
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a player that leaves the network to a watched one cancels a download 900 of 1000 bytes in', async () => {
    const {manager, watchers} = await downloading([900, 100]);
    try {
      manager.setYield(true);
      expect(watchers.map((watcher) => watcher.entry.status))
          .toEqual([DownloadStatus.DOWNLOAD_FAILED, DownloadStatus.DOWNLOAD_FAILED]);
    } finally {
      manager.destroy();
    }
  });

  it('a seek cancels a download 900 of 1000 bytes in, as one 100 bytes in', async () => {
    const {manager, details, watchers} = await downloading([900, 100]);
    try {
      expect(manager.cancelIfCheap(details[0])).toBe(true);
      expect(manager.cancelIfCheap(details[1])).toBe(true);
      expect(watchers.map((watcher) => watcher.entry.status))
          .toEqual([DownloadStatus.DOWNLOAD_FAILED, DownloadStatus.DOWNLOAD_FAILED]);
    } finally {
      manager.destroy();
    }
  });

  describe('a segment playback asked for and gave up (letGo)', () => {
    // A download ahead holding a segment the player gave up at a seek is cancelled with the rest.
    // A real scheduler, short of video or not, its cancellations recorded and nothing downloaded ahead.
    const concentrating = (manager, short, cancelFarDownloads) => {
      const scheduler = new DownloadScheduler(/** @type {any} */ ({}));
      scheduler.concentrating = short;
      scheduler.cancelFarDownloads = cancelFarDownloads;
      scheduler.predownloadFragments = vi.fn(() => false);
      manager.scheduler = scheduler;
    };

    it('falls back to the priority of the download ahead, and has the scheduler cancel the far ones (its window)', async () => {
      const {manager, details, watchers} = await downloading([100]);
      try {
        const playback = manager.getFile(details[0], {onSuccess: vi.fn(), onAbort: vi.fn()}, 1000);
        expect(manager.cancelIfCheap(details[0])).toBe(false);
        concentrating(manager, true, vi.fn(() => manager.cancelIfCheap(details[0])));
        playback.abort();
        expect(manager.scheduler.cancelFarDownloads).toHaveBeenCalledTimes(1);
        expect(watchers[0].entry.status).toBe(DownloadStatus.DOWNLOAD_FAILED);
        expect(watchers[0].callbacks.onAbort).toHaveBeenCalled();
      } finally {
        manager.destroy();
      }
    });

    it('with video enough ahead, only falls back: its downloads far ahead are wanted', async () => {
      const {manager, details, watchers} = await downloading([100]);
      try {
        const playback = manager.getFile(details[0], {onSuccess: vi.fn(), onAbort: vi.fn()}, 1000);
        concentrating(manager, false, vi.fn());
        playback.abort();
        expect(manager.scheduler.cancelFarDownloads).not.toHaveBeenCalled();
        expect(watchers[0].entry.status).toBe(DownloadStatus.DOWNLOAD_INITIATED);
        expect(watchers[0].entry.priority).toBe(0);
      } finally {
        manager.destroy();
      }
    });

    it('keeps playback\'s priority while another request of playback holds it', async () => {
      const {manager, details, watchers} = await downloading([100]);
      try {
        const first = manager.getFile(details[0], {onSuccess: vi.fn()}, 1000);
        manager.getFile(details[0], {onSuccess: vi.fn()}, 1000);
        concentrating(manager, true, vi.fn());
        first.abort();
        expect(watchers[0].entry.priority).toBe(1000);
        expect(manager.scheduler.cancelFarDownloads).not.toHaveBeenCalled();
      } finally {
        manager.destroy();
      }
    });

    it('waiting in the queue, goes back to its place by the priority left', () => {
      const manager = new DownloadManager({});
      manager.downloaders = [];
      const ahead = (name) => manager.getFile({url: `https://cdn.test/${name}.ts`, responseType: 'arraybuffer'}, {onSuccess: vi.fn()}, 0);
      const a = ahead('a');
      const b = ahead('b');
      const playback = manager.getFile({url: 'https://cdn.test/b.ts', responseType: 'arraybuffer'}, {onSuccess: vi.fn()}, 1000);
      expect(manager.queue).toEqual([b.entry, a.entry]);
      playback.abort();
      expect(manager.queue).toEqual([a.entry, b.entry]);
      expect(b.entry.status).toBe(DownloadStatus.ENQUEUED);
      expect(b.entry.priority).toBe(0);
    });

    it('waiting in the queue, leaves it when its last request gives it up', () => {
      // a failed entry left at the head does not block downloads ahead
      const manager = new DownloadManager({});
      manager.downloaders = [];
      const get = (name, priority) => manager.getFile({url: `https://cdn.test/${name}.ts`, responseType: 'arraybuffer'}, {onSuccess: vi.fn()}, priority);
      const a = get('a', 0);
      const playback = get('b', 1000);
      expect(manager.queue).toEqual([playback.entry, a.entry]);
      playback.abort();
      expect(playback.entry.status).toBe(DownloadStatus.DOWNLOAD_FAILED);
      expect(manager.queue).toEqual([a.entry]);
      expect(manager.playbackAsked()).toBe(false);
    });
  });
});

describe('DownloadManager telling which hosts still answer (LinkRecovery)', () => {
  it('goes by files asked for since a time, of the host that failed last', () => {
    const manager = new DownloadManager({resetFailed: vi.fn()}, {predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()});
    const ended = (url, status, start = 0, extra = {}) => manager.noteHost(/** @type {any} */ ({stats: {loading: {start}}}),
        /** @type {any} */ ({url, status, responseType: 'arraybuffer', ...extra}));
    try {
      expect(manager.cameSince(0)).toBe(false);
      ended('https://a.example/1.ts', DownloadStatus.DOWNLOAD_COMPLETE, 100);
      ended('https://b.example/1.ts', DownloadStatus.DOWNLOAD_COMPLETE, 300);
      ended('https://a.example/2.ts', DownloadStatus.DOWNLOAD_FAILED);
      expect(manager.cameSince(200)).toBe(true);
      expect(manager.failingHostWorkedSince(50)).toBe(true);
      expect(manager.failingHostWorkedSince(200)).toBe(false);
      // Asked for before the time, whenever it came; a playlist; a download given up.
      ended('https://a.example/0.ts', DownloadStatus.DOWNLOAD_COMPLETE, 90);
      ended('https://a.example/v.m3u8', DownloadStatus.DOWNLOAD_COMPLETE, 400, {responseType: 'text'});
      ended('https://b.example/2.ts', DownloadStatus.DOWNLOAD_FAILED, 400, {aborted: true});
      expect(manager.failingHostWorkedSince(200)).toBe(false);
      expect(manager.failingHostWorkedSince(99)).toBe(true);
      ended('https://a.example/3.ts', DownloadStatus.DOWNLOAD_COMPLETE, 500);
      expect(manager.failingHostWorkedSince(200)).toBe(true);
    } finally {
      manager.destroy();
    }
  });
});

describe('DownloadManager, a download that fills the RAM share', () => {
  it('writes what went past the share to the disk before the next tick', async () => {
    // Firefox holds a background tab's timers back: kept to its share on the tick alone, a player kept a line's worth
    // more in RAM each second until its late tick (four players of one 60 MB budget held 110 MB on CI, 117 MB with
    // the tick every 3 s).
    const {Fragment} = await import('../../chrome/player/players/Fragment.mjs');
    const fragments = [];
    for (let sn = 0; sn < 40; sn++) {
      const fragment = new Fragment('0:0', sn);
      fragment.start = sn * 2;
      fragment.end = sn * 2 + 2;
      fragment.getContext = () => ({url: `https://cdn.test/${sn}.ts`});
      fragments.push(fragment);
    }
    const client = {
      options: {ramBudget: 10e6, bufferToDisk: true},
      state: {currentTime: 0, playing: false},
      peers: {visible: () => false, livePeers: () => []},
      fragmentsStore: {'0:0': fragments},
      updatePeers: vi.fn(),
    };
    const scheduler = new DownloadScheduler(client);
    scheduler.predownloadFragments = vi.fn();
    const manager = new DownloadManager(client, scheduler);
    client.downloadManager = manager;
    manager.testing = false;
    // 1 MB each; those written stay counted until their write is done (none is, here).
    const inRam = new Set();
    const writing = new Set();
    manager.ramBytes = () => inRam.size * 1e6;
    manager.spillingBytes = () => writing.size * 1e6;
    manager.ramBytesOf = ({url}) => (inRam.has(url) ? 1e6 : 0);
    manager.isSpilling = ({url}) => writing.has(url);
    manager.spill = vi.fn(({url}) => {
      writing.add(url);
      return new Promise(() => {});
    });
    const arrive = (sn) => {
      fragments[sn].status = DownloadStatus.DOWNLOAD_COMPLETE;
      inRam.add(fragments[sn].getContext().url);
    };
    const downloader = /** @type {any} */ ({destroy: vi.fn()});
    manager.downloaders.push(downloader);
    const done = /** @type {any} */ ({status: DownloadStatus.DOWNLOAD_COMPLETE});

    for (let sn = 0; sn < 8; sn++) arrive(sn);
    manager.onDownloaderFinished(downloader, done);
    expect(manager.spill).not.toHaveBeenCalled();
    // 10 MB of 10: down to 75 %, the furthest ahead first, never the next 10 s.
    arrive(8);
    arrive(9);
    manager.onDownloaderFinished(downloader, done);
    expect(manager.spill.mock.calls.map(([{url}]) => url)).toEqual([
      'https://cdn.test/9.ts',
      'https://cdn.test/8.ts',
      'https://cdn.test/7.ts',
    ]);
    // Downloads ahead are held on the tick: a share smaller than the next seconds would be full at every download.
    expect(scheduler.memoryFull).toBe(false);
    expect(scheduler.predownloadFragments).toHaveBeenCalledTimes(2);
  });

  it('lets go of nothing between ticks with no disk (RAM only, a private window)', async () => {
    // Freed without the downloads ahead held, the furthest-ahead fragment was the next to download again.
    const {Fragment} = await import('../../chrome/player/players/Fragment.mjs');
    const fragments = [];
    for (let sn = 0; sn < 20; sn++) {
      const fragment = new Fragment('0:0', sn);
      fragment.start = sn * 2;
      fragment.end = sn * 2 + 2;
      fragment.getContext = () => ({url: `https://cdn.test/${sn}.ts`});
      fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
      fragments.push(fragment);
    }
    const client = {
      options: {ramBudget: 10e6, bufferToDisk: false},
      state: {currentTime: 0, playing: false},
      peers: {visible: () => false, livePeers: () => []},
      fragmentsStore: {'0:0': fragments},
      updatePeers: vi.fn(),
      freeFragment: vi.fn(),
    };
    const scheduler = new DownloadScheduler(client);
    scheduler.predownloadFragments = vi.fn();
    const manager = new DownloadManager(client, scheduler);
    client.downloadManager = manager;
    manager.testing = false;
    manager.canSpill = () => false;
    manager.ramBytes = () => 20e6;
    manager.spillingBytes = () => 0;
    manager.ramBytesOf = () => 1e6;
    manager.isSpilling = () => false;
    const downloader = /** @type {any} */ ({destroy: vi.fn()});
    manager.downloaders.push(downloader);
    manager.onDownloaderFinished(downloader, /** @type {any} */ ({status: DownloadStatus.DOWNLOAD_COMPLETE}));
    expect(client.freeFragment).not.toHaveBeenCalled();
    // The tick lets go and holds the downloads ahead, together.
    scheduler.enforceMemoryBudget();
    expect(client.freeFragment).toHaveBeenCalled();
    expect(scheduler.memoryFull).toBe(true);
  });
});
