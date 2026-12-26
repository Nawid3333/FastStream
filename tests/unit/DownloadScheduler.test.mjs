import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// DownloadScheduler driven through its interface, beside a real DownloadManager whose store keeps everything in RAM
// (memory-only FSBlob), with downloaders that take a download and hold it: what it starts, cancels and lets go of.

// The store's disk backends use window as they load; a memory-only store uses none of them.
vi.stubGlobal('window', {addEventListener() {}, removeEventListener() {}});
const {DownloadScheduler} = await import('../../chrome/player/network/DownloadScheduler.mjs');
const {DownloadManager} = await import('../../chrome/player/network/DownloadManager.mjs');
const {DownloadEntry} = await import('../../chrome/player/network/DownloadEntry.mjs');
const {DownloadStatus} = await import('../../chrome/player/enums/DownloadStatus.mjs');
const {Fragment} = await import('../../chrome/player/players/Fragment.mjs');
const {EnvUtils} = await import('../../chrome/player/utils/EnvUtils.mjs');

const SEGMENT_S = 4;

/** @return {Object} A downloader that takes one download and keeps it until aborted. */
function heldDownloader() {
  const downloader = {
    entry: null,
    canHandle: () => !downloader.entry,
    getSpeed: () => 0,
    run: (entry) => {
      downloader.entry = entry;
      entry.status = DownloadStatus.DOWNLOAD_INITIATED;
      entry.downloader = downloader;
    },
    abort: () => {
      downloader.entry = null;
    },
  };
  return downloader;
}

/**
 * A client playing a video of 4 s fragments at a time, for the scheduler; its player asks the download manager for
 * each fragment the way the players do (priority 0, a download ahead).
 * @param {{time?: number, ahead?: number, options?: Object, downloaders?: number, count?: number}} [setup] - ahead: the
 *   seconds of video it has ahead (getVideoAhead).
 * @return {{client: Object, scheduler: DownloadScheduler, manager: DownloadManager, fragments: Fragment[]}}
 */
function playing({time = 0, ahead = 120, options = {}, downloaders = 6, count = 100} = {}) {
  const fragments = Array.from({length: count}, (_, sn) => {
    const fragment = new Fragment('v', sn);
    fragment.start = sn * SEGMENT_S;
    fragment.end = (sn + 1) * SEGMENT_S;
    fragment.getContext = () => ({url: `https://cdn.test/v/${sn}.ts`, responseType: 'arraybuffer'});
    return fragment;
  });
  const client = {
    destroyed: false,
    source: {},
    duration: count * SEGMENT_S,
    options: {
      downloadAll: false,
      maxSpeed: -1,
      ramBudget: -1,
      bufferToDisk: false,
      maxVideoSize: -1,
      bufferAhead: 300,
      ...options,
    },
    state: {currentTime: time, playing: true, bufferAhead: options.bufferAhead ?? 300, bufferBehind: 20},
    storageAvailable: 1e12,
    peers: {visible: () => true, livePeers: () => []},
    interfaceController: {saveManager: {makingDownload: false}, setStatusMessage: vi.fn()},
    showInfo: vi.fn(),
    fragmentsStore: {v: fragments},
    get fragments() {
      return fragments;
    },
    audioFragments: undefined,
    get currentFragment() {
      return fragments[Math.floor(client.state.currentTime / SEGMENT_S)] || null;
    },
    currentAudioFragment: null,
    currentVideo: null,
    getFragments: (level) => client.fragmentsStore[level],
    freeFragment: vi.fn((fragment) => {
      client.downloadManager.removeFile(fragment.getContext());
      fragment.status = DownloadStatus.WAITING;
    }),
    getVideoAhead: () => ahead,
    needsUserInteraction: () => false,
    isLive: () => false,
    getVideoLevels: () => new Map([['v', {bitrate: 1e6}]]),
    getCurrentVideoLevelID: () => 'v',
    getAudioLevels: () => new Map(),
    getCurrentAudioLevelID: () => null,
    player: {
      downloadFragment: vi.fn((fragment) => {
        fragment.status = DownloadStatus.DOWNLOAD_INITIATED;
        client.downloadManager.getFile(fragment.getContext(), {onSuccess() {}, onFail() {}, onAbort() {
          fragment.status = DownloadStatus.WAITING;
        }}, 0);
        return Promise.resolve();
      }),
    },
  };
  const scheduler = new DownloadScheduler(/** @type {any} */ (client));
  const manager = new DownloadManager(/** @type {any} */ (client), scheduler);
  manager.downloaders = Array.from({length: downloaders}, heldDownloader);
  client.downloadManager = manager;
  return {client, scheduler, manager, fragments};
}

/**
 * @param {Fragment[]} fragments
 * @param {string} status
 * @return {number[]} The sns of those with that status.
 */
const withStatus = (fragments, status) => fragments.filter((fragment) => fragment.status === status).map((fragment) => fragment.sn);

/**
 * Lets the promise chains started run.
 * @return {Promise<void>}
 */
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.stubGlobal('navigator', {onLine: true});
  vi.spyOn(EnvUtils, 'isIncognito').mockReturnValue(false);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.stubGlobal('window', {addEventListener() {}, removeEventListener() {}});
});

describe('DownloadScheduler, the downloads ahead', () => {
  it('starts the next fragments on every free downloader, and none past "Buffer ahead"', () => {
    const {scheduler, manager, fragments} = playing();
    expect(scheduler.predownloadFragments()).toBe(true);
    expect(withStatus(fragments, DownloadStatus.DOWNLOAD_INITIATED)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(manager.runningCount()).toBe(6);

    // 8 s ahead: the fragment starting at 12 s waits.
    const near = playing({options: {bufferAhead: 8}});
    near.scheduler.predownloadFragments();
    expect(withStatus(near.fragments, DownloadStatus.DOWNLOAD_INITIATED)).toEqual([0, 1, 2]);
  });

  it('starts none behind "Buffer behind", and from the fragment playing on', () => {
    const {scheduler, fragments} = playing({time: 200});
    scheduler.predownloadFragments();
    expect(withStatus(fragments, DownloadStatus.DOWNLOAD_INITIATED)).toEqual([50, 51, 52, 53, 54, 55]);
    // All from 176 s on downloaded: the next waiting (172-176 s) is behind "Buffer behind" (20 s), and waits; one ending
    // inside it would not.
    const behind = playing({time: 200});
    for (const fragment of behind.fragments.slice(44)) fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
    expect(behind.scheduler.predownloadFragments()).toBe(false);
    expect(behind.client.player.downloadFragment).not.toHaveBeenCalled();
    const edge = playing({time: 200});
    for (const fragment of edge.fragments.slice(45)) fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
    edge.scheduler.predownloadFragments();
    expect(edge.client.player.downloadFragment.mock.calls.map(([fragment]) => fragment.sn)).toEqual([44]);
  });

  it('downloads the whole video, past the window, when it fits and predownload is on', () => {
    const {scheduler, fragments} = playing({options: {downloadAll: true, bufferAhead: 8}});
    scheduler.updateHasDownloadSpace();
    expect(scheduler.hasDownloadSpace).toBe(true);
    expect(scheduler.shouldDownloadAll()).toBe(true);
    scheduler.predownloadFragments();
    expect(withStatus(fragments, DownloadStatus.DOWNLOAD_INITIATED)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('short of video, runs two on a shared line, cancels the far ones, and wants the network', () => {
    const {scheduler, manager, fragments, client} = playing({ahead: 0});
    // The speed test found a line the downloads share.
    manager.testing = false;
    manager.perConnection = false;
    // A download far ahead, started while it had video enough.
    fragments[50].status = DownloadStatus.DOWNLOAD_INITIATED;
    const far = manager.getFile(fragments[50].getContext(), {onSuccess() {}, onAbort() {}}, 0);
    expect(far.entry.status).toBe(DownloadStatus.DOWNLOAD_INITIATED);

    scheduler.predownloadFragments();
    expect(scheduler.concentrating).toBe(true);
    expect(far.entry.status).toBe(DownloadStatus.DOWNLOAD_FAILED);
    // One beside the far one's place: two at once (PlayheadFirst's URGENT_PARALLEL).
    expect(client.player.downloadFragment.mock.calls.map(([fragment]) => fragment.sn)).toEqual([0, 1]);
    expect(scheduler.wantsNetwork()).toBe(true);
  });

  it('starts nothing while it yields, waits its turn, or its RAM share is used up', () => {
    for (const hold of [
      (manager) => manager.setYield(true),
      (manager) => manager.setWaiting(true),
      (manager, scheduler) => {
        scheduler.memoryFull = true;
      },
    ]) {
      const {scheduler, manager, client} = playing();
      hold(manager, scheduler);
      expect(scheduler.predownloadFragments()).toBe(false);
      expect(client.player.downloadFragment).not.toHaveBeenCalled();
    }
  });

  it('is woken by the download manager when its downloads can start again', () => {
    const {scheduler, manager, fragments} = playing();
    manager.setWaiting(true);
    scheduler.predownloadFragments();
    expect(withStatus(fragments, DownloadStatus.DOWNLOAD_INITIATED)).toEqual([]);
    manager.setWaiting(false);
    expect(withStatus(fragments, DownloadStatus.DOWNLOAD_INITIATED)).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe('DownloadScheduler, playback letting go of a download', () => {
  /**
   * A download far ahead that playback asked for too and then gave up (a seek away from it).
   * @param {boolean} short - Whether the player is short of video.
   * @return {string} What became of the far download.
   */
  const farAfterLetGo = (short) => {
    const {scheduler, manager, fragments} = playing({time: 0});
    scheduler.concentrating = short;
    fragments[50].status = DownloadStatus.DOWNLOAD_INITIATED;
    const details = fragments[50].getContext();
    const ahead = manager.getFile(details, {onSuccess() {}, onAbort() {}}, 0);
    const playback = manager.getFile(details, {onSuccess() {}, onAbort() {}}, 1000);
    playback.abort();
    return ahead.entry.status;
  };

  it('cancels the far ones with it while short of video, and keeps them otherwise', () => {
    expect(farAfterLetGo(true)).toBe(DownloadStatus.DOWNLOAD_FAILED);
    expect(farAfterLetGo(false)).toBe(DownloadStatus.DOWNLOAD_INITIATED);
  });
});

describe('DownloadScheduler, a seek', () => {
  it('decides from the new place before the player moves, and cancels the far ones after', () => {
    const {scheduler, manager, fragments, client} = playing({time: 0, ahead: 0});
    fragments[50].status = DownloadStatus.DOWNLOAD_INITIATED;
    const far = manager.getFile(fragments[50].getContext(), {onSuccess() {}, onAbort() {}}, 0);
    client.state.currentTime = 100;
    scheduler.beforeSeek();
    expect(scheduler.concentrating).toBe(true);
    expect(far.entry.status).toBe(DownloadStatus.DOWNLOAD_INITIATED);
    scheduler.afterSeek();
    expect(far.entry.status).toBe(DownloadStatus.DOWNLOAD_FAILED);

    // Video enough at the new place: the downloads go on.
    const plenty = playing({time: 0, ahead: 60});
    plenty.fragments[50].status = DownloadStatus.DOWNLOAD_INITIATED;
    const kept = plenty.manager.getFile(plenty.fragments[50].getContext(), {onSuccess() {}, onAbort() {}}, 0);
    plenty.client.state.currentTime = 100;
    plenty.scheduler.beforeSeek();
    plenty.scheduler.afterSeek();
    expect(kept.entry.status).toBe(DownloadStatus.DOWNLOAD_INITIATED);
  });

  it('leaves a new place in an MP4 to playback, which knows where in it to begin, and downloads it itself if nothing asks', () => {
    vi.useFakeTimers();
    try {
      const seeking = ({ranges = true} = {}) => {
        const player = playing({time: 0, ahead: 0});
        if (ranges) for (const fragment of player.fragments) fragment.rangeStart = fragment.sn * 1e6;
        player.manager.testing = false;
        player.manager.perConnection = true;
        player.client.currentVideo = {played: {length: 1}, seeking: true, paused: false, readyState: 1};
        player.client.state.currentTime = 100;
        player.scheduler.beforeSeek();
        player.scheduler.afterSeek();
        return player;
      };
      const asked = seeking();
      expect(asked.scheduler.predownloadFragments()).toBe(false);
      expect(asked.client.player.downloadFragment).not.toHaveBeenCalled();
      asked.fragments[25].status = DownloadStatus.DOWNLOAD_INITIATED;
      asked.manager.getFile(asked.fragments[25].getContext(), {onSuccess() {}, onAbort() {}}, 1000);
      asked.scheduler.predownloadFragments();
      expect(asked.client.player.downloadFragment.mock.calls.map(([fragment]) => fragment.sn)).toEqual([26, 27, 28, 29, 30]);

      const silent = seeking();
      silent.scheduler.predownloadFragments();
      vi.advanceTimersByTime(60);
      expect(silent.client.player.downloadFragment.mock.calls[0][0].sn).toBe(25);

      // A segment comes whole whoever asks for it.
      const segments = seeking({ranges: false});
      segments.scheduler.predownloadFragments();
      expect(segments.client.player.downloadFragment.mock.calls[0][0].sn).toBe(25);

      // The next video hears nothing of it.
      const replaced = seeking();
      replaced.scheduler.predownloadFragments();
      replaced.scheduler.reset();
      vi.advanceTimersByTime(60);
      expect(replaced.client.player.downloadFragment).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DownloadScheduler, ranges of one file kept apart (RangeOrder)', () => {
  /** A file of 100 ranges of 2 MB, 4 s each, that the page's worker loads in pieces. */
  const apart = (setup) => {
    const player = playing({downloaders: 5, ...setup});
    for (const fragment of player.fragments) {
      fragment.rangeStart = fragment.sn * 2e6;
      fragment.rangeEnd = (fragment.sn + 1) * 2e6;
    }
    player.manager.testing = false;
    player.manager.perConnection = true;
    player.manager.rangeOrder.state = 'apart';
    return player;
  };
  const started = ({client}) => client.player.downloadFragment.mock.calls.map(([fragment]) => fragment.sn);

  it('starts two at the playhead and the others 6 MB behind one another', () => {
    const player = apart();
    player.scheduler.predownloadFragments();
    expect(started(player)).toEqual([0, 1, 5, 9, 13]);
  });

  it('fills the gaps when nothing farther is wanted yet', () => {
    // To 24 s ahead: up to the range that starts there.
    const player = apart({options: {bufferAhead: 24}});
    player.scheduler.predownloadFragments();
    expect(started(player)).toEqual([0, 1, 5, 2, 3]);
  });

  it('leaves segments that are files of their own in their order', () => {
    const player = apart();
    for (const fragment of player.fragments) delete fragment.rangeStart;
    player.scheduler.predownloadFragments();
    expect(started(player)).toEqual([0, 1, 2, 3, 4]);
  });

  it('places the ranges without times once for a pick, not for each it passes over', () => {
    const player = apart();
    const {fragments, scheduler, client} = player;
    for (const fragment of fragments.slice(2)) fragment.start = fragment.end = -1;
    fragments[0].status = fragments[1].status = DownloadStatus.DOWNLOAD_INITIATED;
    const listed = vi.spyOn(client, 'getFragments');
    expect(scheduler.getNextForward(fragments, 0).sn).toBe(5);
    expect(listed).toHaveBeenCalledTimes(1);
  });
});

describe('DownloadScheduler, the RAM budget', () => {
  const BYTES = 100e3;

  /**
   * A player at 100 s whose 50 fragments before 200 s are downloaded and held in RAM.
   * @param {number} ramBudget
   * @return {Promise<ReturnType<typeof playing>>}
   */
  async function holding(ramBudget) {
    const setup = playing({time: 100, options: {ramBudget, bufferAhead: 1000}});
    for (const fragment of setup.fragments.slice(0, 50)) {
      const entry = new DownloadEntry(fragment.getContext());
      entry.status = DownloadStatus.DOWNLOAD_COMPLETE;
      entry.data = new Blob([new Uint8Array(BYTES)]);
      setup.manager.setEntry(entry);
      fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
    }
    await settle();
    return setup;
  }

  it('over its share, lets go of the farthest down to LOW, never the next seconds, and downloads nothing ahead meanwhile', async () => {
    const {scheduler, manager, fragments, client} = await holding(40 * BYTES);
    expect(manager.ramBytes()).toBe(50 * BYTES);
    scheduler.enforceMemoryBudget();
    expect(scheduler.memoryFull).toBe(true);
    // Down to 75 % of 40: 30 kept, furthest behind (from 0 s) first.
    expect(manager.ramBytes()).toBe(30 * BYTES);
    expect(withStatus(fragments, DownloadStatus.WAITING).slice(0, 20)).toEqual(Array.from({length: 20}, (_, i) => i));
    expect(client.freeFragment).toHaveBeenCalledTimes(20);
    // The 30 s ahead of the playhead a private window keeps (KEEP_IN_RAM_ONLY_WINDOW) stay.
    expect(withStatus(fragments, DownloadStatus.DOWNLOAD_COMPLETE)).toEqual(expect.arrayContaining([25, 26, 27, 28, 29, 30, 31, 32]));
    expect(scheduler.predownloadFragments()).toBe(false);
    expect(scheduler.wantsNetwork()).toBe(false);

    // At LOW, "full" ends.
    scheduler.enforceMemoryBudget();
    expect(scheduler.memoryFull).toBe(false);
  });

  it('within its share, keeps everything, and a reset starts the next video with room again', async () => {
    const {scheduler, client} = await holding(100 * BYTES);
    scheduler.enforceMemoryBudget();
    expect(scheduler.memoryFull).toBe(false);
    expect(client.freeFragment).not.toHaveBeenCalled();
    scheduler.memoryFull = true;
    scheduler.hasDownloadSpace = false;
    scheduler.reset();
    expect([scheduler.memoryFull, scheduler.hasDownloadSpace]).toEqual([false, true]);
  });
});

describe('DownloadScheduler, letting go of what the window passed', () => {
  it('frees what lies behind "Buffer behind" and past "Buffer ahead", not with the whole video kept', () => {
    const setup = playing({time: 100, options: {bufferAhead: 40}});
    for (const fragment of setup.fragments) fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
    setup.scheduler.freeOutsideWindow();
    // Kept: 80-140 s (fragments 19 to 35; 19 ends at 80, the edge).
    expect(withStatus(setup.fragments, DownloadStatus.DOWNLOAD_COMPLETE)).toEqual(Array.from({length: 17}, (_, i) => 19 + i));

    const whole = playing({time: 100, options: {bufferAhead: 40}});
    for (const fragment of whole.fragments) fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
    whole.scheduler.hasDownloadSpace = true;
    whole.client.options.downloadAll = true;
    whole.scheduler.freeOutsideWindow();
    expect(whole.client.freeFragment).not.toHaveBeenCalled();
  });
});
