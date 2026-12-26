import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// FastStreamClient's own logic on a client whose parts are stand-ins, made without its constructor.

vi.mock('../../chrome/player/ui/InterfaceController.mjs', () => ({InterfaceController: class {}}));
vi.mock('../../chrome/player/ui/KeybindManager.mjs', () => ({KeybindManager: class {}}));
vi.mock('../../chrome/player/ui/FrameStepper.mjs', () => ({FrameStepper: class {}}));
vi.mock('../../chrome/player/network/DownloadManager.mjs', () => ({DownloadManager: class {}}));
vi.mock('../../chrome/player/modules/analyzer/VideoAnalyzer.mjs', () => ({VideoAnalyzer: class {}}));
vi.mock('../../chrome/player/ui/SourcesBrowser.mjs', () => ({SourcesBrowser: class {}}));
vi.mock('../../chrome/player/players/PlayerLoader.mjs', () => ({PlayerLoader: class {}}));
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {playerContainer: {style: {}}}}));
vi.mock('../../chrome/player/ui/audio/AudioOutput.mjs', () => ({AudioOutput: class {}}));
vi.mock('../../chrome/player/utils/EnvUtils.mjs', () => ({
  EnvUtils: {
    isWebAudioSupported: () => false,
    isExtension: () => true,
    isIncognito: () => false,
    isAndroid: () => false,
    getAvailableStorage: async () => 1e12,
  },
}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({Localize: {getMessage: (key) => key, getLanguageMatchLevel: () => 0}}));
vi.mock('../../chrome/player/modules/SecureMemory.mjs', () => ({SecureMemory: class {}}));
vi.mock('../../chrome/player/utils/VideoTransformUtils.mjs', () => ({VideoTransformUtils: {
  getTransformString: () => '',
  getAspectRatioStyles: () => ({objectFit: '', aspectRatio: ''}),
}}));
vi.mock('../../chrome/player/utils/Utils.mjs', () => ({Utils: {mergeOptions: (a) => a}}));
vi.mock('../../chrome/player/modules/analyzer/AudioAnalyzer.mjs', () => ({AudioAnalyzer: class {
  setMainPaused() {}
}}));
vi.mock('../../chrome/player/modules/analyzer/PreviewFrameExtractor.mjs', () => ({PreviewFrameExtractor: class {}}));
vi.mock('../../chrome/player/ui/StatusManager.mjs', () => ({StatusTypes: {
  INFO: 'info',
  REQINTERACTION: 'reqinteraction',
  QUALITY: 'quality',
  RESUMED: 'resumed',
}}));
vi.mock('../../chrome/player/utils/InterfaceUtils.mjs', () => ({InterfaceUtils: {}}));
vi.mock('../../chrome/player/ui/audio/VirtualAudioNode.mjs', () => ({VirtualAudioNode: class {}}));
vi.mock('../../chrome/player/players/SyncedAudioPlayer.mjs', () => ({
  SyncedAudioPlayer: class {
    on() {}
    setPlaybackRate() {}
    async setup() {}
    setVideoDelay() {}
    setSound() {}
    stalled() {}
    async unstalled() {}
    setVolume() {
      return false;
    }
    setCurrentTime() {}
    setLevel() {}
    async play() {}
    async pause() {}
    destroy() {}
  },
}));
vi.mock('../../chrome/player/utils/AlertPolyfill.mjs', () => ({AlertPolyfill: {errorSendToDeveloper: () => {}}}));

const {FastStreamClient} = await import('../../chrome/player/FastStreamClient.mjs');
const {AddedSounds} = await import('../../chrome/player/ui/audio/AddedSounds.mjs');
const {EventEmitter} = await import('../../chrome/player/modules/eventemitter.mjs');
const {DefaultPlayerEvents} = await import('../../chrome/player/enums/DefaultPlayerEvents.mjs');
const {PreviewSeeks, SeekLostMs} = await import('../../chrome/player/ui/PreviewSeeks.mjs');
const {DownloadStatus} = await import('../../chrome/player/enums/DownloadStatus.mjs');
const {DownloadScheduler} = await import('../../chrome/player/network/DownloadScheduler.mjs');
const {ReferenceTypes} = await import('../../chrome/player/enums/ReferenceTypes.mjs');
const {DEFAULT_BUDGET_BYTES, DISK_ONLY_ROOM_BYTES, LOW} = await import('../../chrome/player/network/MemoryBudget.mjs');
const {MessageTypes} = await import('../../chrome/player/enums/MessageTypes.mjs');
const {Fragment} = await import('../../chrome/player/players/Fragment.mjs');
const {LevelManager} = await import('../../chrome/player/players/LevelManager.mjs');
const {DroppedFrameWatch} = await import('../../chrome/player/players/DroppedFrameWatch.mjs');
const {ProblemLog} = await import('../../chrome/player/utils/ProblemReport.mjs');
const {Localize} = await import('../../chrome/player/modules/Localize.mjs');
const {StringUtils} = await import('../../chrome/player/utils/StringUtils.mjs');
const {URLUtils} = await import('../../chrome/player/utils/URLUtils.mjs');

/** A player as the player loader makes one, with what the client reads and sets on it. */
class FakePlayer extends EventEmitter {
  constructor(source) {
    super();
    this.source = source;
    this.video = {readyState: 1, style: {setProperty() {}}, classList: {toggle() {}}, videoWidth: 640, videoHeight: 360};
    this.duration = 60;
    this.seeks = [];
    this._currentTime = 0;
    this.paused = true;
    this.videoLevel = null;
    this.audioLevel = null;
  }
  async setup() {}
  async setSource() {}
  getSource() {
    return this.source;
  }
  getVideo() {
    return this.video;
  }
  get currentTime() {
    return this._currentTime;
  }
  set currentTime(value) {
    this._currentTime = value;
    this.seeks.push(value);
  }
  async play() {
    this.paused = false;
  }
  async pause() {
    this.paused = true;
  }
  destroy() {
    this.emit(DefaultPlayerEvents.DESTROYED);
  }
  getVideoLevels() {
    return new Map();
  }
  getAudioLevels() {
    return new Map();
  }
  getCurrentVideoLevelID() {
    return this.videoLevel;
  }
  getCurrentAudioLevelID() {
    return this.audioLevel;
  }
  setCurrentVideoLevelID() {}
  setCurrentAudioLevelID() {}
}

/**
 * A video source.
 * @param {string} url
 * @param {Object} [extra] - More fields, such as defaultLevelInfo.
 * @return {Object}
 */
function makeSource(url, extra = {}) {
  return {
    url,
    identifier: url,
    mode: 'hls',
    headers: {},
    ...extra,
    destroy() {},
    // as VideoSource.copy(): a copy whose URL was changed is copied with that URL
    copy() {
      return {...this};
    },
  };
}

/**
 * Remembered times: getFile answers with `record`, after `wait` if one is given.
 * @param {?Object} record
 * @param {Promise} [wait]
 * @return {Object}
 */
function makeProgressMemory(record, wait = null) {
  return {
    getHashes: vi.fn(async () => {
      if (wait) await wait;
      return ['h1', 'h2'];
    }),
    getFile: vi.fn(async () => record),
    setFile: vi.fn(async () => {}),
  };
}

/**
 * A client without its constructor, its parts stood in for.
 * @param {Object} [options] - Options over the defaults below.
 * @return {FastStreamClient}
 */
function makeClient(options = {}) {
  const client = Object.create(FastStreamClient.prototype);
  Object.assign(client, new EventEmitter());
  Object.assign(client, {
    options: {
      autoPlay: false,
      autoplayNext: false,
      storeProgress: false,
      disableLoadProgress: false,
      previewEnabled: false,
      videoDelay: 0,
      freeUnusedChannels: true,
      downloadAll: false,
      bufferAhead: 300,
      bufferBehind: 20,
      maxVideoSize: -1,
      ...options,
    },
    state: {
      playing: false,
      buffering: false,
      currentTime: 0,
      volume: 1,
      playbackRate: 1,
      autoPlayTriggered: false,
      hasNextVideo: false,
      hasPrevVideo: false,
      bufferAhead: 300,
      bufferBehind: 20,
      fullscreen: false,
      windowedFullscreen: false,
      miniplayer: false,
    },
    fragmentsStore: {},
    pastSeeks: [],
    pastUnseeks: [],
    saveSeek: true,
    playPauseTurn: 0,
    sourceRequests: 0,
    fallbacks: {request: 0, sources: []},
    player: null,
    source: null,
    context: null,
    previewContext: null,
    previewPlayer: null,
    previewSeeks: new PreviewSeeks(),
    syncedAudioPlayer: null,
    audioContext: null,
    audioSource: null,
    progressMemory: null,
    problemLog: new ProblemLog(),
    droppedFrameWatch: new DroppedFrameWatch(),
    droppedSampledAt: 0,
    interfaceController: {
      saveManager: null,
      reset: vi.fn(),
      setStatusMessage: vi.fn(),
      showBufferKept: vi.fn(),
      hideBufferKept: vi.fn(),
      addVideo: vi.fn(),
      updateToolVisibility: vi.fn(),
      failedToLoad: vi.fn(),
      setBuffering: vi.fn(),
      play: vi.fn(),
      pause: vi.fn(),
      updateQualityLevels: vi.fn(),
      updateLanguageTracks: vi.fn(),
      updateFragmentsLoaded: vi.fn(),
      timeUpdated: vi.fn(),
      updateMarkers: vi.fn(),
      durationChanged: vi.fn(),
      isInPip: () => false,
      isUserSeeking: () => false,
    },
    downloadManager: {reset: vi.fn(async () => {}), removeFile: vi.fn(), removeAllDownloaders: vi.fn(), setBufferToDisk: vi.fn()},
    audioAnalyzer: {reset: vi.fn(), setLevel: vi.fn(), updateBackgroundAnalyzer: vi.fn(), setMainPaused: vi.fn()},
    frameExtractor: {reset: vi.fn(), setLevel: vi.fn(), updateBackground: vi.fn()},
    videoAnalyzer: {setLevel: vi.fn(), setSource: vi.fn(async () => {}), pushFrame: () => false},
    audioOutput: {updateChannelCount: vi.fn()},
    frameStepper: {watch: vi.fn()},
    sourcesBrowser: {updateSources: vi.fn()},
    playerLoader: {load: vi.fn(async () => ({})), createPlayer: vi.fn(async (mode, c, config) => new FakePlayer(null))},
  });
  client.levelManager = new LevelManager(client);
  client.addedSounds = new AddedSounds(client);
  client.scheduler = new DownloadScheduler(client);
  return client;
}

/**
 * Lets the promise chains the client started run.
 * @return {Promise<void>}
 */
async function settle() {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
}

/**
 * Sets a source the way FastStreamClient.setSource does, with a FakePlayer for it.
 * @param {FastStreamClient} client
 * @param {Object} source
 * @param {Function} [prepare] - Called with the player before the source is set on it.
 * @return {Promise<FakePlayer>}
 */
async function setSource(client, source, prepare = () => {}) {
  let made = null;
  client.playerLoader.createPlayer = vi.fn(async () => {
    made = new FakePlayer(source);
    prepare(made);
    return made;
  });
  client.sourceRequests++;
  await client.setSourceInternal(source, {request: client.sourceRequests, sources: []});
  await settle();
  return made;
}

/**
 * Sets a source with a start of its own (setSource's third argument), a FakePlayer for it.
 * @param {FastStreamClient} client
 * @param {Object} source
 * @param {Object} start
 * @return {Promise<FakePlayer>}
 */
async function setSourceStarting(client, source, start) {
  let made = null;
  client.playerLoader.createPlayer = vi.fn(async () => (made = new FakePlayer(source)));
  client.sourceRequests++;
  await client.setSourceInternal(source, {request: client.sourceRequests, sources: []}, start);
  await settle();
  return made;
}

beforeEach(() => {
  vi.stubGlobal('localStorage', {getItem: () => null, setItem: () => {}});
  vi.stubGlobal('window', {location: {href: 'moz-extension://faststream/player/index.html'}, top: {}, self: {}});
  vi.stubGlobal('chrome', {runtime: {sendMessage: vi.fn()}});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('FastStreamClient, a source that never shows a picture', () => {
  it('stops its once-a-second wait for a picture when the next source comes', async () => {
    // each source that failed first must not leave its wait's interval running
    vi.useFakeTimers();
    const client = makeClient();
    const player = new FakePlayer(makeSource('http://127.0.0.1/dead.m3u8'));
    player.duration = 0;
    player.video.readyState = 0;
    client.player = player;
    client.context = player.createContext();
    client.setupInitHook();
    expect(vi.getTimerCount()).toBe(1);

    await client.resetPlayer();

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('FastStreamClient, the player module', () => {
  it('starts loading while the last player is torn down, before the player is built', async () => {
    const client = makeClient();
    let resetDone = () => {};
    client.downloadManager.reset = vi.fn(() => new Promise((resolve) => (resetDone = resolve)));
    const setting = setSource(client, makeSource('http://127.0.0.1/a.m3u8'));
    await settle();
    expect(client.playerLoader.load).toHaveBeenCalledWith('hls');
    expect(client.playerLoader.createPlayer).not.toHaveBeenCalled();
    resetDone();
    expect(await setting).toBeTruthy();
  });

  it('lets an early module load that fails go unreported: the player build asks again', async () => {
    const client = makeClient();
    client.playerLoader.load = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(await setSource(client, makeSource('http://127.0.0.1/a.m3u8'))).toBeTruthy();
  });
});

describe('FastStreamClient, autoplay', () => {
  it('leaves autoplay to be tried again when the browser blocks it at canplay', async () => {
    // the retry after the remembered time is applied runs, and a blocked play() is handled
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = makeClient({autoPlay: true});
    const player = new FakePlayer(makeSource('http://127.0.0.1/a.m3u8'));
    client.player = player;
    client.bindPlayer(player);
    client.play = vi.fn(() => Promise.reject(new Error('NotAllowedError: autoplay blocked')));

    player.emit(DefaultPlayerEvents.CANPLAY);
    await settle();

    expect(client.play).toHaveBeenCalledTimes(1);
    expect(client.state.autoPlayTriggered).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it('marks autoplay as done once it has started', async () => {
    const client = makeClient({autoPlay: true});
    const player = new FakePlayer(makeSource('http://127.0.0.1/a.m3u8'));
    client.player = player;
    client.bindPlayer(player);
    client.play = vi.fn(async () => {});

    player.emit(DefaultPlayerEvents.CANPLAY);
    await settle();

    expect(client.state.autoPlayTriggered).toBe(true);
  });
});

describe('FastStreamClient, a video built again after autoplay', () => {
  // Another quality of the page's, or a recovery, builds the same video again with play: whether it played.
  // Autoplay (an automatic continuation's) started it, the user paused: the new build stays paused.

  /**
   * The same video at 30 s built again, with start, after autoplay started the first build or was blocked.
   * @param {Object} start - setSource's third argument.
   * @param {boolean} blocked - Whether the browser blocked the first autoplay.
   * @param {(first: FakePlayer) => void} [between] - What happens to the first build before the new one.
   * @return {Promise<number>} How often the new build was played.
   */
  async function rebuild(start, blocked, between = () => {}) {
    const client = makeClient({autoPlay: true});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    client.play = vi.fn(async () => {
      if (blocked) throw new Error('NotAllowedError: autoplay blocked');
    });
    const first = await setSource(client, makeSource('http://127.0.0.1/film.mp4'), (made) => {
      made.duration = 7200;
    });
    expect(client.state.autoPlayTriggered).toBe(!blocked);
    between(first);
    client.play = vi.fn(async () => {});
    const player = await setSourceStarting(client, makeSource('http://127.0.0.1/film-720.mp4?faststream-timestamp=30'),
        {...start, keepChoice: true});
    player.emit(DefaultPlayerEvents.CANPLAY);
    await settle();
    expect(player.seeks).toContain(30);
    return client.play.mock.calls.length;
  }

  it('stays paused when the user paused it', async () => {
    expect(await rebuild({play: false}, false)).toBe(0);
  });

  it('plays when it was playing', async () => {
    expect(await rebuild({play: true}, false)).toBe(1);
  });

  it('still autoplays when the browser had blocked autoplay', async () => {
    expect(await rebuild({play: false}, true)).toBeGreaterThan(0);
  });

  it('stays paused when the user started it after a blocked autoplay, then paused', async () => {
    // Firefox blocked autoplay; the user pressed play (the video's play event) and paused.
    expect(await rebuild({play: false}, true, (first) => first.emit(DefaultPlayerEvents.PLAY))).toBe(0);
  });

  it('does not count a late autoplay of the video before as the next one\'s', async () => {
    const client = makeClient({autoPlay: true});
    /** @type {Array<() => void>} */
    const started = [];
    client.play = vi.fn(() => new Promise((resolve) => started.push(resolve)));
    await setSource(client, makeSource('http://127.0.0.1/a.mp4'));
    await setSource(client, makeSource('http://127.0.0.1/b.mp4'));
    // The first video's play() settles after the next one was set.
    started[0]();
    await settle();
    expect(client.state.autoPlayTriggered).toBe(false);
  });
});

describe('FastStreamClient, a change of quality', () => {
  /**
   * A downloaded fragment of a level.
   * @param {string} level
   * @param {number} sn
   * @return {Fragment}
   */
  function downloaded(level, sn) {
    const fragment = new Fragment(level, sn);
    fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
    fragment.getContext = () => ({url: `http://127.0.0.1/${level}/${sn}.ts`});
    return fragment;
  }

  it('frees the level it leaves, but not the fragments a save is writing', () => {
    // A save holds its fragments (SAVER) until written: freed, they would be downloaded again.
    const client = makeClient();
    const player = new FakePlayer(makeSource('http://127.0.0.1/a.m3u8'));
    client.player = player;
    const saving = downloaded('0:0', 0);
    saving.addReference(ReferenceTypes.SAVER);
    const played = downloaded('0:0', 1);
    client.fragmentsStore['0:0'] = [saving, played];
    client.levelManager.setCurrentVideoLevelID('0:0');

    player.videoLevel = '0:1';
    client.checkLevelChange();

    expect(played.status).toBe(DownloadStatus.WAITING);
    expect(saving.status).toBe(DownloadStatus.DOWNLOAD_COMPLETE);
    expect(client.downloadManager.removeFile).toHaveBeenCalledTimes(1);
    expect(client.levelManager.getCurrentVideoLevelID()).toBe('0:1');
  });
});

describe('FastStreamClient, a source opened from an archive', () => {
  it('asks for the archive\'s audio track as well as its video level', async () => {
    // SaveManager names it audioLevel, and this read `audio`: never restored.
    const client = makeClient();
    const source = makeSource('http://127.0.0.1/a.m3u8', {defaultLevelInfo: {level: '0:2', audioLevel: '1:1'}});
    let seeded = null;
    await setSource(client, source, () => {
      seeded = {video: client.levelManager.getCurrentVideoLevelID(), audio: client.levelManager.getCurrentAudioLevelID()};
    });
    expect(seeded).toEqual({video: '0:2', audio: '1:1'});
  });
});

describe('FastStreamClient, remembered times', () => {
  it('does not seek a live stream to the time it was left at', async () => {
    // A live stream's duration is Infinity: its remembered time is not sought.
    const client = makeClient({storeProgress: true});
    client.progressMemory = makeProgressMemory({lastTime: 3600});
    const player = await setSource(client, makeSource('http://127.0.0.1/live.mpd'), (made) => {
      made.duration = Infinity;
    });
    expect(player.seeks).not.toContain(3600);
  });

  it('does not seek a live HLS stream either, whose duration is the end of its window', async () => {
    // hls.js, as HLSPlayer sets it up, gives a live stream a finite duration that grows:
    // only the player can say it is live.
    const client = makeClient({storeProgress: true});
    client.progressMemory = makeProgressMemory({lastTime: 60});
    const player = await setSource(client, makeSource('http://127.0.0.1/live.m3u8'), (made) => {
      made.duration = 120;
      made.isLive = true;
    });
    expect(player.seeks).not.toContain(60);
  });

  it('does not remember a time for a live HLS stream', () => {
    const client = makeClient({storeProgress: true});
    client.progressMemory = makeProgressMemory(null);
    client.progressHashesCache = ['h1', 'h2'];
    client.progressData = {lastTime: 0};
    client.lastProgressSave = 0;
    client.player = new FakePlayer(makeSource('http://127.0.0.1/live.m3u8'));
    client.player.duration = 120;
    client.player.isLive = true;

    client.updateTime(100);

    expect(client.progressMemory.setFile).not.toHaveBeenCalled();
  });

  it('still seeks a video to the time it was left at', async () => {
    const client = makeClient({storeProgress: true});
    client.progressMemory = makeProgressMemory({lastTime: 30});
    const player = await setSource(client, makeSource('http://127.0.0.1/vod.mp4'));
    expect(player.seeks).toContain(30);
  });

  it('says where it resumed, and the key that starts from the beginning: a silent jump read as a bug', async () => {
    const client = makeClient({storeProgress: true});
    client.keybindManager = {keybindMap: new Map([['GoToStart', 'Digit0']])};
    client.progressMemory = makeProgressMemory({lastTime: 30});
    await setSource(client, makeSource('http://127.0.0.1/vod.mp4'));
    expect(client.interfaceController.setStatusMessage).toHaveBeenCalledWith('resumed', 'player_resumed_key', 'info', 5000);
  });

  it('does not seek to it over a seek the user made while the player got ready', async () => {
    // An MP4's duration, and with it the seek bar, comes before its first frame; the time was looked up by then.
    const client = makeClient({storeProgress: true});
    client.progressMemory = makeProgressMemory({lastTime: 1200});
    const player = await setSource(client, makeSource('http://127.0.0.1/vod.mp4'), (made) => {
      made.duration = 7200;
      made.video.readyState = 0;
    });
    client.currentTime = 300;
    player.video.readyState = 1;
    player.emit(DefaultPlayerEvents.LOADEDMETADATA);
    await settle();
    expect(player.seeks).toContain(300);
    expect(player.seeks).not.toContain(1200);
  });

  it('does not remember a time for a live stream', () => {
    const client = makeClient({storeProgress: true});
    client.progressMemory = makeProgressMemory(null);
    client.progressHashesCache = ['h1', 'h2'];
    client.progressData = {lastTime: 0};
    client.lastProgressSave = 0;
    client.player = new FakePlayer(makeSource('http://127.0.0.1/live.mpd'));
    client.player.duration = Infinity;

    client.updateTime(1234);

    expect(client.progressMemory.setFile).not.toHaveBeenCalled();
    expect(client.progressData.lastTime).toBe(0);
  });

  it('does not take a live stream for one too big to download, with a warning', () => {
    // bitrate x Infinity: no storage warning on a live stream, and nothing pinned.
    const client = makeClient();
    const player = new FakePlayer(makeSource('http://127.0.0.1/live.mpd'));
    player.duration = Infinity;
    player.videoLevel = 'video-1';
    player.getVideoLevels = () => new Map([['video-1', {bitrate: 5e6}]]);
    client.player = player;
    client.scheduler.hasDownloadSpace = true;
    client.storageAvailable = 1e12;

    client.scheduler.updateHasDownloadSpace();

    expect(client.scheduler.hasDownloadSpace).toBe(false);
    expect(client.interfaceController.setStatusMessage).not.toHaveBeenCalled();
  });

  // With predownload off the maximum size is not used, but a size smaller than the
  // video (10 MB) still warned "Video size exceeds limits" at the start of every video.
  it('warns about the maximum size only with predownload on, also once it is turned on', () => {
    const client = makeClient({downloadAll: false, maxVideoSize: 1e7});
    const player = new FakePlayer(makeSource('http://127.0.0.1/episode.mp4'));
    player.duration = 1400;
    player.videoLevel = 'video-1';
    player.getVideoLevels = () => new Map([['video-1', {bitrate: 5e5}]]);
    client.player = player;
    client.scheduler.hasDownloadSpace = true;
    client.storageAvailable = 1e12;

    client.scheduler.updateHasDownloadSpace();
    expect(client.interfaceController.setStatusMessage).not.toHaveBeenCalled();
    expect(client.scheduler.shouldDownloadAll()).toBeFalsy();

    // turned on mid-video: too big for the 10 MB, warned once, buffer window only
    client.options.downloadAll = true;
    client.scheduler.updateHasDownloadSpace();
    client.scheduler.updateHasDownloadSpace();
    expect(client.interfaceController.setStatusMessage).toHaveBeenCalledTimes(1);
    expect(client.scheduler.hasDownloadSpace).toBe(false);
    expect(client.scheduler.shouldDownloadAll()).toBeFalsy();
  });

  it('applies the remembered time when an options change looked it up first', async () => {
    // setOptions() looks the time up too: the source's own lookup still applies its time.
    const client = makeClient({storeProgress: true});
    let release;
    client.progressMemory = makeProgressMemory({lastTime: 1234}, new Promise((resolve) => release = resolve));
    client.player = new FakePlayer(makeSource('http://127.0.0.1/vod.mp4'));

    const fromOptions = client.loadProgressData();
    let seen = 'not yet';
    const fromSource = client.loadProgressData().then(() => {
      seen = client.progressData;
    });
    release();
    await fromOptions;
    await fromSource;

    expect(seen).toEqual({lastTime: 1234});
    expect(client.progressMemory.getHashes).toHaveBeenCalledTimes(1);
  });

  it('looks the time up again for the next source, not joining the last one\'s lookup', async () => {
    const client = makeClient({storeProgress: true});
    let release;
    client.progressMemory = makeProgressMemory({lastTime: 77}, new Promise((resolve) => release = resolve));
    client.player = new FakePlayer(makeSource('http://127.0.0.1/first.mp4'));
    const first = client.loadProgressData();

    await client.resetPlayer();
    client.player = new FakePlayer(makeSource('http://127.0.0.1/second.mp4'));
    const second = client.loadProgressData();
    release();
    await first;
    await second;

    expect(client.progressMemory.getHashes).toHaveBeenCalledTimes(2);
    expect(client.progressData).toEqual({lastTime: 77});
  });
});

describe('FastStreamClient, a time in the player page\'s address', () => {
  it('starts the first video there, and not the next video set in the same player', async () => {
    // Read again for every source: a video picked from the sources browser started at the
    // first one's time too, and skipped its own remembered time.
    window.location.href = 'moz-extension://faststream/player/index.html?faststream-timestamp=42';
    const client = makeClient();
    const first = await setSource(client, makeSource('http://127.0.0.1/first.mp4'));
    expect(first.seeks).toContain(42);

    const second = await setSource(client, makeSource('http://127.0.0.1/second.mp4'));
    expect(second.seeks).not.toContain(42);
  });

  it('starts a fallback there when the first stream showed nothing', async () => {
    window.location.href = 'moz-extension://faststream/player/index.html?faststream-timestamp=42';
    const client = makeClient();
    await setSource(client, makeSource('http://127.0.0.1/dead.m3u8'), (made) => {
      made.duration = 0;
      made.video.readyState = 0;
    });
    const fallback = await setSource(client, makeSource('http://127.0.0.1/fallback.mp4'));
    expect(fallback.seeks).toContain(42);
  });
});

describe('FastStreamClient, a source that comes with its own time', () => {
  // Autoplay and a rebuilt player's resume start at the remembered time, not from 0 with a jump
  // back.

  /**
   * Records what the client plays, and at which time of its player.
   * @param {FastStreamClient} client
   * @return {Array<number>} The times it played at.
   */
  function recordPlays(client) {
    const plays = [];
    client.play = vi.fn(async () => {
      plays.push(client.player.currentTime);
    });
    return plays;
  }

  it('autoplays only once its time is applied, without waiting for the remembered time', async () => {
    const client = makeClient({autoPlay: true, storeProgress: true});
    // A lookup that is still running: the source's own time does not wait for it.
    client.progressMemory = makeProgressMemory({lastTime: 7}, new Promise(() => {}));
    const plays = recordPlays(client);
    const player = await setSource(client, makeSource('http://127.0.0.1/film.mp4?faststream-timestamp=3725'), (made) => {
      made.duration = 7200;
      made.video.readyState = 0;
    });

    expect(plays).toEqual([]);
    expect(player.seeks).not.toContain(3725);

    // The element has its metadata, and no frame yet.
    player.video.readyState = 1;
    player.emit(DefaultPlayerEvents.LOADEDMETADATA);
    await settle();

    expect(player.seeks).toContain(3725);
    expect(plays).toEqual([3725]);
    expect(client.startPending).toBe(null);
  });

  it('does not autoplay at canplay before its time is applied', async () => {
    const client = makeClient({autoPlay: true});
    const plays = recordPlays(client);
    const player = await setSource(client, makeSource('http://127.0.0.1/film.mp4?faststream-timestamp=3725'), (made) => {
      made.video.readyState = 0;
    });

    player.emit(DefaultPlayerEvents.CANPLAY);
    await settle();

    expect(plays).toEqual([]);
  });

  it('does not autoplay at a canplay while its player is still being set up', async () => {
    // the time is armed before the player's setup: a canplay meanwhile does not play from 0
    const client = makeClient({autoPlay: true});
    const plays = recordPlays(client);
    await setSource(client, makeSource('http://127.0.0.1/film.mp4?faststream-timestamp=3725'), (made) => {
      made.video.readyState = 0;
      made.setSource = async () => {
        made.emit(DefaultPlayerEvents.CANPLAY);
      };
    });

    expect(plays).toEqual([]);
  });

  it('resumes a player built again after an error at its time, not from 0 first', async () => {
    const client = makeClient();
    client.downloadManager.keepStorageOnce = vi.fn();
    client.recoveries = {url: null, times: []};
    const first = await setSource(client, makeSource('http://127.0.0.1/film.mp4'), (made) => {
      made.duration = 7200;
    });
    client.playedSource = client.source;
    first._currentTime = 3725.4;
    first.paused = false;

    let made = null;
    client.playerLoader.createPlayer = vi.fn(async () => {
      made = new FakePlayer(makeSource('http://127.0.0.1/film.mp4'));
      made.duration = 7200;
      made.video.readyState = 0;
      return made;
    });
    const plays = recordPlays(client);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(client.recoverPlayer(first, 'Playback stuck at 3725.4')).toBe(true);
    await client.sourceChange;
    await settle();
    expect(made).not.toBe(null);
    expect(plays).toEqual([]);

    made.video.readyState = 1;
    made.emit(DefaultPlayerEvents.LOADEDMETADATA);
    await settle();

    expect(made.seeks).toContain(3725);
    expect(plays).toEqual([3725]);
  });

  it('stays paused when it was paused', async () => {
    const client = makeClient();
    client.downloadManager.keepStorageOnce = vi.fn();
    client.recoveries = {url: null, times: []};
    const first = await setSource(client, makeSource('http://127.0.0.1/film.mp4'), (made) => {
      made.duration = 7200;
    });
    client.playedSource = client.source;
    first._currentTime = 600;

    let made = null;
    client.playerLoader.createPlayer = vi.fn(async () => {
      made = new FakePlayer(makeSource('http://127.0.0.1/film.mp4'));
      made.duration = 7200;
      return made;
    });
    const plays = recordPlays(client);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(client.recoverPlayer(first, 'Playback stuck at 600')).toBe(true);
    await client.sourceChange;
    await settle();

    expect(made.seeks).toContain(600);
    expect(plays).toEqual([]);
  });
});

describe('FastStreamClient, autoplay of the next video', () => {
  /**
   * A client at the end of a video, with a next one to go to.
   * @return {{client: FastStreamClient, player: FakePlayer}}
   */
  function atTheEnd() {
    const client = makeClient({autoplayNext: true});
    const player = new FakePlayer(makeSource('http://127.0.0.1/ep1.mp4'));
    player.duration = 1200;
    player._currentTime = 1199.6;
    client.player = player;
    client.state.hasNextVideo = true;
    client.bindPlayer(player);
    return {client, player};
  }

  /**
   * @return {number} How many times the player asked to go to the next video.
   */
  function navigations() {
    return chrome.runtime.sendMessage.mock.calls.filter(([message]) => message.type === MessageTypes.REQUEST_PLAYLIST_NAVIGATION).length;
  }

  it('asks for the next video once when the end is both waited at and reached', async () => {
    // The last second's `waiting` asked, and `ended` asked again: a page whose next button
    // counts clicks skipped an episode.
    const {player} = atTheEnd();
    player.emit(DefaultPlayerEvents.WAITING);
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    expect(navigations()).toBe(1);
  });

  it('asks again when the video is played to the end again', async () => {
    const {client, player} = atTheEnd();
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    await client.play();
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    expect(navigations()).toBe(2);
  });

  it('goes on at the end once the page has said there is a next video', async () => {
    const {client, player} = atTheEnd();
    client.state.hasNextVideo = false;
    player.emit(DefaultPlayerEvents.WAITING);
    client.state.hasNextVideo = true;
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    expect(navigations()).toBe(1);
  });

  it('still goes to the next video each time it is asked by hand', async () => {
    const {client} = atTheEnd();
    answerNavigations('clicked', 'clicked');
    client.nextVideo();
    await settle();
    client.nextVideo();
    expect(navigations()).toBe(2);
  });

  it('shows the wait in the last second when there is no next video to go to', () => {
    // Autoplay on and no next video: the buffering indicator shows in the last second.
    const {client, player} = atTheEnd();
    client.state.hasNextVideo = false;
    player.emit(DefaultPlayerEvents.WAITING);
    expect(client.interfaceController.setBuffering).toHaveBeenCalledWith(true);
    expect(navigations()).toBe(0);
  });

  // The end asks the background again while it stays at the end (an unloaded event page answers
  // 'error').
  it('asks again while it stays at the end when the background could not go on', async () => {
    vi.useFakeTimers();
    const {player} = atTheEnd();
    answerNavigations('error', 'clicked');
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    expect(navigations()).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(navigations()).toBe(2);
    // 'clicked': the page goes on, and nothing more is asked.
    await vi.advanceTimersByTimeAsync(30000);
    expect(navigations()).toBe(2);
  });

  it('asks again when its request gets no answer', async () => {
    vi.useFakeTimers();
    const {player} = atTheEnd();
    answerNavigations(NO_ANSWER, undefined, 'clicked');
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    await vi.advanceTimersByTimeAsync(5000 + 3000);
    expect(navigations()).toBe(2);
    // An answer of nothing (the message's port closed, chrome.runtime.lastError) too.
    await vi.advanceTimersByTimeAsync(3000);
    expect(navigations()).toBe(3);
  });

  it('gives up asking after a few tries, and the banner still goes on', async () => {
    vi.useFakeTimers();
    const {client, player} = atTheEnd();
    answerNavigations('no_button', 'no_button', 'no_button', 'no_button', 'no_button', 'no_button', 'no_button', 'clicked');
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    await vi.advanceTimersByTimeAsync(60000);
    const asked = navigations();
    expect(asked).toBeGreaterThan(1);
    expect(asked).toBeLessThanOrEqual(6);
    client.nextVideo();
    expect(navigations()).toBe(asked + 1);
  });

  it('asks nothing more once the user went back from the end, or the series ends there', async () => {
    vi.useFakeTimers();
    let {client, player} = atTheEnd();
    answerNavigations('error');
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    player._currentTime = 600;
    await vi.advanceTimersByTimeAsync(30000);
    expect(navigations()).toBe(1);

    chrome.runtime.sendMessage.mockClear();
    ({client, player} = atTheEnd());
    answerNavigations('series_end');
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    await vi.advanceTimersByTimeAsync(30000);
    expect(navigations()).toBe(1);
    expect(client.hasNextVideo()).toBe(false);
  });

  it('goes on when its time stands still in the last seconds with no wait and no end told', async () => {
    // A video stuck in its last second with no `waiting` and no `ended` is still watched.
    vi.useFakeTimers();
    const {player} = atTheEnd();
    answerNavigations('clicked');
    player.emit(DefaultPlayerEvents.TIMEUPDATE);
    await vi.advanceTimersByTimeAsync(2000);
    expect(navigations()).toBe(0);
    await vi.advanceTimersByTimeAsync(1500);
    expect(navigations()).toBe(1);
  });

  it('does not go on while its time runs in the last seconds, nor when paused there', async () => {
    vi.useFakeTimers();
    const {player} = atTheEnd();
    player._currentTime = 1195;
    for (let i = 0; i < 8; i++) {
      player._currentTime += 0.25;
      player.emit(DefaultPlayerEvents.TIMEUPDATE);
      await vi.advanceTimersByTimeAsync(250);
    }
    player.video.paused = true;
    player.emit(DefaultPlayerEvents.TIMEUPDATE);
    await vi.advanceTimersByTimeAsync(10000);
    expect(navigations()).toBe(0);
  });

  it('sends one request when the banner is clicked while the end\'s request is on its way', async () => {
    // A second request while the page goes on: a next button that counts clicks skips an episode.
    const {client, player} = atTheEnd();
    answerNavigations(NO_ANSWER);
    player.emit(DefaultPlayerEvents.ENDED);
    await settle();
    client.nextVideo();
    expect(navigations()).toBe(1);
  });

  it('keeps the next video it knew when a poll is answered with an error', async () => {
    // 'error' (an event page started anew) is not "no next video": autoplay stays on.
    const {client} = atTheEnd();
    chrome.runtime.sendMessage.mockImplementation((message, callback) => {
      if (message.type === MessageTypes.REQUEST_PLAYLIST_POLL) callback('error');
    });
    await client.pollPrevNext();
    expect(client.hasNextVideo()).toBe(true);
  });
});

// The background's answers to the player's requests for the next video, one per request, in
// order; NO_ANSWER for one it never answers. Polls are answered with nothing.
const NO_ANSWER = Symbol('no answer');
function answerNavigations(...answers) {
  chrome.runtime.sendMessage.mockImplementation((message, callback) => {
    if (message.type !== MessageTypes.REQUEST_PLAYLIST_NAVIGATION) return;
    const answer = answers.length > 0 ? answers.shift() : NO_ANSWER;
    if (answer !== NO_ANSWER) queueMicrotask(() => callback?.(answer));
  });
}

describe('FastStreamClient, the page\'s own media', () => {
  it('notes for a report what happened to the video, and nothing of the last one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = makeClient();
    const player = await setSource(client, makeSource('https://cdn.example/one.m3u8?token=secret'));
    player.emit(DefaultPlayerEvents.PLAY);
    player.emit(DefaultPlayerEvents.PAUSE);
    player.emit(DefaultPlayerEvents.ERROR, 'Range 4 failed to load (HTTP 403)');
    await settle();
    const said = () => client.problemLog.events.map(({text}) => text);
    expect(said()).toEqual(expect.arrayContaining([
      expect.stringMatching(/^video: \S+ from cdn\.example$/),
      expect.stringMatching(/^plays at /),
      expect.stringMatching(/^paused at /),
      'player error: Range 4 failed to load (HTTP 403)',
    ]));
    expect(said().join()).not.toContain('secret');
    await setSource(client, makeSource('https://cdn.example/two.m3u8'));
    expect(said()).toEqual([expect.stringMatching(/^video: \S+ from cdn\.example$/)]);
  });

  it('notes two files of the same name apart, and one built again on', async () => {
    const client = makeClient();
    const said = () => client.problemLog.events.map(({text}) => text);
    const file = (url) => {
      const source = makeSource(url);
      source.identifier = 'film.mp4';
      return source;
    };
    await setSource(client, file('blob:moz-extension://faststream/1'));
    client.problemLog.note('stalled');
    await setSource(client, file('blob:moz-extension://faststream/1'));
    expect(said()).toContain('stalled');
    await setSource(client, file('blob:moz-extension://faststream/2'));
    expect(said()).not.toContain('stalled');
  });

  it('notes two videos whose addresses differ in the query alone apart, and one under a renewed link on', async () => {
    const client = makeClient();
    const said = () => client.problemLog.events.map(({text}) => text);
    await setSource(client, makeSource('https://cdn.example/video.mp4?id=1'));
    client.problemLog.note('stalled');
    await client.setSource(makeSource('https://cdn.example/video.mp4?id=1&token=new'), [], {rebuild: true});
    expect(said()).toContain('stalled');
    await setSource(client, makeSource('https://cdn.example/video.mp4?id=2'));
    expect(said()).not.toContain('stalled');
  });

  it('starts a video\'s notes once the last one\'s player is gone, and goes on with them for the next stream tried', async () => {
    const client = makeClient();
    const said = () => client.problemLog.events.map(({text}) => text);
    const player = await setSource(client, makeSource('https://one.example/v.m3u8'));
    let saveEnded = () => {};
    client.interfaceController.saveManager = {
      makingDownload: true,
      downloadCancel: vi.fn(),
      pendingSave: new Promise((resolve) => {
        saveEnded = resolve;
      }),
      resetMpvContentType: vi.fn(),
    };
    const change = setSource(client, makeSource('https://two.example/v.m3u8'));
    // Still the last video's, while its save ends.
    player.emit(DefaultPlayerEvents.PAUSE);
    expect(said()).toEqual([expect.stringMatching(/^video: \S+ from one\.example$/), expect.stringMatching(/^paused at /)]);
    client.interfaceController.saveManager.makingDownload = false;
    saveEnded();
    await change;
    expect(said()).toEqual([expect.stringMatching(/^video: \S+ from two\.example$/)]);

    const next = makeSource('https://three.example/v.m3u8');
    client.problemLog.note('failed: two.example: HTTP 403');
    client.fallbacks.next = next;
    await setSource(client, next);
    expect(said().map((text) => text.replace(/^video: \S+/, 'video'))).toEqual(
        ['video from two.example', 'failed: two.example: HTTP 403', 'video from three.example']);
  });

  // A stream that fails while playing lets the page's own player play again.
  it('may play again once the player has failed', () => {
    const client = makeClient();
    const player = new FakePlayer(makeSource('http://127.0.0.1/a.m3u8'));
    client.player = player;
    client.bindPlayer(player);
    const reports = () => chrome.runtime.sendMessage.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === MessageTypes.PLAYER_PLAYING);

    player.emit(DefaultPlayerEvents.PLAY);
    expect(reports().at(-1)).toEqual({type: MessageTypes.PLAYER_PLAYING, playing: true});

    player.emit(DefaultPlayerEvents.ERROR, 'fatal network error');
    expect(client.interfaceController.failedToLoad).toHaveBeenCalled();
    expect(reports().at(-1)).toEqual({type: MessageTypes.PLAYER_PLAYING, playing: false});
  });
});

describe('FastStreamClient, the decoding-aware quality option', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // LevelManager reads client.options.decodingAwareQuality at each pick; an options change
  // that did not copy it would leave the option page's switch without effect.
  it('takes the option over from an options change, on unless turned off', () => {
    vi.stubGlobal('document', {body: {dataset: {}}, getElementById: () => null});
    vi.stubGlobal('localStorage', {setItem: () => {}, getItem: () => null});
    vi.stubGlobal('sessionStorage', {setItem: () => {}, getItem: () => null});
    const client = makeClient();
    client.videoAnalyzer.disable = vi.fn();
    client.interfaceController.updateAutoNextIndicator = vi.fn();
    client.loadProgressData = vi.fn(async () => {});

    client.setOptions({decodingAwareQuality: false});
    expect(client.options.decodingAwareQuality).toBe(false);
    client.setOptions({decodingAwareQuality: true});
    expect(client.options.decodingAwareQuality).toBe(true);
    // Options saved before it existed.
    client.setOptions({});
    expect(client.options.decodingAwareQuality).toBe(true);
  });
});

describe('FastStreamClient, a video codec that failed to decode for good', () => {
  // DashPlayer.takeCodecReload: a codec that failed for good rebuilds the player (dash.js's
  // in-place switch never loads).
  const HEVC = 'hev1.1.6.L90.b0';
  const failTwice = (client) => {
    client.getLevelManager().noteVideoDecodeFailure(HEVC);
    client.getLevelManager().noteVideoDecodeFailure(HEVC);
  };

  it('loads the same source again, keeping the failure, instead of giving up', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = makeClient();
    client.downloadManager.keepStorageOnce = vi.fn();
    const source = makeSource('https://cdn.example/live.mpd');
    const first = await setSource(client, source, (player) => {
      player.takeCodecReload = () => true;
    });
    failTwice(client);
    let second = null;
    client.playerLoader.createPlayer = vi.fn(async () => (second = new FakePlayer(source)));

    first.emit(DefaultPlayerEvents.ERROR, {}, 'decode');
    await settle();

    expect(second).not.toBe(null);
    expect(client.player).toBe(second);
    expect(client.source.url).toBe(source.url);
    expect(client.getLevelManager().isVideoCodecFailed(HEVC)).toBe(true);
    expect(client.interfaceController.failedToLoad).not.toHaveBeenCalled();
  });

  it('gives up as before when no codec failed for good', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = makeClient();
    const first = await setSource(client, makeSource('https://cdn.example/live.mpd'), (player) => {
      player.takeCodecReload = () => false;
    });
    client.playerLoader.createPlayer = vi.fn();

    first.emit(DefaultPlayerEvents.ERROR, {}, 'decode');
    await settle();

    expect(client.playerLoader.createPlayer).not.toHaveBeenCalled();
    expect(client.interfaceController.failedToLoad).toHaveBeenCalledTimes(1);
  });

  it('takes the last video\'s menus down for a source that failed: it brought no levels of its own', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = makeClient();
    const {interfaceController} = client;
    const first = await setSource(client, makeSource('https://cdn.example/gone.m3u8'));
    const levels = [];
    interfaceController.updateQualityLevels = vi.fn(() => levels.push(client.getMenuVideoLevels().size));
    interfaceController.updateLanguageTracks = vi.fn();
    first.getVideoLevels = () => new Map();
    client.playerLoader.createPlayer = vi.fn();
    first.emit(DefaultPlayerEvents.ERROR, {}, 'manifest');
    await settle();
    expect(interfaceController.failedToLoad).toHaveBeenCalledTimes(1);
    expect(levels).toEqual([0]);
    expect(interfaceController.updateLanguageTracks).toHaveBeenCalledTimes(1);
  });

  it('does not reload for a player already replaced', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = makeClient();
    const first = await setSource(client, makeSource('https://cdn.example/a.mpd'), (player) => {
      player.takeCodecReload = () => true;
    });
    client.player = new FakePlayer(makeSource('https://cdn.example/b.mpd'));
    expect(client.reloadWithoutFailedCodec(first)).toBe(false);
  });

  it('carries the failure to that source only', () => {
    const client = makeClient();
    failTwice(client);
    client.carriedDecodeFailures = {url: 'https://cdn.example/live.mpd', failures: client.getLevelManager().getVideoDecodeFailures()};
    client.getLevelManager().reset();
    client.restoreCarriedDecodeFailures({url: 'https://cdn.example/other.mpd'});
    expect(client.getLevelManager().isVideoCodecFailed(HEVC)).toBe(false);
    expect(client.carriedDecodeFailures).toBe(null);
  });
});

// A limit of 0 is none, an empty field (-1) no limit. With nothing on disk what is kept fits under
// MemoryBudget.LOW.
describe('FastStreamClient, the RAM budget with nothing on disk', () => {
  const MB = 1e6;
  const GB = 1e9;
  let EnvUtils;
  let Utils;

  beforeEach(async () => {
    ({EnvUtils} = await import('../../chrome/player/utils/EnvUtils.mjs'));
    ({Utils} = await import('../../chrome/player/utils/Utils.mjs'));
    Utils.measuredBitrate = () => null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete Utils.measuredBitrate;
  });

  /**
   * A finite video, 1400 s at 5 Mbit/s (875 MB), on a disk with room to spare.
   * @param {Object} options - The client's options.
   * @return {Object} The client.
   */
  function clientWithVideo(options) {
    const client = makeClient({downloadAll: true, ...options});
    const player = new FakePlayer(makeSource('http://127.0.0.1/movie.mp4'));
    player.duration = 1400;
    player.videoLevel = 'video-1';
    player.getVideoLevels = () => new Map([['video-1', {bitrate: 5e6}]]);
    client.player = player;
    client.scheduler.hasDownloadSpace = true;
    client.storageAvailable = 1e12;
    return client;
  }

  /**
   * The seconds that fit in a share at 5 Mbit/s: all of them ahead, as behind is what the
   * budget lets go of first.
   * @param {number} share - Bytes.
   * @return {number}
   */
  const fits = (share) => Math.floor(share * 8 * 0.75 / 5e6 / 1.1);

  it('predownloads a video that fits in the budget, 2 GB or 8 GB, as with the disk', () => {
    for (const ramBudget of [2 * GB, 8 * GB]) {
      const client = clientWithVideo({bufferToDisk: false, ramBudget});
      client.scheduler.updateHasDownloadSpace();
      expect(client.scheduler.hasDownloadSpace, String(ramBudget)).toBe(true);
      expect(client.state.bufferAhead, String(ramBudget)).toBeGreaterThanOrEqual(300);
      expect(client.interfaceController.setStatusMessage).not.toHaveBeenCalled();
    }
  });

  it('keeps only what fits of a bigger one, warns once, and pins nothing', () => {
    const client = clientWithVideo({bufferToDisk: false, ramBudget: 500 * MB});
    const fragment = {status: DownloadStatus.DOWNLOAD_COMPLETE, dataSize: null, addReference: vi.fn()};
    client.fragmentsStore['video-1'] = [fragment];
    client.scheduler.updateHasDownloadSpace();
    client.scheduler.updateHasDownloadSpace();
    expect(client.scheduler.hasDownloadSpace).toBe(false);
    // Less the 20 s kept behind, as with the disk: with predownload on, that is how it counts.
    expect(client.state.bufferAhead).toBe(fits(500 * MB) - 20);
    expect(client.interfaceController.setStatusMessage).toHaveBeenCalledTimes(1);
    // "Keep video on disk" off: the message names it, and says the video plays on.
    expect(client.interfaceController.setStatusMessage.mock.calls[0][1]).toBe('player_buffer_ram_warning');
    // Pinned, the budget could not let go of it.
    expect(fragment.addReference).not.toHaveBeenCalled();

    // With the disk, the same video is predownloaded whole: what does not fit goes there.
    const withDisk = clientWithVideo({bufferToDisk: true, ramBudget: 500 * MB});
    withDisk.scheduler.updateHasDownloadSpace();
    expect(withDisk.scheduler.hasDownloadSpace).toBe(true);
  });

  it('keeps to the budget, and says so once, when no disk backend works', () => {
    // every disk backend failed: the buffer is planned for RAM, not the disk's free space
    const client = clientWithVideo({bufferToDisk: true, ramBudget: 500 * MB});
    client.downloadManager = {...client.downloadManager, blobStore: {diskGone: true}};
    client.scheduler.updateHasDownloadSpace();
    client.scheduler.updateHasDownloadSpace();
    expect(client.scheduler.hasDownloadSpace).toBe(false);
    expect(client.state.bufferAhead).toBe(fits(500 * MB) - 20);
    const said = client.interfaceController.setStatusMessage.mock.calls.map((call) => call[1]);
    expect(said.filter((key) => key === 'player_outofstorage')).toHaveLength(1);
  });

  it('keeps the rest of a video in RAM when the disk is full, and says so once a video', () => {
    const client = clientWithVideo({bufferToDisk: true, ramBudget: 500 * MB});
    const blobStore = {diskGone: true, diskFull: true};
    client.downloadManager = {...client.downloadManager, blobStore};
    client.scheduler.updateHasDownloadSpace();
    client.scheduler.updateHasDownloadSpace();
    expect(client.scheduler.keepsNothingOnDisk()).toBe(true);
    expect(client.scheduler.hasDownloadSpace).toBe(false);
    expect(client.state.bufferAhead).toBe(fits(500 * MB) - 20);
    const said = () => client.interfaceController.setStatusMessage.mock.calls.map((call) => call[1]);
    // One message: not the one for a storage that never opened, and no "not loaded whole" beside it.
    expect(said()).toEqual(['player_disk_full']);

    client.source = {...client.source};
    client.scheduler.updateHasDownloadSpace();
    expect(said()).toEqual(['player_disk_full', 'player_disk_full']);
  });

  it('keeps ahead what fits in the RAM "Disk only" keeps anyway at 0, and has no limit with an empty field', () => {
    // Nothing ahead at all, the video waited for each part.
    const none = clientWithVideo({bufferToDisk: false, ramBudget: 0});
    none.scheduler.updateHasDownloadSpace();
    expect(none.scheduler.hasDownloadSpace).toBe(false);
    expect(none.state.bufferAhead).toBe(fits(DISK_ONLY_ROOM_BYTES));
    expect(none.state.bufferAhead).toBeGreaterThan(0);

    const unlimited = clientWithVideo({bufferToDisk: false, ramBudget: -1});
    unlimited.scheduler.updateHasDownloadSpace();
    expect(unlimited.scheduler.hasDownloadSpace).toBe(true);
    expect(unlimited.state.bufferAhead).toBeGreaterThanOrEqual(300);
  });

  it('fits "Buffer ahead" in a small budget without predownload too, whatever is kept behind', () => {
    // 300 s at 5 Mbit/s is 188 MB: in a 100 MB budget it went round and round.
    const client = clientWithVideo({bufferToDisk: false, ramBudget: 100 * MB, downloadAll: false});
    client.scheduler.updateHasDownloadSpace();
    expect(client.state.bufferAhead).toBe(fits(100 * MB));
    // Behind is what the budget lets go of first: 1000 s of it left nothing ahead.
    for (const behind of [1000, Infinity]) {
      client.state.bufferBehind = behind;
      client.scheduler.updateHasDownloadSpace();
      expect(client.state.bufferAhead, String(behind)).toBe(fits(100 * MB));
    }
  });

  it('fits in this player\'s share when another one holds RAM too', () => {
    // Two players with 2 GB: each counted on all of it, and together they went round again.
    const client = clientWithVideo({bufferToDisk: false, ramBudget: 2 * GB});
    client.state.playing = true;
    client.peers = {visible: () => true, livePeers: () => [{ramBytes: 1.5 * GB, visible: true, playing: true}]};
    client.scheduler.updateHasDownloadSpace();
    // Its share: half of 2 GB (equal weights), 1 GB; 875 MB is more than 75 % of it.
    expect(client.scheduler.hasDownloadSpace).toBe(false);
    expect(client.state.bufferAhead).toBe(fits(1 * GB) - 20);

    // Alone, the same video fits.
    const alone = clientWithVideo({bufferToDisk: false, ramBudget: 2 * GB});
    alone.scheduler.updateHasDownloadSpace();
    expect(alone.scheduler.hasDownloadSpace).toBe(true);
  });

  it('counts the RAM budget as room beside a small disk quota, as Firefox for Android gives one', () => {
    // An emulator's 6.2 GB of storage: its quota is a tenth, 623 MB; 60 % of it held no 875 MB video.
    const client = clientWithVideo({bufferToDisk: true, ramBudget: 2 * GB});
    client.storageAvailable = 623 * MB;
    client.scheduler.updateHasDownloadSpace();
    expect(client.scheduler.hasDownloadSpace).toBe(true);
    expect(client.interfaceController.setStatusMessage).not.toHaveBeenCalled();

    const unlimited = clientWithVideo({bufferToDisk: true, ramBudget: -1});
    unlimited.storageAvailable = 10 * MB;
    unlimited.scheduler.updateHasDownloadSpace();
    expect(unlimited.scheduler.hasDownloadSpace).toBe(true);

    // Neither holds it, nor both together: what fits in both, and the warning.
    const small = clientWithVideo({bufferToDisk: true, ramBudget: 500 * MB});
    small.storageAvailable = 300 * MB;
    small.scheduler.updateHasDownloadSpace();
    expect(small.scheduler.hasDownloadSpace).toBe(false);
    expect(small.state.bufferAhead).toBe(Math.floor((500 * MB * 0.75 + 300 * MB * 0.6) * 8 / 5e6 / 1.1) - 20);
    expect(small.interfaceController.setStatusMessage.mock.calls.map((call) => call[1])).toEqual(['player_buffer_disk_warning']);
  });

  describe('why a video is not predownloaded whole (#798)', () => {
    /**
     * A 3 h movie at 10 Mbit/s, 13.5 GB, with the settings given; the default 2 GB of RAM beside the disk.
     * @param {Object} options
     * @param {number} free - The disk quota left, bytes.
     * @return {Object} The client, after one look.
     */
    const movie = (options, free) => {
      const client = clientWithVideo({bufferToDisk: true, ramBudget: 2 * GB, ...options});
      client.player.duration = 3 * 3600;
      client.player.getVideoLevels = () => new Map([['video-1', {bitrate: 1e7}]]);
      client.storageAvailable = free;
      client.scheduler.updateHasDownloadSpace();
      return client;
    };
    const said = (client) => client.interfaceController.setStatusMessage.mock.calls.map((call) => call[1]);

    it('predownloads it whole with no limit set, on the disk Firefox gives with unlimitedStorage', () => {
      // unlimitedStorage: a persistent origin, its quota a share of the disk (900 GB measured in Firefox 160).
      const client = movie({maxVideoSize: -1}, 900 * GB);
      expect(client.scheduler.hasDownloadSpace).toBe(true);
      expect(said(client)).toEqual([]);
    });

    it('names Firefox\'s disk space when that is what holds it back', () => {
      // Without unlimitedStorage Firefox gave the extension 10 GiB, whatever the settings: 60 % of it and the RAM
      // held no 13.5 GB.
      const message = vi.spyOn(Localize, 'getMessage');
      const client = movie({maxVideoSize: -1}, 10 * 1024 ** 3);
      expect(client.scheduler.hasDownloadSpace).toBe(false);
      expect(said(client)).toEqual(['player_buffer_disk_warning']);
      // What the video may fill: the RAM share and 60 % of the quota, not the whole quota (a 7 GB video was said to be
      // larger than 10 GiB).
      expect(message).toHaveBeenCalledWith('player_buffer_disk_warning', [
        StringUtils.formatSize(13.5 * GB),
        StringUtils.formatSize(2 * GB * LOW + 0.6 * 10 * 1024 ** 3),
        StringUtils.formatDuration(client.state.bufferAhead),
      ]);
    });

    it('names the maximum size when the setting holds it back, as an info that stays 12 s', () => {
      // The default 5 GB: the issue's movie kept 1-2 hours ahead and said only "the predownload limits".
      const message = vi.spyOn(Localize, 'getMessage');
      const client = movie({maxVideoSize: 5 * GB}, 900 * GB);
      expect(client.scheduler.hasDownloadSpace).toBe(false);
      expect(client.state.bufferAhead).toBe(Math.floor(5 * GB * 8 / 1e7 / 1.1) - 20);
      expect(message).toHaveBeenCalledWith('player_buffer_size_warning', [
        StringUtils.formatSize(13.5 * GB),
        StringUtils.formatSize(5 * GB),
        StringUtils.formatDuration(client.state.bufferAhead),
      ]);
      expect(client.interfaceController.setStatusMessage)
          .toHaveBeenCalledWith(expect.anything(), 'player_buffer_size_warning', 'info', 12000);
    });

    it('says nothing when nothing is kept ahead: a RAM limit too small for a second of it', () => {
      // "It still plays normally and keeps loading 0 s ahead" would not hold.
      const client = movie({bufferToDisk: false, ramBudget: 1}, 900 * GB);
      expect(client.scheduler.hasDownloadSpace).toBe(false);
      expect(said(client)).toEqual([]);
    });

    it('says what "Disk only" keeps ahead where nothing goes to the disk', () => {
      const client = movie({bufferToDisk: false, ramBudget: 0}, 900 * GB);
      expect(client.scheduler.hasDownloadSpace).toBe(false);
      expect(said(client)).toEqual(['player_buffer_ram_warning']);
    });

    it('says it once per video, though a moving bitrate crosses the line again', () => {
      const client = movie({maxVideoSize: 5 * GB}, 900 * GB);
      client.scheduler.updateHasDownloadSpace();
      // A lower quality fits, the higher one again does not.
      client.player.getVideoLevels = () => new Map([['video-1', {bitrate: 2e6}]]);
      client.scheduler.updateHasDownloadSpace();
      expect(client.scheduler.hasDownloadSpace).toBe(true);
      client.player.getVideoLevels = () => new Map([['video-1', {bitrate: 1e7}]]);
      client.scheduler.updateHasDownloadSpace();
      expect(client.scheduler.hasDownloadSpace).toBe(false);
      expect(said(client)).toEqual(['player_buffer_size_warning']);
      // The next video is told again.
      client.source = {};
      client.player.getVideoLevels = () => new Map([['video-1', {bitrate: 2e6}]]);
      client.scheduler.updateHasDownloadSpace();
      client.player.getVideoLevels = () => new Map([['video-1', {bitrate: 1e7}]]);
      client.scheduler.updateHasDownloadSpace();
      expect(said(client)).toEqual(['player_buffer_size_warning', 'player_buffer_size_warning']);
    });
  });

  it('does not let the disk\'s free space limit what is kept in RAM', () => {
    const client = clientWithVideo({bufferToDisk: false, ramBudget: 2 * GB});
    client.storageAvailable = 100 * MB;
    client.scheduler.updateHasDownloadSpace();
    expect(client.scheduler.hasDownloadSpace).toBe(true);
  });

  it('keeps "Buffer ahead" at 0 when the bitrate is not known yet, and reads a broken setting as the default', () => {
    // What does not fit the RAM "Disk only" keeps is let go of (keepWithinMemoryBudget).
    const client = clientWithVideo({bufferToDisk: false, ramBudget: 0});
    client.player.getVideoLevels = () => new Map([['video-1', {}]]);
    client.scheduler.updateHasDownloadSpace();
    expect(client.state.bufferAhead).toBe(client.options.bufferAhead);
    expect(client.state.bufferAhead).toBeGreaterThan(0);

    // 350 MB: fits the default, not 0.
    const broken = clientWithVideo({bufferToDisk: false, ramBudget: NaN});
    broken.player.getVideoLevels = () => new Map([['video-1', {bitrate: 2e6}]]);
    broken.scheduler.updateHasDownloadSpace();
    expect(broken.scheduler.hasDownloadSpace).toBe(true);
    const small = clientWithVideo({bufferToDisk: false, ramBudget: NaN, downloadAll: false});
    small.player.getVideoLevels = () => new Map([['video-1', {bitrate: 1e8}]]);
    small.scheduler.updateHasDownloadSpace();
    expect(small.state.bufferAhead).toBe(Math.floor(DEFAULT_BUDGET_BYTES * 8 * 0.75 / 1e8 / 1.1));
  });

  it('fits a private window\'s buffer in the budget too, whatever the switch says', () => {
    vi.spyOn(EnvUtils, 'isIncognito').mockReturnValue(true);
    const client = clientWithVideo({bufferToDisk: true, ramBudget: 100 * MB});
    client.scheduler.updateHasDownloadSpace();
    expect(client.scheduler.hasDownloadSpace).toBe(false);
    expect(client.state.bufferAhead).toBe(fits(100 * MB));
  });

  it('predownloads in a private window what fits in its share, as with the disk off, and says so when it does not', () => {
    vi.spyOn(EnvUtils, 'isIncognito').mockReturnValue(true);
    const fits875 = clientWithVideo({bufferToDisk: true, ramBudget: 2 * GB});
    fits875.scheduler.updateHasDownloadSpace();
    expect(fits875.scheduler.hasDownloadSpace).toBe(true);
    expect(fits875.interfaceController.setStatusMessage).not.toHaveBeenCalled();

    const client = clientWithVideo({bufferToDisk: true, ramBudget: 500 * MB});
    client.scheduler.updateHasDownloadSpace();
    client.scheduler.updateHasDownloadSpace();
    expect(client.scheduler.hasDownloadSpace).toBe(false);
    expect(client.state.bufferAhead).toBe(fits(500 * MB) - 20);
    const said = client.interfaceController.setStatusMessage.mock.calls.map((call) => call[1]);
    expect(said).toEqual(['player_buffer_private_warning']);
  });

  it('fits the video and its separate audio track together', () => {
    // 14 000 s of 800 kbit/s video fit 1.5 GB alone; with 256 kbit/s audio beside it, 1.85 GB, they did not, and the
    // budget let go of what predownload fetched again, round and round.
    vi.spyOn(EnvUtils, 'isIncognito').mockReturnValue(true);
    const withAudio = (audio) => {
      const client = clientWithVideo({ramBudget: 2 * GB});
      client.player.duration = 14000;
      client.player.getVideoLevels = () => new Map([['video-1', {bitrate: 8e5}]]);
      if (audio) {
        client.player.audioLevel = 'audio-1';
        client.player.getAudioLevels = () => new Map([['audio-1', {bitrate: 2.56e5}]]);
        client.fragmentsStore['audio-1'] = [];
      }
      client.scheduler.updateHasDownloadSpace();
      return client;
    };
    expect(withAudio(true).scheduler.hasDownloadSpace).toBe(false);
    expect(withAudio(false).scheduler.hasDownloadSpace).toBe(true);
  });

  it('gives a private window\'s buffer back when its share grows again, and takes a new "Buffer ahead"', () => {
    // the fit to a share rises again, not only lowers
    vi.spyOn(EnvUtils, 'isIncognito').mockReturnValue(true);
    const client = clientWithVideo({ramBudget: 2 * GB, bufferAhead: 1200, downloadAll: false});
    client.state.playing = true;
    client.peers = {visible: () => true, livePeers: () => [{ramBytes: 1.9 * GB, visible: true, playing: true}]};
    client.scheduler.updateHasDownloadSpace();
    const shared = client.state.bufferAhead;
    expect(shared).toBe(fits(1 * GB));
    client.peers = {visible: () => true, livePeers: () => []};
    client.scheduler.updateHasDownloadSpace();
    // Alone, all of "Buffer ahead" fits again.
    expect(fits(2 * GB)).toBeGreaterThan(1200);
    expect(client.state.bufferAhead).toBe(1200);
    client.options.bufferAhead = 600;
    client.scheduler.updateHasDownloadSpace();
    expect(client.state.bufferAhead).toBe(600);
  });

  it('takes a new "Buffer ahead" during a live stream with nothing on disk', () => {
    const client = clientWithVideo({bufferToDisk: false, ramBudget: 2 * GB});
    client.player.duration = Infinity;
    client.scheduler.updateHasDownloadSpace();
    expect(client.state.bufferAhead).toBe(300);
    client.options.bufferAhead = 60;
    client.scheduler.updateHasDownloadSpace();
    expect(client.state.bufferAhead).toBe(60);
    client.options.bufferAhead = 120;
    client.scheduler.updateHasDownloadSpace();
    expect(client.state.bufferAhead).toBe(120);
  });
});

describe('FastStreamClient, limits of 0 and no limit', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A finite video, 1400 s at 0.5 Mbit/s (88 MB), on a disk with room to spare. */
  function clientWithVideo(options) {
    const client = makeClient(options);
    const player = new FakePlayer(makeSource('http://127.0.0.1/episode.mp4'));
    player.duration = 1400;
    player.videoLevel = 'video-1';
    player.getVideoLevels = () => new Map([['video-1', {bitrate: 5e5}]]);
    client.player = player;
    client.scheduler.hasDownloadSpace = true;
    client.storageAvailable = 1e12;
    return client;
  }

  it('predownloads all of it with no limit', () => {
    const unlimited = clientWithVideo({downloadAll: true, maxVideoSize: -1});
    unlimited.scheduler.updateHasDownloadSpace();
    expect(unlimited.scheduler.hasDownloadSpace).toBe(true);
  });

  /**
   * Runs the predownloader once, with one fragment waiting to be downloaded.
   * @return {number} How many downloads it started.
   */
  function predownloadOnce({maxSpeed, speed}) {
    vi.stubGlobal('navigator', {onLine: true});
    const client = makeClient({maxSpeed});
    const fragment = {start: 1, end: 2, canFree: () => true, getContext: () => ({})};
    let waiting = [fragment];
    client.scheduler.getNextToDownload = () => waiting.shift() || null;
    client.getVideoAhead = () => 120;
    client.needsUserInteraction = () => false;
    client.videoAnalyzer = {isRunning: () => false};
    client.interfaceController.saveManager = {makingDownload: false};
    client.downloadManager = {
      yielding: false,
      holdTest: vi.fn(),
      getSpeed: () => speed,
      canGetFile: () => true,
      activeCount: () => 0,
    };
    client.player = {getVideo: () => null, downloadFragment: vi.fn(() => Promise.resolve())};
    client.scheduler.predownloadFragments();
    waiting = [];
    return client.player.downloadFragment.mock.calls.length;
  }

  it('downloads nothing ahead at a speed limit of 0, also while nothing downloads', () => {
    // Held back only while something downloaded, a limit of 0 still read ahead in bursts.
    expect(predownloadOnce({maxSpeed: 0, speed: 0})).toBe(0);
    expect(predownloadOnce({maxSpeed: 0, speed: 5e5})).toBe(0);
  });

  it('short of video, runs as many downloads at once as the download manager allows', () => {
    // Two at most (PlayheadFirst's URGENT_PARALLEL), whatever the speed test had found: on a
    // server that limits each connection, a player short of video stayed on two.
    const started = (urgentParallel) => {
      vi.stubGlobal('navigator', {onLine: true});
      const client = makeClient({maxSpeed: -1});
      const waiting = Array.from({length: 8}, (_, i) => ({start: i * 4, end: i * 4 + 4, canFree: () => true, getContext: () => ({})}));
      client.scheduler.getNextToDownload = () => waiting.shift() || null;
      client.getVideoAhead = () => 2;
      client.scheduler.concentrating = true;
      client.needsUserInteraction = () => false;
      client.interfaceController.saveManager = {makingDownload: false};
      let running = 0;
      client.downloadManager = {
        yielding: false,
        holdTest: vi.fn(),
        getSpeed: () => 0,
        canGetFile: () => true,
        activeCount: () => running,
        urgentParallel: () => urgentParallel,
      };
      client.player = {duration: 1400, getVideo: () => null, downloadFragment: vi.fn(() => {
        running++;
        return Promise.resolve();
      })};
      client.scheduler.predownloadFragments();
      return running;
    };
    expect(started(2)).toBe(2);
    expect(started(5)).toBe(5);
  });

  describe('while the video waits', () => {
    // Each has played (its played ranges): the start is left as it was.
    const PLAYED = {length: 1};
    const SEEKING = {seeking: true, paused: false, readyState: 1, played: PLAYED};
    /**
     * Runs the predownloader once at 10.5 s, short of video, with the fragments of a video
     * track (2 s each, 10-16 s) and of an audio track (the same), the nearest first.
     * @param {{sharesLine: boolean, video?: {seeking: boolean, paused: boolean, readyState: number, played: {length: number}},
     *   asked?: boolean, live?: boolean, untimed?: boolean, from?: number, testing?: boolean,
     *   held?: boolean[]}} line - asked: playback has a request running; from: where the first
     *   waiting fragment starts; testing: the speed test still runs; held: gets what
     *   holdTest was told; running: fragments already downloading, as track:start, or
     *   track:start:saved for one a save holds; stored: fragments the store has, as track:start;
     *   cancelled: gets those cancelIfCheap was asked for.
     * @return {string[]} The fragments it started, as track:start.
     */
    const startedAt = ({
      sharesLine,
      video = SEEKING,
      asked = false,
      live = false,
      untimed = false,
      from = 10,
      testing = false,
      held = [],
      running = [],
      stored = [],
      cancelled = [],
    }) => {
      vi.stubGlobal('navigator', {onLine: true});
      const client = makeClient({maxSpeed: -1});
      const make = (track, start) => ({
        track,
        start: untimed ? -1 : start,
        end: untimed ? -1 : start + 2,
        canFree: () => true,
        getContext: () => ({}),
      });
      const waiting = [];
      for (let start = from; start < 16; start += 2) waiting.push(make('video', start), make('audio', start));
      const downloading = running.map((name) => {
        // saved: a save holds it (canFree false).
        const [track, start, saved] = name.split(':');
        return {
          ...make(track, Number(start)),
          status: DownloadStatus.DOWNLOAD_INITIATED,
          getContext: () => ({name}),
          canFree: () => !saved,
        };
      });
      // In order of start, as a track's fragments are: those stored come before those running.
      const known = [
        ...stored.map((name) => {
          const [track, start] = name.split(':');
          return {...make(track, Number(start)), status: DownloadStatus.DOWNLOAD_COMPLETE};
        }),
        ...downloading,
      ];
      Object.defineProperty(client, 'fragments', {value: known.filter((fragment) => fragment.track === 'video')});
      Object.defineProperty(client, 'audioFragments', {value: known.filter((fragment) => fragment.track === 'audio')});
      client.state.currentTime = 10.5;
      client.scheduler.getNextToDownload = () => waiting.shift() || null;
      client.getVideoAhead = () => 0;
      client.scheduler.concentrating = true;
      client.isLive = () => live;
      client.needsUserInteraction = () => false;
      client.interfaceController.saveManager = {makingDownload: false};
      const started = [];
      client.downloadManager = {
        yielding: false,
        getSpeed: () => 0,
        canGetFile: () => true,
        activeCount: () => started.length,
        urgentParallel: () => 6,
        sharesLine: () => sharesLine,
        playbackAsked: () => asked,
        testing,
        cancelIfCheap: (/** @type {{name: string}} */ details) => cancelled.push(details.name),
        holdTest: (/** @type {boolean} */ hold) => held.push(hold),
      };
      client.player = {duration: 1400, getVideo: () => video, downloadFragment: vi.fn((fragment) => {
        started.push(`${fragment.track}:${fragment.start}`);
        return Promise.resolve();
      })};
      client.scheduler.predownloadFragments();
      return started;
    };

    it('on a line the downloads share, downloads only the fragments the playhead is in', () => {
      // a seek's segment does not share the line with the next one
      expect(startedAt({sharesLine: true})).toEqual(['video:10', 'audio:10']);
      // Not one behind it, where the next waiting is one that ended before the playhead.
      expect(startedAt({sharesLine: true, from: 8})).toEqual([]);
      // Playing with nothing ahead (a stall) is waiting too.
      expect(startedAt({sharesLine: true, video: {seeking: false, paused: false, readyState: 2, played: PLAYED}})).toEqual(['video:10', 'audio:10']);
    });

    it('on a line the downloads share, nothing beside what playback asked for', () => {
      // At a fragment's edge hls.js asked for the one before the playhead, and the store's own
      // downloads ahead shared the line with it.
      expect(startedAt({sharesLine: true, asked: true})).toEqual([]);
    });

    it('where the speed test found that each connection has its own speed, downloads ahead as before', () => {
      expect(startedAt({sharesLine: false})).toHaveLength(6);
      expect(startedAt({sharesLine: false, asked: true})).toHaveLength(6);
    });

    it('while the speed test runs, a seek as on a line the downloads share, and the test waits (holdTest)', () => {
      // A seek in the first seconds shared the line with every download of the test: an HLS seek
      // on a 6 Mbit/s line took 3.1 s where alone it takes 1.2 s.
      const held = [];
      expect(startedAt({sharesLine: false, testing: true, held})).toEqual(['video:10', 'audio:10']);
      expect(startedAt({sharesLine: false, testing: true, asked: true})).toEqual([]);
      expect(held).toEqual([true]);
      // The video plays on: the test goes on, and so do the downloads ahead.
      const playing = [];
      expect(startedAt({
        sharesLine: false,
        testing: true,
        held: playing,
        video: {seeking: false, paused: false, readyState: 4, played: PLAYED},
      })).toHaveLength(6);
      expect(playing).toEqual([false]);
      // A stall while the speed test runs leaves the test as it was (on a slow line it would never
      // end).
      const stalled = [];
      expect(startedAt({
        sharesLine: false,
        testing: true,
        held: stalled,
        video: {seeking: false, paused: false, readyState: 2, played: PLAYED},
      })).toHaveLength(6);
      expect(stalled).toEqual([false]);
      // The start (nothing played yet) is left as it was, test and all.
      const start = [];
      expect(startedAt({
        sharesLine: false,
        testing: true,
        held: start,
        video: {seeking: false, paused: false, readyState: 1, played: {length: 0}},
      })).toHaveLength(6);
      expect(start).toEqual([false]);
    });

    it('at a seek, cancels the downloads ahead running beside the fragments the playhead is in', () => {
      // Started before the seek, inside the new place's window: on a 3 Mbit/s line the next
      // fragment kept half the line from the seek's own, an MP4 seek 3.6 -> 4.6 s.
      const running = ['video:10', 'video:12', 'audio:10', 'audio:14', 'video:6'];
      const cancelled = [];
      startedAt({sharesLine: true, asked: true, running, cancelled});
      expect(cancelled).toEqual(['video:12', 'video:6', 'audio:14']);
      // Not one a save holds, nor one without times (start -1, nothing to place it by).
      const kept = [];
      startedAt({sharesLine: true, asked: true, running: ['video:12:saved', 'video:-1'], cancelled: kept});
      expect(kept).toEqual([]);
      // While the speed test runs, the same.
      const testing = [];
      startedAt({sharesLine: false, testing: true, asked: true, running, cancelled: testing});
      expect(testing).toEqual(['video:12', 'video:6', 'audio:14']);
      // A stall, or where each connection has its own speed, or playing on: they run on.
      for (const line of [
        {sharesLine: true, video: {seeking: false, paused: false, readyState: 2, played: PLAYED}},
        {sharesLine: false},
        {sharesLine: true, video: {seeking: false, paused: false, readyState: 4, played: PLAYED}},
      ]) {
        const left = [];
        startedAt({...line, asked: true, running, cancelled: left});
        expect(left).toEqual([]);
      }
    });

    it('a seek or a stall where the store has the playhead\'s fragments holds nothing back', () => {
      // A seek back into what was downloaded cancelled the downloads ahead (the green part of the
      // progress bar went) and started none until the video played again, though it needed nothing
      // from the network.
      const stored = ['video:8', 'video:10', 'audio:8', 'audio:10'];
      const running = ['video:12', 'audio:12'];
      const cancelled = [];
      const held = [];
      expect(startedAt({sharesLine: true, from: 12, stored, running, cancelled})).toHaveLength(4);
      expect(cancelled).toEqual([]);
      expect(startedAt({
        sharesLine: true,
        from: 12,
        stored,
        video: {seeking: false, paused: false, readyState: 2, played: PLAYED},
      })).toHaveLength(4);
      // The speed test goes on meanwhile.
      expect(startedAt({sharesLine: false, testing: true, from: 12, stored, held})).toHaveLength(4);
      expect(held).toEqual([false]);
      // Playback asked the network for something all the same: held as before.
      expect(startedAt({sharesLine: true, from: 12, stored, asked: true})).toEqual([]);
      // The audio of that place still downloading: held as before.
      const waits = [];
      expect(startedAt({
        sharesLine: true,
        from: 12,
        stored: ['video:8', 'video:10', 'audio:8'],
        running: ['audio:10', ...running],
        cancelled: waits,
      })).toEqual([]);
      expect(waits).toEqual(['video:12', 'audio:12']);
    });

    it('not waiting - playing on, or paused - downloads ahead as before', () => {
      expect(startedAt({sharesLine: true, asked: true, video: {seeking: false, paused: false, readyState: 4, played: PLAYED}})).toHaveLength(6);
      expect(startedAt({sharesLine: true, asked: true, video: {seeking: false, paused: true, readyState: 1, played: PLAYED}})).toHaveLength(6);
    });

    it('before the video has played (the start), downloads ahead as before', () => {
      // not held back while playback has a request running
      expect(startedAt({sharesLine: true, asked: true, video: {seeking: false, paused: false, readyState: 1, played: {length: 0}}})).toHaveLength(6);
    });

    it('on a live stream (its own clock), and for fragments without times, as before', () => {
      expect(startedAt({sharesLine: true, live: true})).toHaveLength(6);
      expect(startedAt({sharesLine: true, untimed: true})).toHaveLength(6);
    });
  });

  it('downloads ahead with no speed limit, and under a limit it has not reached', () => {
    expect(predownloadOnce({maxSpeed: -1, speed: 1e9})).toBe(1);
    expect(predownloadOnce({maxSpeed: 125000, speed: 1000})).toBe(1);
    expect(predownloadOnce({maxSpeed: 125000, speed: 200000})).toBe(0);
  });

  it('wants the network for a fragment without times that it would download', () => {
    // A fragmented MP4's unparsed ranges (times -1) are placed by windowSpan, not taken as behind
    // the playhead.
    vi.stubGlobal('navigator', {onLine: true});
    const client = makeClient({maxSpeed: -1});
    const fragment = (sn, start, end) => ({level: 'video-1', sn, start, end, canFree: () => true});
    const fragments = [fragment(0, 0, 10), fragment(1, 10, 20), fragment(2, 20, 600), fragment(3, -1, -1)];
    client.player = {};
    client.getFragments = () => fragments;
    client.scheduler.getNextToDownload = () => fragments[3];
    client.needsUserInteraction = () => false;
    client.isLive = () => false;
    client.downloadManager = {downloaders: [], paused: false, activeCount: () => 0};
    client.state.currentTime = 35;
    expect(client.scheduler.wantsNetwork()).toBe(true);
    // Placed far ahead of what it keeps ahead: not wanted, as predownloadFragments would not start it.
    client.state.bufferAhead = 2;
    client.state.currentTime = 1;
    expect(client.scheduler.wantsNetwork()).toBe(false);
  });

  /** Whether the RAM budget counts this player full, holding this many bytes in RAM, some on their way to the disk. */
  function ramFull(ramBudget, held, toDisk = true) {
    const client = makeClient({ramBudget, bufferToDisk: toDisk});
    client.state.playing = true;
    client.peers = {visible: () => true, livePeers: () => []};
    client.downloadManager = {
      blobStore: {},
      ramBytes: () => held,
      spillingBytes: () => toDisk ? 1 : 0,
      canSpill: () => toDisk,
      ramBytesOf: () => 0,
    };
    client.scheduler.keepWithinMemoryBudget();
    return client.scheduler.memoryFull;
  }

  it('downloads ahead to disk with a RAM budget of 0, and has no bound with no limit', () => {
    // 0 is straight to disk, not nothing ahead
    expect(ramFull(0, 0)).toBe(false);
    expect(ramFull(0, 10e6)).toBe(false);
    expect(ramFull(0, DISK_ONLY_ROOM_BYTES)).toBe(true);
    // A private window keeps nothing on disk: the RAM "Disk only" keeps anyway, and no more.
    expect(ramFull(0, 0, false)).toBe(false);
    expect(ramFull(0, 1e6, false)).toBe(false);
    expect(ramFull(0, DISK_ONLY_ROOM_BYTES, false)).toBe(true);
    // 0 and the empty field are not the 2 GB default
    expect(ramFull(-1, 50e9)).toBe(false);
    // A budget the options never set is the default, 1 GB.
    expect(ramFull(undefined, 0.5e9)).toBe(false);
    expect(ramFull(undefined, 1.5e9)).toBe(true);
    expect(ramFull(1e9, 3e9)).toBe(true);
  });
});

// A fragment whose disk write outlasts a tick is not chosen again and let go of (FSBlob.spill
// answers false).
describe('FastStreamClient, the RAM budget while writes to disk are slow', () => {
  const BYTES = 300e3;

  /**
   * A player at the start of a two-minute stream of 2 s fragments, the first 40 downloaded
   * and held in RAM, on a disk whose writes do not finish until told to.
   * @param {number} ramBudget
   * @return {Object} The client, its fake download manager, the fragments, arrive(from, to)
   *     to have more downloaded, and finishWrites().
   */
  function clientWithSlowDisk(ramBudget) {
    const client = makeClient({ramBudget});
    client.peers = {visible: () => true, livePeers: () => []};
    const fragments = [];
    for (let sn = 0; sn < 60; sn++) {
      const fragment = new Fragment('0:0', sn);
      fragment.start = sn * 2;
      fragment.end = sn * 2 + 2;
      fragment.getContext = () => ({url: `http://127.0.0.1/${sn}.ts`});
      fragments.push(fragment);
    }
    client.fragmentsStore['0:0'] = fragments;
    const inRam = new Set();
    // url -> what finishes its write.
    const writing = new Map();
    const manager = {
      blobStore: {},
      ramBytes: () => inRam.size * BYTES,
      spillingBytes: () => writing.size * BYTES,
      canSpill: () => true,
      ramBytesOf: ({url}) => inRam.has(url) ? BYTES : 0,
      isSpilling: ({url}) => writing.has(url),
      // As FSBlob.spill: false for one already on its way, and its write goes on.
      spill: vi.fn(({url}) => {
        if (!inRam.has(url) || writing.has(url)) return Promise.resolve(false);
        return new Promise((resolve) => writing.set(url, () => {
          writing.delete(url);
          inRam.delete(url);
          resolve(true);
        }));
      }),
      removeFile: vi.fn(({url}) => inRam.delete(url)),
    };
    client.downloadManager = manager;
    const arrive = (from, to) => {
      for (const fragment of fragments.slice(from, to)) {
        fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
        inRam.add(fragment.getContext().url);
      }
    };
    arrive(0, 40);
    const finishWrites = () => [...writing.values()].forEach((finish) => finish());
    return {client, manager, fragments, arrive, finishWrites};
  }

  it('lets go of nothing still being written, and writes each fragment once', async () => {
    for (const ramBudget of [0, 2e6]) {
      const {client, manager, fragments, arrive, finishWrites} = clientWithSlowDisk(ramBudget);
      client.scheduler.keepWithinMemoryBudget();
      await settle();
      // All but the next 10 s.
      expect(manager.spill, String(ramBudget)).toHaveBeenCalledTimes(34);

      // The downloads that were running come in; the writes have not finished.
      arrive(40, 50);
      client.scheduler.keepWithinMemoryBudget();
      await settle();
      client.scheduler.keepWithinMemoryBudget();
      await settle();
      finishWrites();
      await settle();

      expect(manager.removeFile, String(ramBudget)).not.toHaveBeenCalled();
      expect(fragments.slice(0, 50).every((fragment) => fragment.status === DownloadStatus.DOWNLOAD_COMPLETE), String(ramBudget)).toBe(true);
      const urls = manager.spill.mock.calls.map(([{url}]) => url);
      expect(new Set(urls).size, String(ramBudget)).toBe(urls.length);
      // The 34 of the first tick (fragments 6-39: the first 10 s stay), and the 10 that came.
      expect(urls, String(ramBudget)).toHaveLength(44);
    }
  });

  it('downloads ahead again when the downloads running as it let go come in after', async () => {
    // 40 held of a budget of 40: full (over HIGH), it writes 10 to disk, down to LOW (30).
    const {client, manager, arrive, finishWrites} = clientWithSlowDisk(40 * BYTES);
    client.scheduler.keepWithinMemoryBudget();
    expect(client.scheduler.memoryFull).toBe(true);
    expect(manager.spill).toHaveBeenCalledTimes(10);
    // Two that were downloading come in, then the writes finish: 32 held, over LOW, under HIGH.
    arrive(40, 42);
    client.scheduler.keepWithinMemoryBudget();
    finishWrites();
    await settle();
    for (let tick = 0; tick < 3; tick++) {
      client.scheduler.keepWithinMemoryBudget();
      finishWrites();
      await settle();
    }
    // Before: nothing more let go of, full for good, and no download ahead again.
    expect(manager.spill).toHaveBeenCalledTimes(12);
    client.scheduler.keepWithinMemoryBudget();
    expect(client.scheduler.memoryFull).toBe(false);
  });

  it('downloads ahead again once its writes finish, not at the next tick', async () => {
    // A background tab's tick may come seconds late: kept within its share on each finished download, the player
    // waited for that tick with the room its writes had freed.
    const {client, finishWrites} = clientWithSlowDisk(40 * BYTES);
    client.player = {};
    const predownload = vi.spyOn(client.scheduler, 'predownloadFragments').mockReturnValue(false);
    client.scheduler.keepWithinMemoryBudget();
    expect(client.scheduler.memoryFull).toBe(true);
    finishWrites();
    await settle();
    expect(client.scheduler.memoryFull).toBe(false);
    expect(predownload).toHaveBeenCalled();
  });

  it('downloads ahead to the disk with a share smaller than the next seconds, which stay in RAM', async () => {
    const {client, manager, finishWrites} = clientWithSlowDisk(5 * BYTES);
    client.player = {};
    const predownload = vi.spyOn(client.scheduler, 'predownloadFragments').mockReturnValue(false);
    client.scheduler.keepWithinMemoryBudget();
    expect(client.scheduler.memoryFull).toBe(true);
    finishWrites();
    await settle();
    // Before: the first 10 s alone are over the share, so it was full for good.
    expect(manager.ramBytes()).toBeGreaterThan(5 * BYTES);
    expect(client.scheduler.memoryFull).toBe(false);
    expect(predownload).toHaveBeenCalled();
  });

  it('writes what was kept for good when the room ran out to disk, and deletes none of it', async () => {
    // updateHasDownloadSpace pins every downloaded fragment (GRANDFATHERED). The budget left
    // them out, and those held in RAM never left it: full for good.
    const {client, manager, fragments, finishWrites} = clientWithSlowDisk(40 * BYTES);
    for (const fragment of fragments) fragment.addReference(ReferenceTypes.GRANDFATHERED);
    client.scheduler.keepWithinMemoryBudget();
    expect(manager.spill).toHaveBeenCalledTimes(10);
    finishWrites();
    await settle();
    client.scheduler.keepWithinMemoryBudget();
    expect(client.scheduler.memoryFull).toBe(false);
    expect(manager.removeFile).not.toHaveBeenCalled();
    expect(fragments.every((fragment) => !fragment.canFree())).toBe(true);
  });

  it('lets go of what was kept for good when the disk is full, or RAM stays full for good', async () => {
    // A RAM share that shrank, beside a small disk quota, ends the room mid-video (updateHasDownloadSpace): every
    // downloaded fragment is pinned, and the disk takes none of them.
    const {client, manager, fragments} = clientWithSlowDisk(40 * BYTES);
    for (const fragment of fragments) fragment.addReference(ReferenceTypes.GRANDFATHERED);
    manager.spill = vi.fn(() => Promise.resolve(false));
    client.scheduler.keepWithinMemoryBudget();
    expect(client.scheduler.memoryFull).toBe(true);
    await settle();
    expect(manager.removeFile).toHaveBeenCalledTimes(10);
    client.scheduler.keepWithinMemoryBudget();
    expect(client.scheduler.memoryFull).toBe(false);

    // A save's hold stays, disk full or not.
    const saved = clientWithSlowDisk(40 * BYTES);
    for (const fragment of saved.fragments) {
      fragment.addReference(ReferenceTypes.GRANDFATHERED);
      fragment.addReference(ReferenceTypes.SAVER);
    }
    saved.manager.spill = vi.fn(() => Promise.resolve(false));
    saved.client.scheduler.keepWithinMemoryBudget();
    await settle();
    expect(saved.manager.removeFile).not.toHaveBeenCalled();
  });

  it('control: keeps a fragment a save holds in RAM', () => {
    const {client, manager, fragments} = clientWithSlowDisk(40 * BYTES);
    for (const fragment of fragments) fragment.addReference(ReferenceTypes.SAVER);
    client.scheduler.keepWithinMemoryBudget();
    expect(manager.spill).not.toHaveBeenCalled();
  });
});

describe('FastStreamClient, "Buffer behind" changed while a video plays', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('applies at once, not only from the next video', () => {
    vi.stubGlobal('document', {body: {dataset: {}}, getElementById: () => null});
    vi.stubGlobal('localStorage', {setItem: () => {}, getItem: () => null});
    vi.stubGlobal('sessionStorage', {setItem: () => {}, getItem: () => null});
    const client = makeClient();
    client.videoAnalyzer.disable = vi.fn();
    client.interfaceController.updateAutoNextIndicator = vi.fn();
    client.loadProgressData = vi.fn(async () => {});
    expect(client.state.bufferBehind).toBe(20);

    client.setOptions({bufferBehind: 120});
    expect(client.state.bufferBehind).toBe(120);
  });

  it('hands "Keep video on disk" to the download manager at once, on unless it is off', () => {
    // Only the buffer: watch progress and saving keep their storage.
    vi.stubGlobal('document', {body: {dataset: {}}, getElementById: () => null});
    vi.stubGlobal('localStorage', {setItem: () => {}, getItem: () => null});
    vi.stubGlobal('sessionStorage', {setItem: () => {}, getItem: () => null});
    const client = makeClient();
    client.videoAnalyzer.disable = vi.fn();
    client.interfaceController.updateAutoNextIndicator = vi.fn();
    client.loadProgressData = vi.fn(async () => {});

    client.setOptions({bufferToDisk: false});
    expect(client.options.bufferToDisk).toBe(false);
    expect(client.downloadManager.setBufferToDisk).toHaveBeenLastCalledWith(false);
    // Options saved before the switch existed have no value: on, as it was.
    client.setOptions({});
    expect(client.options.bufferToDisk).toBe(true);
    expect(client.downloadManager.setBufferToDisk).toHaveBeenLastCalledWith(true);
  });

  // An empty field is no limit (-1), 0 is none.
  it('takes an empty field as no limit, and 0 as none', () => {
    vi.stubGlobal('document', {body: {dataset: {}}, getElementById: () => null});
    vi.stubGlobal('localStorage', {setItem: () => {}, getItem: () => null});
    vi.stubGlobal('sessionStorage', {setItem: () => {}, getItem: () => null});
    const client = makeClient();
    client.videoAnalyzer.disable = vi.fn();
    client.interfaceController.updateAutoNextIndicator = vi.fn();
    client.loadProgressData = vi.fn(async () => {});

    client.setOptions({bufferAhead: -1, bufferBehind: -1});
    expect([client.options.bufferAhead, client.options.bufferBehind, client.state.bufferBehind]).toEqual([Infinity, Infinity, Infinity]);
    client.setOptions({bufferAhead: 0, bufferBehind: 0});
    expect([client.options.bufferAhead, client.options.bufferBehind, client.state.bufferBehind]).toEqual([0, 0, 0]);
  });
});

describe('FastStreamClient, the qualities a page\'s player offers its file in', () => {
  // a film site's hoster: one MP4 per quality (page-qualities.js lists them). The quality
  // menu offers them; the player's own levels, which the analyzers and downloads go by, stay.
  const QUALITIES = [
    {url: 'https://h.test/1_360p.mp4/', label: '360p', height: 360},
    {url: 'https://h.test/1_720p.mp4/', label: '720p', height: 720},
    {url: 'https://h.test/1.mp4/', label: '1080p', height: 1080},
  ];

  /**
   * A client playing one of the page's files.
   * @param {string} url - The one playing.
   * @return {Promise<{client: FastStreamClient, player: FakePlayer}>}
   */
  async function playing(url) {
    const client = makeClient();
    client.recoveries = {url: null, times: []};
    const player = await setSource(client, makeSource(url, {qualities: QUALITIES}), (made) => {
      made.duration = 7200;
      made.getVideoLevels = () => new Map([['0:0', {id: '0:0', width: 1920, height: 816}]]);
      made.getCurrentVideoLevelID = () => '0:0';
      made.video.videoWidth = 1920;
      made.video.videoHeight = 816;
    });
    return {client, player};
  }

  it('offers none of them where the player could not be set up: a pick there would play nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = makeClient();
    const levels = [];
    client.interfaceController.updateQualityLevels = vi.fn(() => levels.push(client.getMenuVideoLevels().size));
    client.playerLoader.createPlayer = vi.fn(async () => {
      throw new Error('no player');
    });
    await client.setSource(makeSource(QUALITIES[2].url, {qualities: QUALITIES}));
    await settle();
    expect(client.interfaceController.failedToLoad).toHaveBeenCalled();
    expect(client.player).toBe(null);
    expect(levels.at(-1)).toBe(0);
  });

  it('offers them in the menu, the one playing with its own size', async () => {
    const {client} = await playing(QUALITIES[2].url);
    const levels = Array.from(client.getMenuVideoLevels().values());
    expect(levels.map((level) => [level.id, level.label, level.width, level.height])).toEqual([
      ['page-quality:0', '360p', 0, 360],
      ['page-quality:1', '720p', 0, 720],
      ['page-quality:2', '1080p', 1920, 816],
    ]);
    expect(client.getMenuVideoLevelID()).toBe('page-quality:2');
    // The player's own.
    expect(Array.from(client.getVideoLevels().keys())).toEqual(['0:0']);
    expect(client.getCurrentVideoLevelID()).toBe('0:0');
  });

  it('leaves the menu to a player with qualities of its own', async () => {
    const {client, player} = await playing(QUALITIES[2].url);
    player.getVideoLevels = () => new Map([['a', {id: 'a'}], ['b', {id: 'b'}]]);
    expect(Array.from(client.getMenuVideoLevels().keys())).toEqual(['a', 'b']);
  });

  it('plays the one picked in the menu from where it was, on playing as it played', async () => {
    const {client, player} = await playing(QUALITIES[2].url);
    player._currentTime = 600.7;
    player.paused = false;
    let made = null;
    client.playerLoader.createPlayer = vi.fn(async () => {
      made = new FakePlayer(null);
      made.duration = 7200;
      return made;
    });
    const plays = [];
    client.play = vi.fn(async () => {
      plays.push(client.player.currentTime);
    });

    client.setCurrentVideoLevelID('page-quality:1');
    await client.sourceChange;
    await settle();

    expect(client.source.url).toBe(QUALITIES[1].url);
    expect(client.source.qualities.map((entry) => entry.url)).toEqual(QUALITIES.map((entry) => entry.url));
    expect(made.seeks).toContain(600);
    expect(plays).toEqual([600]);
    expect(client.getMenuVideoLevelID()).toBe('page-quality:1');
  });

  it.each([
    ['https://h.test:443/other.mp4', true],
    ['http://h.test/other.mp4', false],
    ['https://alias.test/other.mp4', false],
  ])('scopes login headers when playing %s', async (url, sameSite) => {
    const {client} = await playing(QUALITIES[2].url);
    client.source.headers = {cookie: 'test=1', authorization: 'test', referer: 'https://h.test/'};
    client.source.qualities[0].url = url;

    client.setCurrentVideoLevelID('page-quality:0');
    await client.sourceChange;

    expect(client.source.url).toBe(url);
    expect(client.source.headers).toEqual(sameSite ?
      {cookie: 'test=1', authorization: 'test', referer: 'https://h.test/'} : {referer: 'https://h.test/'});
  });

  it('does nothing for the one playing', async () => {
    const {client} = await playing(QUALITIES[2].url);
    const setSource = vi.spyOn(client, 'setSource');
    client.setCurrentVideoLevelID('page-quality:2');
    expect(setSource).not.toHaveBeenCalled();
  });
});

describe('FastStreamClient, the qualities only the page player\'s menu offers', () => {
  // A hoster that makes a file only of the quality picked in its menu (page-quality-control.js reads and clicks it).
  const PLAYING = 'https://h.test/v/360.mp4';
  const CHOICES = [
    {label: 'Auto', height: 0, auto: true, selected: false},
    {label: '360p', height: 360, auto: false, selected: false},
    {label: '480p', height: 480, auto: false, selected: false},
    {label: '1080p', height: 1080, auto: false, selected: false},
  ];

  /**
   * A client in a page, playing the page's file, the page answering as `answers` says.
   * @param {{probe?: *, select?: function(Object): *}} answers
   * @param {Object} [options]
   * @return {Promise<{client: FastStreamClient, player: FakePlayer, asked: function(string): Object[]}>}
   */
  async function inPage(answers, options = {}) {
    const client = makeClient(options);
    client.recoveries = {url: null, times: []};
    client.page = {tabId: 3, frameId: 7};
    chrome.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === MessageTypes.PAGE_QUALITY_PROBE) return answers.probe ?? null;
      if (message.type === MessageTypes.PAGE_QUALITY_SELECT) return answers.select ? answers.select(message) : null;
      return undefined;
    });
    const source = makeSource(PLAYING, {
      mode: 'accelerated_mp4',
      pageFrameId: 7,
      qualities: null,
      pageQualitiesProbed: false,
      setQualities(list) {
        this.qualities = list;
      },
    });
    const player = await setSource(client, source, (made) => {
      made.video.videoWidth = 640;
      made.video.videoHeight = 360;
    });
    client.playerLoader.createPlayer = vi.fn(async () => {
      const made = new FakePlayer(null);
      made.video.videoWidth = 1920;
      made.video.videoHeight = 1080;
      return made;
    });
    const asked = (type) => chrome.runtime.sendMessage.mock.calls.map(([message]) => message).filter((message) => message.type === type);
    return {client, player, asked};
  }

  it('lists them, then plays the highest through the page', async () => {
    const {client, asked} = await inPage({
      probe: {id: 4, choices: CHOICES},
      select: (message) => (message.index === 3 ? {url: 'https://h.test/v/1080.mp4', width: 1920, height: 1080, changed: true} : null),
    });
    client.probePageQualities();
    await settle();
    await client.sourceChange;
    await settle();

    expect(asked(MessageTypes.PAGE_QUALITY_PROBE)).toEqual([{type: MessageTypes.PAGE_QUALITY_PROBE, frameId: 7, url: PLAYING}]);
    expect(asked(MessageTypes.PAGE_QUALITY_SELECT)).toEqual([{type: MessageTypes.PAGE_QUALITY_SELECT, frameId: 7, id: 4, index: 3}]);
    expect(client.source.url).toBe('https://h.test/v/1080.mp4');
    expect(client.source.qualities.map((entry) => [entry.label, entry.url])).toEqual([
      ['360p', PLAYING],
      ['480p', null],
      ['1080p', 'https://h.test/v/1080.mp4'],
    ]);
    expect(client.getMenuVideoLevelID()).toBe('page-quality:2');
  });

  it('stays on the file playing when the higher label is a file no bigger', async () => {
    const {client} = await inPage({
      probe: {id: 4, choices: CHOICES},
      select: () => ({url: 'https://h.test/v/other.mp4', width: 640, height: 360, changed: true}),
    });
    const setSource = vi.spyOn(client, 'setSource');
    client.probePageQualities();
    await settle();

    expect(setSource).not.toHaveBeenCalled();
    expect(client.source.url).toBe(PLAYING);
    // Known now: picked by hand, it plays.
    expect(client.source.qualities[2].url).toBe('https://h.test/v/other.mp4');
  });

  it('plays no file the page switched to on another host', async () => {
    const {client} = await inPage({
      probe: {id: 4, choices: CHOICES},
      select: () => ({url: 'https://elsewhere.test/1080.mp4', width: 1920, height: 1080, changed: true}),
    });
    const setSource = vi.spyOn(client, 'setSource');
    client.probePageQualities();
    await settle();

    expect(setSource).not.toHaveBeenCalled();
    expect(client.source.qualities[2].url).toBeNull();
  });

  it('switches the page first for a quality picked in the menu', async () => {
    const {client, asked} = await inPage({
      probe: {id: 4, choices: CHOICES.map((choice) => ({...choice, selected: choice.label === '360p'}))},
      select: (message) => (message.index === 2 ? {url: 'https://h.test/v/480.mp4', width: 854, height: 480, changed: true} : null),
    }, {defaultQuality: '360p'});
    client.probePageQualities();
    await settle();
    expect(asked(MessageTypes.PAGE_QUALITY_SELECT)).toEqual([]);

    client.setCurrentVideoLevelID('page-quality:1');
    await settle();
    await client.sourceChange;
    await settle();

    expect(asked(MessageTypes.PAGE_QUALITY_SELECT)).toEqual([{type: MessageTypes.PAGE_QUALITY_SELECT, frameId: 7, id: 4, index: 2}]);
    expect(client.source.url).toBe('https://h.test/v/480.mp4');
  });

  it('says that the page switches for a pick by hand, and when it did not', async () => {
    const {client} = await inPage({
      probe: {id: 4, choices: CHOICES.map((choice) => ({...choice, selected: choice.label === '360p'}))},
      select: () => ({changed: false, error: 'menu: list'}),
    }, {defaultQuality: '360p'});
    client.probePageQualities();
    await settle();
    const said = () => client.interfaceController.setStatusMessage.mock.calls.map(([, message, type]) => [message === null ? null : 'text', type]);
    expect(said()).toEqual([]);

    client.setCurrentVideoLevelID('page-quality:2');
    await settle();

    expect(said()).toEqual([['text', 'info'], ['text', 'warning']]);
    expect(client.source.url).toBe(PLAYING);
  });

  it('makes a pick by hand during an automatic switch once that one is done, instead of it', async () => {
    let autoDone;
    const {client, asked} = await inPage({
      probe: {id: 4, choices: CHOICES},
      select: (message) => (message.index === 3 ?
        new Promise((resolve) => {
          autoDone = () => resolve({url: 'https://h.test/v/1080.mp4', width: 1920, height: 1080, changed: true});
        }) :
        {url: 'https://h.test/v/480.mp4', width: 854, height: 480, changed: true}),
    });
    client.probePageQualities();
    await settle();
    expect(asked(MessageTypes.PAGE_QUALITY_SELECT).map((message) => message.index)).toEqual([3]);

    client.setCurrentVideoLevelID('page-quality:1');
    await settle();
    autoDone();
    await settle();
    await client.sourceChange;
    await settle();

    expect(asked(MessageTypes.PAGE_QUALITY_SELECT).map((message) => message.index)).toEqual([3, 2]);
    expect(client.source.url).toBe('https://h.test/v/480.mp4');
    expect(client.source.qualities[2].url).toBe('https://h.test/v/1080.mp4');
  });

  it('keeps the file playing when it is picked during an automatic switch', async () => {
    let autoDone;
    const {client} = await inPage({
      probe: {id: 4, choices: CHOICES},
      select: () => new Promise((resolve) => {
        autoDone = () => resolve({url: 'https://h.test/v/1080.mp4', width: 1920, height: 1080, changed: true});
      }),
    });
    client.probePageQualities();
    await settle();
    const setSource = vi.spyOn(client, 'setSource');

    client.setCurrentVideoLevelID('page-quality:0');
    autoDone();
    await settle();

    expect(setSource).not.toHaveBeenCalled();
    expect(client.source.url).toBe(PLAYING);
    expect(client.source.qualities[2].url).toBe('https://h.test/v/1080.mp4');
  });

  it('asks once', async () => {
    const {client, asked} = await inPage({probe: null});
    client.probePageQualities();
    client.probePageQualities();
    await settle();
    expect(asked(MessageTypes.PAGE_QUALITY_PROBE)).toHaveLength(1);
  });

  it('does not ask for a stream with levels of its own, a live one or one from no page', async () => {
    const levels = await inPage({probe: null});
    levels.player.getVideoLevels = () => new Map([['a', {id: 'a'}], ['b', {id: 'b'}]]);
    levels.client.probePageQualities();
    const live = await inPage({probe: null});
    live.player.duration = Infinity;
    live.client.probePageQualities();
    const noPage = await inPage({probe: null});
    noPage.client.page = null;
    noPage.client.probePageQualities();
    await settle();
    for (const {asked} of [levels, live, noPage]) {
      expect(asked(MessageTypes.PAGE_QUALITY_PROBE)).toEqual([]);
    }
  });
});

describe('FastStreamClient, the page\'s qualities with a query of their own', () => {
  it('knows which plays after a switch, though the time came and went in the query', async () => {
    // Taking faststream-timestamp off a URL keeps its query as written ("a b", not "a+b").
    const qualities = [
      {url: 'https://h.test/v?q=360&t=a%20b', label: '360p', height: 360},
      {url: 'https://h.test/v?q=720&t=a%20b', label: '720p', height: 720},
    ];
    const client = makeClient();
    client.recoveries = {url: null, times: []};
    const player = await setSource(client, makeSource(qualities[1].url, {qualities}), (made) => {
      made.duration = 7200;
    });
    player._currentTime = 30;
    client.playerLoader.createPlayer = vi.fn(async () => {
      const made = new FakePlayer(null);
      made.duration = 7200;
      return made;
    });
    client.play = vi.fn(async () => {});

    client.setCurrentVideoLevelID('page-quality:0');
    await client.sourceChange;
    await settle();

    // The time comes and goes without the query written anew (URLUtils.withTimestamp): the
    // file played is the entry's, byte for byte.
    expect(client.source.url).toBe(qualities[0].url);
    expect(client.getMenuVideoLevelID()).toBe('page-quality:0');
    expect(client.getMenuVideoLevels().size).toBe(2);
  });
});

describe('FastStreamClient, the seek preview\'s player', () => {
  it('is destroyed when building it fails', async () => {
    // Nothing else held it: its video and its loader, which may go on fetching, lived on for
    // the page's life, one for each failed build.
    const client = makeClient({previewEnabled: true});
    const preview = {
      setup: vi.fn(async () => {}),
      setSource: vi.fn(async () => {
        throw new Error('level load failed');
      }),
      destroy: vi.fn(),
    };
    client.player = {getSource: () => ({mode: 'hls', url: 'https://cdn.test/x.m3u8'})};
    client.playerLoader.createPlayer = vi.fn(async () => preview);
    client.bindPreviewPlayer = vi.fn();
    await expect(client.buildPreviewPlayer()).rejects.toThrow('level load failed');
    expect(preview.destroy).toHaveBeenCalledTimes(1);
    expect(client.previewPlayer).toBeNull();
  });

  /** A preview player: an emitter whose contexts can be counted. */
  const previewOf = (setSource) => Object.assign(new EventEmitter(), {
    setup: async () => {},
    setSource,
    destroy: vi.fn(),
    getVideo: () => ({}),
  });

  it('keeps its listeners only on a build that is shown', async () => {
    // A build for a replaced video lets go of its context: only the shown preview's stays.
    const client = makeClient({previewEnabled: true});
    let playing = {mode: 'hls', url: 'https://cdn.test/a.m3u8'};
    client.player = {getSource: () => playing};
    const stale = previewOf(async () => {
      playing = {mode: 'hls', url: 'https://cdn.test/b.m3u8'};
    });
    client.playerLoader.createPlayer = vi.fn(async () => stale);
    await client.buildPreviewPlayer();
    expect(stale.destroy).toHaveBeenCalledTimes(1);
    expect(stale.contexts).toHaveLength(1);
    expect(client.previewContext).toBeNull();

    const shown = previewOf(async () => {});
    client.playerLoader.createPlayer = vi.fn(async () => shown);
    client.interfaceController.addPreviewVideo = vi.fn();
    client.updateVideoTransform = vi.fn();
    await client.buildPreviewPlayer();
    expect(client.previewPlayer).toBe(shown);
    expect(shown.contexts).toContain(client.previewContext);
  });

  it('lets the shown preview be when another one fails', () => {
    const client = makeClient({previewEnabled: true});
    client.interfaceController.resetPreviewVideo = vi.fn();
    client.setupPreviewPlayer = vi.fn(async () => {});
    const shown = previewOf(async () => {});
    client.previewPlayer = shown;
    client.previewContext = client.bindPreviewPlayer(shown);
    const stale = previewOf(async () => {});
    client.bindPreviewPlayer(stale);
    stale.emit(DefaultPlayerEvents.ERROR, new Error('the old video\'s level failed'));
    expect(shown.destroy).not.toHaveBeenCalled();
    expect(client.previewPlayer).toBe(shown);
    expect(client.setupPreviewPlayer).not.toHaveBeenCalled();

    // Its own error lets go of it and of its listeners, and builds it again.
    shown.emit(DefaultPlayerEvents.ERROR, new Error('segment expired'));
    expect(shown.destroy).toHaveBeenCalledTimes(1);
    expect(shown.contexts).toHaveLength(1);
    expect(client.previewContext).toBeNull();
    expect(client.setupPreviewPlayer).toHaveBeenCalledTimes(1);
  });

  it('lets go of its listeners when the preview is switched off', () => {
    // switched on again, the old context is destroyed
    vi.stubGlobal('document', {body: {dataset: {}}, getElementById: () => null});
    vi.stubGlobal('localStorage', {setItem: () => {}, getItem: () => null});
    vi.stubGlobal('sessionStorage', {setItem: () => {}, getItem: () => null});
    try {
      const client = makeClient({previewEnabled: true});
      client.videoAnalyzer.disable = vi.fn();
      client.interfaceController.updateAutoNextIndicator = vi.fn();
      client.interfaceController.resetPreviewVideo = vi.fn();
      client.loadProgressData = vi.fn(async () => {});
      const shown = previewOf(async () => {});
      client.previewPlayer = shown;
      client.previewContext = client.bindPreviewPlayer(shown);
      client.setOptions({previewEnabled: false});
      expect(shown.destroy).toHaveBeenCalledTimes(1);
      // Its main context stays.
      expect(shown.contexts).toHaveLength(1);
      expect(client.previewContext).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('FastStreamClient, a player that fails to set up', () => {
  it('is destroyed, and is not left as the player', async () => {
    // A load that ends in an error leaves no player in client.player, ticked by the main loop.
    const client = makeClient();
    let made = null;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = await setSource(client, makeSource('https://cdn.test/x.m3u8'), (player) => {
      made = player;
      player.setup = vi.fn(async () => {
        throw new Error('no MediaSource');
      });
      vi.spyOn(player, 'destroy');
    });
    expect(failing).toBe(made);
    expect(made.destroy).toHaveBeenCalledTimes(1);
    expect(client.player).toBeNull();
  });

  it('leaves no listeners and no wait for a picture when it could not take the source', async () => {
    vi.useFakeTimers();
    try {
      const client = makeClient();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const made = await setSource(client, makeSource('https://cdn.test/z.m3u8'), (player) => {
        player.setSource = vi.fn(async () => {
          throw new Error('no level');
        });
      });
      expect(client.player).toBeNull();
      expect(client.context).toBeNull();
      expect(made.contexts).toHaveLength(1);
      expect(client.initPromise).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not destroyed once it has taken the source', async () => {
    const client = makeClient();
    const player = await setSource(client, makeSource('https://cdn.test/y.m3u8'), (made) => {
      vi.spyOn(made, 'destroy');
    });
    expect(player.destroy).not.toHaveBeenCalled();
    expect(client.player).toBe(player);
  });
});

describe('FastStreamClient, a seek preview that keeps failing', () => {
  /**
   * A client whose seek preview is bound, with its rebuild counted.
   * @return {{client: Object, context: EventEmitter}}
   */
  function previewFailing() {
    const client = makeClient({previewEnabled: true});
    client.interfaceController.resetPreviewVideo = vi.fn();
    const context = new EventEmitter();
    // A preview that was built, and is built again the same way after each error.
    const preview = {createContext: () => context, destroy() {}};
    client.previewPlayer = preview;
    client.setupPreviewPlayer = vi.fn(async () => {
      client.previewPlayer = preview;
    });
    client.bindPreviewPlayer(preview);
    return {client, context, preview};
  }

  it('is built again at most three times in two minutes', () => {
    // A preview that fails each time is rebuilt at a capped rate, as the main player.
    vi.useFakeTimers();
    try {
      const {client, context, preview} = previewFailing();
      // Each error from a preview that was built (one still being built is its build's).
      const fail = () => {
        client.previewPlayer = preview;
        context.emit(DefaultPlayerEvents.ERROR, new Error('preview failed'));
      };
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(2000);
        fail();
      }
      expect(client.setupPreviewPlayer).toHaveBeenCalledTimes(3);
      // ... and again once those two minutes are over, as recoverPlayer is.
      vi.advanceTimersByTime(120000);
      fail();
      expect(client.setupPreviewPlayer).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is built again after each of a long video\'s rare errors', () => {
    // the cap is per window of time, not for the whole video
    vi.useFakeTimers();
    try {
      const {client, context} = previewFailing();
      for (let i = 0; i < 6; i++) {
        vi.advanceTimersByTime(10 * 60000);
        context.emit(DefaultPlayerEvents.ERROR, new Error('segment expired'));
      }
      expect(client.setupPreviewPlayer).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A source's headers hold the page's Cookie and Authorization, and a console shown to
// someone (a screenshot, a bug report) handed the session on with them.
describe('addSource', () => {
  it('logs the source without its headers', async () => {
    const client = makeClient();
    client.sourcesBrowser = {addSource: (s) => s, updateSources() {}};
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const source = {url: 'https://cdn.example/a.m3u8', mode: 'hls', headers: {Cookie: 'session=SECRET'}};
    source.copy = () => source;
    try {
      await client.addSource(source);
      expect(log).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET');
    } finally {
      log.mockRestore();
    }
  });
});

describe('tryNextSource', () => {
  it('logs the next stream without its headers', () => {
    // It logged the whole source, the page's Cookie in its headers.
    const client = makeClient();
    client.sourcesBrowser = {updateSources() {}};
    client.setSource = vi.fn(async () => {});
    const next = {url: 'https://cdn.example/b.m3u8', mode: 'hls', headers: {Cookie: 'session=SECRET'}};
    client.fallbacks = {request: client.sourceRequests, sources: [next]};
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(client.tryNextSource()).toBe(true);
      expect(warn).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('FastStreamClient, the media overlay\'s picture', () => {
  // A frame of the video at once, and one ARTWORK_AFTER_S in, past a black start (takeArtwork).

  /**
   * A client whose video is at `time`, with the overlay's keys stood in for.
   * @param {number} duration
   * @return {{client: FastStreamClient, at: (time: number) => void, setArtwork: Function}}
   */
  function overlay(duration = 60) {
    const client = makeClient();
    const player = new FakePlayer(makeSource('http://127.0.0.1/a.mp4'));
    player.duration = duration;
    Object.assign(player.video, {readyState: 2, currentTime: 0});
    client.player = player;
    client.artworkTaken = false;
    client.artworkAt = null;
    const setArtwork = vi.fn();
    client.interfaceController.toolManager = {mediaKeys: {setArtwork}};
    return {
      client,
      setArtwork,
      at: (time) => {
        player.video.currentTime = time;
        client.takeArtwork();
      },
    };
  }

  it('takes the first frame, and one 5 s in, then no more', () => {
    const {at, setArtwork} = overlay();
    at(0);
    at(1);
    at(4.9);
    expect(setArtwork).toHaveBeenCalledTimes(1);
    at(5.2);
    expect(setArtwork).toHaveBeenCalledTimes(2);
    at(30);
    expect(setArtwork).toHaveBeenCalledTimes(2);
  });

  it('takes the second halfway into a video shorter than 10 s', () => {
    // A 3 s video never got its frame 5 s in: the black first one stayed.
    const {at, setArtwork} = overlay(3);
    at(0);
    at(1.4);
    expect(setArtwork).toHaveBeenCalledTimes(1);
    at(1.6);
    expect(setArtwork).toHaveBeenCalledTimes(2);
  });

  it('waits again after a loop back to the start, not taking its first frame as the last', () => {
    const {at, setArtwork} = overlay();
    at(55);
    at(0.2);
    expect(setArtwork).toHaveBeenCalledTimes(1);
    at(5.3);
    expect(setArtwork).toHaveBeenCalledTimes(2);
  });

  it('waits 5 s into a live stream, which has no length', () => {
    const {at, setArtwork} = overlay(Infinity);
    at(100);
    at(102);
    expect(setArtwork).toHaveBeenCalledTimes(1);
    at(105.5);
    expect(setArtwork).toHaveBeenCalledTimes(2);
  });
});

describe('FastStreamClient, frames this computer drops', () => {
  // A quality that drops frames steps down, and the player says so each time.
  const LEVELS = [
    {id: '1080', height: 1080, width: 1920, bitrate: 5e6},
    {id: '720', height: 720, width: 1280, bitrate: 2.5e6},
  ];

  /**
   * A client playing the 1080p version of a two-version stream, whose video reports the
   * frames counted so far.
   * @param {Object} [options]
   * @return {{client: FastStreamClient, player: FakePlayer, counts: {total: number, dropped: number}}}
   */
  function playing(options = {}) {
    const client = makeClient({lowerOnDroppedFrames: true, ...options});
    const player = new FakePlayer(makeSource('http://127.0.0.1/a.m3u8'));
    const counts = {total: 0, dropped: 0};
    Object.assign(player.video, {
      paused: false,
      seeking: false,
      readyState: 4,
      getVideoPlaybackQuality: () => ({totalVideoFrames: counts.total, droppedVideoFrames: counts.dropped}),
    });
    player.getVideoLevels = () => new Map(LEVELS.map((level) => [level.id, level]));
    player.videoLevel = '1080';
    player.setCurrentVideoLevelID = vi.fn((id) => {
      player.videoLevel = id;
    });
    client.player = player;
    client.droppedFrameWatch = new DroppedFrameWatch();
    client.droppedSampledAt = 0;
    return {client, player, counts};
  }

  /**
   * Plays `seconds` at 30 frames a second, of which a share is dropped, with the client's
   * time updates four times a second.
   */
  function play({client, counts}, seconds, dropRatio = 0.3) {
    for (let i = 0; i < seconds * 4; i++) {
      vi.advanceTimersByTime(250);
      counts.total += 7.5;
      counts.dropped += 7.5 * dropRatio;
      client.watchDroppedFrames();
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(1_000_000);
    vi.stubGlobal('document', {visibilityState: 'visible'});
  });

  it('steps down a quality and says so, naming the version to choose again', () => {
    const playback = playing();
    const message = vi.spyOn(Localize, 'getMessage');
    play(playback, 20);
    expect(playback.player.setCurrentVideoLevelID).toHaveBeenCalledTimes(1);
    expect(playback.player.setCurrentVideoLevelID).toHaveBeenCalledWith('720');
    expect(message).toHaveBeenCalledWith('player_quality_lowered', ['720p', '30', '1080p']);
    expect(playback.client.interfaceController.setStatusMessage)
        .toHaveBeenCalledWith('quality', 'player_quality_lowered', 'warning', 15000);
  });

  it('keeps the version a computer shows well enough', () => {
    const playback = playing();
    play(playback, 60, 0.1);
    expect(playback.player.setCurrentVideoLevelID).not.toHaveBeenCalled();
    expect(playback.client.interfaceController.setStatusMessage).not.toHaveBeenCalled();
  });

  it('does nothing with the setting off', () => {
    const playback = playing({lowerOnDroppedFrames: false});
    play(playback, 60);
    expect(playback.player.setCurrentVideoLevelID).not.toHaveBeenCalled();
  });

  it('does not count a fast speed, which drops frames by design', () => {
    const playback = playing();
    playback.player.playbackRate = 2;
    play(playback, 60);
    expect(playback.player.setCurrentVideoLevelID).not.toHaveBeenCalled();
  });

  it('does not count a hidden tab, which shows no frames', () => {
    const playback = playing();
    vi.stubGlobal('document', {visibilityState: 'hidden'});
    play(playback, 60);
    expect(playback.player.setCurrentVideoLevelID).not.toHaveBeenCalled();
  });

  it('counts a hidden tab whose video plays in picture-in-picture', () => {
    const playback = playing();
    vi.stubGlobal('document', {visibilityState: 'hidden'});
    playback.client.interfaceController.isInPip = () => true;
    play(playback, 20);
    expect(playback.player.setCurrentVideoLevelID).toHaveBeenCalledWith('720');
  });

  it('starts the stretch again at a seek, a change of speed and a stall', async () => {
    // Firefox's counts run on through them: one between two samples would be counted.
    const client = makeClient();
    const player = await setSource(client, makeSource('http://127.0.0.1/a.m3u8'));
    const interrupt = vi.spyOn(client.droppedFrameWatch, 'interrupt');
    for (const event of [
      DefaultPlayerEvents.SEEKING,
      DefaultPlayerEvents.SEEKED,
      DefaultPlayerEvents.RATECHANGE,
      DefaultPlayerEvents.WAITING,
      DefaultPlayerEvents.PLAYING,
    ]) {
      interrupt.mockClear();
      player.emit(event);
      expect(interrupt, event).toHaveBeenCalledTimes(1);
    }
  });

  it('does not count a paused or a seeking video', () => {
    const paused = playing();
    paused.player.video.paused = true;
    play(paused, 60);
    expect(paused.player.setCurrentVideoLevelID).not.toHaveBeenCalled();
    const seeking = playing();
    seeking.player.video.seeking = true;
    play(seeking, 60);
    expect(seeking.player.setCurrentVideoLevelID).not.toHaveBeenCalled();
  });

  it('says nothing and changes nothing with no lower version', () => {
    const playback = playing();
    playback.player.videoLevel = '720';
    play(playback, 60);
    expect(playback.player.setCurrentVideoLevelID).not.toHaveBeenCalled();
    expect(playback.client.interfaceController.setStatusMessage).not.toHaveBeenCalled();
  });

  it('leaves a version the user chose by hand, however many frames it drops', () => {
    const playback = playing();
    playback.client.droppedFrameWatch.userChose('1080');
    play(playback, 60);
    expect(playback.player.setCurrentVideoLevelID).not.toHaveBeenCalled();
  });

  it('keeps a version picked by hand when the player plays another of the page\'s files', async () => {
    // a page quality played in a rebuilt player keeps the pick
    const playback = playing();
    const {client} = playback;
    client.source = makeSource('http://127.0.0.1/720.mp4', {qualities: [
      {url: 'http://127.0.0.1/360.mp4', height: 360},
      {url: 'http://127.0.0.1/720.mp4', height: 720},
    ]});
    client.setSource = vi.fn(async () => {});
    client.playPageQuality(0);
    await settle();
    expect(client.setSource).toHaveBeenCalledTimes(1);
    expect(client.setSource.mock.calls[0][2]).toMatchObject({keepChoice: true});
  });

  it('keeps the version picked by hand over the reset of a source set with keepChoice', async () => {
    const client = makeClient();
    client.droppedFrameWatch.userChose('page-quality:0');
    await setSourceStarting(client, makeSource('http://127.0.0.1/360.mp4'), {keepChoice: true});
    expect(client.droppedFrameWatch.chosen).toBe('page-quality:0');
    await setSourceStarting(client, makeSource('http://127.0.0.1/other.mp4'), {});
    expect(client.droppedFrameWatch.chosen).toBe(null);
  });

  it('keeps the sounds added to the video over a rebuild or another version of it, not for the next video', async () => {
    const client = makeClient();
    const clear = vi.spyOn(client.addedSounds, 'clear');
    await setSourceStarting(client, makeSource('http://127.0.0.1/360.mp4'), {keepChoice: true});
    await setSourceStarting(client, makeSource('http://127.0.0.1/360.mp4'), {rebuild: true});
    expect(clear).not.toHaveBeenCalled();
    await setSourceStarting(client, makeSource('http://127.0.0.1/next-episode.mp4'), {});
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('starts over with the next video', async () => {
    const playback = playing();
    playback.client.droppedFrameWatch.userChose('1080');
    await playback.client.resetPlayer();
    playback.client.player = playback.player;
    play(playback, 20);
    expect(playback.player.setCurrentVideoLevelID).toHaveBeenCalledWith('720');
  });
});

describe('FastStreamClient, a link the server refuses', () => {
  // vidmoly's shape: a signature that ends in '=', which the server refuses written as %3D.
  const OLD = 'https://prx-1.vmget.online/hls2/v_,n,.urlset/master.m3u8?t=old+sig/1=&s=1793113399&e=43200';
  const NEW = 'https://prx-1.vmget.online/hls2/v_,n,.urlset/master.m3u8?t=new+sig/2=&s=1793116532&e=43200';
  const asked = () => chrome.runtime.sendMessage.mock.calls
      .filter(([message]) => message.type === MessageTypes.REQUEST_FRESH_LINK);
  // makeClient sets none of the constructor's state for this.
  const withRenewals = (client) => {
    client.linkRenewals = {identifier: null, times: [], asking: false};
    return client;
  };
  const recordPlays = (client) => {
    const plays = [];
    client.play = vi.fn(async () => {
      plays.push(client.player.currentTime);
    });
    return plays;
  };

  it('gets the link anew from its page, and plays on with it at its time', async () => {
    // A hoster's link that runs out (and Back's cached old one) is renewed, not a spinner.
    const client = withRenewals(makeClient());
    client.downloadManager.keepStorageOnce = vi.fn();
    client.downloadManager.relink = vi.fn();
    const first = await setSource(client, makeSource(OLD), (made) => {
      made.duration = 1440;
    });
    client.playedSource = client.source;
    first._currentTime = 300.6;
    first.paused = false;
    let made = null;
    client.playerLoader.createPlayer = vi.fn(async () => {
      made = new FakePlayer(null);
      made.duration = 1440;
      made.video.readyState = 0;
      return made;
    });
    chrome.runtime.sendMessage.mockImplementation(async (message) =>
      (message.type === MessageTypes.REQUEST_FRESH_LINK ? NEW : undefined));
    const plays = recordPlays(client);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // A burst of refused segments asks once.
    client.linkRefused(403, OLD + '&seg=40');
    client.linkRefused(403, OLD + '&seg=41');
    await settle();
    await client.sourceChange;
    await settle();

    expect(asked()).toEqual([[{type: MessageTypes.REQUEST_FRESH_LINK, url: OLD}]]);
    // Byte for byte: the time came and went without the query written anew.
    expect(client.source.url).toBe(NEW);
    // The old link's downloads are kept, and found under the new link (DownloadManager.relink):
    // kept by their URL alone, the new player asked for every one again.
    expect(client.downloadManager.keepStorageOnce).toHaveBeenCalledTimes(1);
    expect(client.downloadManager.relink).toHaveBeenCalledExactlyOnceWith(OLD, NEW);
    made.video.readyState = 1;
    made.emit(DefaultPlayerEvents.LOADEDMETADATA);
    await settle();
    expect(made.seeks).toContain(300);
    expect(plays).toEqual([300]);
  });

  it('checks inherited headers against the original source before accepting a new URL', async () => {
    const client = withRenewals(makeClient());
    const headers = {cookie: 'session=test', authorization: 'Bearer test', referer: 'https://page.test/'};
    const source = makeSource(OLD, {headers});
    await setSource(client, source);
    const set = vi.spyOn(client, 'setSource').mockResolvedValue(undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The real background excludes a different host. Check the player's header policy independently.
    const otherSite = 'https://other.test/v.m3u8?sig=new';
    chrome.runtime.sendMessage.mockResolvedValueOnce(otherSite).mockResolvedValueOnce(NEW);
    expect(await client.renewSourceLink(403)).toBe(true);
    expect(set.mock.calls[0][0].url).toBe(otherSite);
    expect(set.mock.calls[0][0].headers).toEqual({referer: headers.referer});

    expect(await client.renewSourceLink(403)).toBe(true);
    expect(set.mock.calls[1][0]).toMatchObject({url: NEW, headers});
    expect(source.headers).toEqual({cookie: 'session=test', authorization: 'Bearer test', referer: 'https://page.test/'});
  });

  it('keeps the place and the wish to play when the new link is refused before it showed anything', async () => {
    const client = withRenewals(makeClient());
    const first = await setSource(client, makeSource(OLD), (made) => {
      made.duration = 1440;
    });
    client.playedSource = client.source;
    first._currentTime = 300;
    first.paused = false;
    client.state.playing = true;
    const set = vi.spyOn(client, 'setSource').mockImplementation(async (source) => {
      // The new player: at 0, paused, its time not applied yet.
      client.source = source;
      client.startTime = Number(/=(\d+)$/.exec(source.url)?.[1]);
      first._currentTime = 0;
      first.paused = true;
      client.state.playing = false;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    chrome.runtime.sendMessage.mockResolvedValueOnce(NEW).mockResolvedValueOnce(NEW + '1').mockResolvedValueOnce(NEW + '2');
    expect(await client.renewSourceLink('HTTP 403')).toBe(true);
    client.source.identifier = client.linkRenewals.identifier;
    expect(await client.renewSourceLink('HTTP 403')).toBe(true);
    expect(set.mock.calls.map(([source, , options]) => [/=300$/.test(source.url), options.play])).toEqual([[true, true], [true, true]]);
    // The user sought meanwhile: there, not where it was before.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 400000);
    first._currentTime = 600;
    client.source.identifier = client.linkRenewals.identifier;
    expect(await client.renewSourceLink('HTTP 403')).toBe(true);
    expect(set.mock.calls[2][0].url).toMatch(/=600$/);
  });

  it('keeps the time a source was to start at when its link is refused before it loaded', async () => {
    const client = withRenewals(makeClient());
    await setSource(client, makeSource(URLUtils.withTimestamp(OLD, 300)));
    client.playedSource = null;
    client.player._currentTime = 0;
    const set = vi.spyOn(client, 'setSource').mockResolvedValue(undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    chrome.runtime.sendMessage.mockResolvedValueOnce(NEW).mockResolvedValueOnce(NEW + '1');
    expect(await client.renewSourceLink('HTTP 403')).toBe(true);
    expect(set.mock.calls[0][0].url).toMatch(/=300$/);
    // Not over the user's seek to the start.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 400000);
    client.currentTime = 0;
    expect(await client.renewSourceLink('HTTP 403')).toBe(true);
    expect(set.mock.calls[1][0].url).not.toContain('timestamp');
  });

  it('tells the VPN prompt once the page had no new link, not while one is asked for', async () => {
    const client = withRenewals(makeClient());
    await setSource(client, makeSource(OLD));
    client.vpnPrompt = {linkLost: vi.fn(), setSource: vi.fn()};
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer;
    chrome.runtime.sendMessage.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    client.linkRefused(403, OLD + '&seg=40');
    client.linkRefused(403, OLD + '&seg=41');
    await settle();
    expect(client.vpnPrompt.linkLost).not.toHaveBeenCalled();
    answer(null);
    await settle();
    expect(client.vpnPrompt.linkLost).toHaveBeenCalledTimes(1);
    // Another video on its way in meanwhile: its link is another.
    chrome.runtime.sendMessage.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    client.linkRefused(403, OLD);
    client.sourceRequests++;
    answer(null);
    await settle();
    expect(client.vpnPrompt.linkLost).toHaveBeenCalledTimes(1);
  });

  it('changes nothing without a new link, and asks at most twice in five minutes', async () => {
    const client = withRenewals(makeClient());
    await setSource(client, makeSource(OLD), (made) => {
      made.duration = 1440;
    });
    const built = vi.fn();
    client.playerLoader.createPlayer = built;
    chrome.runtime.sendMessage.mockImplementation(async () => null);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

    for (let i = 0; i < 3; i++) {
      client.linkRefused(403, OLD);
      await settle();
    }
    expect(asked()).toHaveLength(2);
    expect(client.source.url).toBe(OLD);
    expect(built).not.toHaveBeenCalled();

    now.mockReturnValue(1_000_000 + 300_001);
    client.linkRefused(410, OLD);
    await settle();
    expect(asked()).toHaveLength(3);
  });
});

// A failure of the last source's player while the next source is on its way is not taken for the
// new one's.
describe('FastStreamClient, the last source\'s player failing while the next source is on its way in', () => {
  const nextSourceAskedFor = (client) => {
    client.sourceRequests++;
  };

  it('does not hand the last source to Firefox\'s own player', async () => {
    const client = makeClient();
    const old = await setSource(client, makeSource('https://cdn.example/old.mp4', {mode: 'accelerated_mp4'}));
    const set = vi.spyOn(client, 'setSource');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    nextSourceAskedFor(client);

    old.emit(DefaultPlayerEvents.PLAY_DIRECTLY, 'The file is not an MP4 file');
    await settle();

    expect(set).not.toHaveBeenCalled();
    expect(client.interfaceController.failedToLoad).not.toHaveBeenCalled();
  });

  it('shows no load error for its error, nor for a key it lacks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = makeClient();
    const old = await setSource(client, makeSource('https://cdn.example/old.m3u8'));
    nextSourceAskedFor(client);

    old.emit(DefaultPlayerEvents.ERROR, {});
    old.emit(DefaultPlayerEvents.NEED_KEY);
    await settle();

    expect(client.interfaceController.failedToLoad).not.toHaveBeenCalled();
  });

  it('still fails as before while its source is the one being played', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = makeClient();
    const current = await setSource(client, makeSource('https://cdn.example/a.m3u8'));

    current.emit(DefaultPlayerEvents.NEED_KEY);
    await settle();

    expect(client.interfaceController.failedToLoad).toHaveBeenCalledExactlyOnceWith('player_error_drm', null);
  });

  it('names where the FastStream button is on Android, which has no toolbar', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const {EnvUtils} = await import('../../chrome/player/utils/EnvUtils.mjs');
    const client = makeClient();
    const current = await setSource(client, makeSource('https://cdn.example/a.m3u8'));
    vi.spyOn(EnvUtils, 'isAndroid').mockReturnValueOnce(true);

    current.emit(DefaultPlayerEvents.NEED_KEY);
    await settle();

    expect(client.interfaceController.failedToLoad).toHaveBeenCalledExactlyOnceWith('player_error_drm_android', null);
  });

  it('does not ask for the last source\'s link anew, nor rebuild it with one that comes late', async () => {
    const OLD = 'https://cdn.example/hls/master.m3u8?sig=old';
    const client = makeClient();
    client.linkRenewals = {identifier: null, times: [], asking: false};
    client.downloadManager.keepStorageOnce = vi.fn();
    client.downloadManager.relink = vi.fn();
    await setSource(client, makeSource(OLD));
    const built = vi.fn();
    client.playerLoader.createPlayer = built;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const asked = () => chrome.runtime.sendMessage.mock.calls.filter(([message]) => message.type === MessageTypes.REQUEST_FRESH_LINK);

    nextSourceAskedFor(client);
    client.linkRefused(403, OLD);
    await settle();
    expect(asked()).toEqual([]);

    // Refused while it was the source; the next one asked for before the new link came.
    client.fallbacks.request = client.sourceRequests;
    let answer;
    chrome.runtime.sendMessage.mockImplementation((message) => (message.type === MessageTypes.REQUEST_FRESH_LINK ?
      new Promise((resolve) => {
        answer = resolve;
      }) : Promise.resolve()));
    client.linkRefused(403, OLD);
    await settle();
    expect(asked()).toHaveLength(1);
    nextSourceAskedFor(client);
    answer('https://cdn.example/hls/master.m3u8?sig=new');
    await settle();
    // A rebuild would be under way there (the first case's wait).
    await client.sourceChange;
    await settle();
    expect(built).not.toHaveBeenCalled();
    expect(client.source.url).toBe(OLD);
  });
});

// An unreadable MP4 plays in Firefox's own player inside FastStream; the error tells the site's
// way. Never steps aside.
describe('FastStreamClient, a video its player cannot read', () => {
  const mp4 = () => makeSource('https://cdn.example/a.mp4', {mode: 'accelerated_mp4'});
  const quiet = () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  };

  it('tries an MP4 file in Firefox\'s own player before the load error', async () => {
    quiet();
    const client = makeClient();
    const player = await setSource(client, mp4());
    const set = vi.spyOn(client, 'setSource').mockImplementation(async () => {});

    player.emit(DefaultPlayerEvents.ERROR, 'Invalid data found while parsing box');
    await settle();

    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0][0].mode).toBe('direct');
    expect(client.interfaceController.failedToLoad).not.toHaveBeenCalled();
  });

  it('shows the error for a refused range, which Firefox\'s own player would be refused too', async () => {
    quiet();
    const client = makeClient();
    const player = await setSource(client, mp4());
    const set = vi.spyOn(client, 'setSource').mockImplementation(async () => {});

    player.emit(DefaultPlayerEvents.ERROR, 'Range 3 failed to load');
    await settle();

    expect(set).not.toHaveBeenCalled();
    expect(client.interfaceController.failedToLoad).toHaveBeenCalledTimes(1);
  });

  it('lets the Firefox VPN permission explain a failed request, not a video Firefox cannot play', async () => {
    quiet();
    for (const [reason, explained] of [
      [{type: 'networkError', details: 'manifestLoadError', response: {code: 404}}, 1],
      [{type: 'mediaError', details: 'bufferAppendError'}, 0],
    ]) {
      const client = makeClient();
      const player = await setSource(client, makeSource('https://cdn.example/a.m3u8'));
      client.vpnPrompt = /** @type {*} */ ({setSource() {}, explainFailure: vi.fn()});
      player.emit(DefaultPlayerEvents.ERROR, reason);
      await settle();
      expect(client.interfaceController.failedToLoad).toHaveBeenCalledTimes(1);
      expect(client.vpnPrompt.explainFailure).toHaveBeenCalledTimes(explained);
    }
  });

  it('rebuilds a video that showed a picture first, and plays it in Firefox\'s own player when that is no way out', async () => {
    quiet();
    const client = makeClient();
    const player = await setSource(client, mp4());
    player.emit(DefaultPlayerEvents.LOADEDDATA);
    await settle();
    const recover = vi.spyOn(client, 'recoverPlayer').mockReturnValue(true);
    const set = vi.spyOn(client, 'setSource').mockImplementation(async () => {});

    player.emit(DefaultPlayerEvents.ERROR, 'Invalid data found while parsing box');
    await settle();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalled();

    // Its rebuilds used up (RECOVERY_LIMIT).
    recover.mockReturnValue(false);
    player.emit(DefaultPlayerEvents.ERROR, 'Invalid data found while parsing box');
    await settle();
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0][0].mode).toBe('direct');
    expect(client.interfaceController.failedToLoad).not.toHaveBeenCalled();
  });

  it('shows the error when Firefox\'s own player cannot play the file either', async () => {
    quiet();
    const client = makeClient();
    const player = await setSource(client, mp4());
    client.playedDirectly = client.recoverySourceURL(client.source.url);

    player.emit(DefaultPlayerEvents.ERROR, 'Invalid data found while parsing box');
    await settle();

    expect(client.interfaceController.failedToLoad).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^player_error_load \(Invalid data found while parsing box\)/), null);
  });

  it('tells how to watch the video in the site\'s own player, in a page only', async () => {
    const {EnvUtils} = await import('../../chrome/player/utils/EnvUtils.mjs');
    const client = makeClient();
    const own = {};
    own.top = own;
    const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
    try {
      globalThis.window = {top: {}};
      expect(client.loadErrorMessage('404')).toBe('player_error_load (404) player_error_turn_off');
      globalThis.window = own;
      expect(client.loadErrorMessage('404')).toBe('player_error_load (404)');
      expect(client.loadErrorMessage()).toBe('player_error_load');
      // Android has no toolbar: the button is in Firefox's menu.
      vi.spyOn(EnvUtils, 'isAndroid').mockReturnValueOnce(true);
      globalThis.window = {top: {}};
      expect(client.loadErrorMessage('404')).toBe('player_error_load (404) player_error_turn_off_android');
    } finally {
      delete globalThis.window;
      if (before) Object.defineProperty(globalThis, 'window', before);
    }
  });
});

describe('FastStreamClient, going while its buffer is on the disk', () => {
  // destroy() awaits the reset: the OPFS worker gets 'clear' before 'destroy', and buffers handed
  // over stay.

  /**
   * A client whose download manager is the real one, its store's OPFS worker a stand-in that
   * records each call and answers them in order, a task later, as the worker's queue does.
   * @return {Promise<{client: FastStreamClient, manager: Object, ops: string[]}>}
   */
  async function goingClient() {
    vi.useFakeTimers();
    vi.stubGlobal('document', {removeEventListener: vi.fn()});
    // IndexedDBManager, which the store imports, listens on the window as it loads.
    vi.stubGlobal('window', {...window, addEventListener: vi.fn()});
    const {DownloadManager} = await vi.importActual('../../chrome/player/network/DownloadManager.mjs');
    const {OPFSManager} = await import('../../chrome/player/network/OPFSManager.mjs');
    const {DownloadEntry} = await import('../../chrome/player/network/DownloadEntry.mjs');
    const client = makeClient();
    client.peers = {stop: vi.fn()};
    client.interfaceController.destroy = vi.fn();
    const manager = new DownloadManager(client);
    client.downloadManager = manager;
    const ops = [];
    const opfs = new OPFSManager();
    opfs.sessionName = 'fsblob-1-1';
    opfs.worker = {
      postMessage: ({id, op}) => {
        ops.push(op);
        setTimeout(() => opfs.handleMessage({id, ok: true}));
      },
      terminate: () => ops.push('terminated'),
    };
    Object.assign(manager.blobStore, {opfsManager: opfs, setupPromise: Promise.resolve()});

    // A finished segment, written to the disk since: a file in the session, no longer in RAM.
    const url = 'https://cdn.test/v/master.m3u8';
    const entry = new DownloadEntry({url: 'https://cdn.test/v/seg-1.ts', responseType: 'arraybuffer'});
    entry.status = DownloadStatus.DOWNLOAD_COMPLETE;
    entry.data = new Blob(['segment']);
    await manager.archiveEntryData(entry);
    const id = manager.getIdentifier(entry);
    manager.keepEntry(entry, id);
    opfs.fileName(id, true);
    manager.blobStore.inRam.delete(id);

    client.source = makeSource(url);
    client.bufferPage = {page: 'https://site.test/watch', identifier: url};
    return {client, manager, ops};
  }

  it('leaves the files it handed over on the disk', async () => {
    const {client, ops} = await goingClient();
    chrome.runtime.sendMessage = vi.fn(async () => {});
    client.handOffBuffer();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: MessageTypes.BUFFER_STASH,
      session: 'fsblob-1-1',
      entries: [expect.objectContaining({file: 'f0'})],
    }));
    client.destroy();
    await vi.runAllTimersAsync();

    expect(ops).toEqual(['destroy', 'terminated']);
    // Nothing for the background to delete: the files are the next player's.
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('hands over nothing when the user keeps no buffer ("Off"), and deletes its files', async () => {
    const {client, ops} = await goingClient();
    client.options.bufferKeep = 0;
    chrome.runtime.sendMessage = vi.fn(async () => {});
    client.handOffBuffer();
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
    client.destroy();
    await vi.runAllTimersAsync();
    expect(ops).toEqual(['clear', 'destroy', 'terminated']);
  });

  it('deletes its files on the disk before it closes its store, with nothing handed over', async () => {
    const {client, manager, ops} = await goingClient();
    chrome.runtime.sendMessage = vi.fn(async () => {});
    client.destroy();
    // And names them, for the background to delete if the page goes before the worker does (GoneSessions).
    expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({type: MessageTypes.SESSION_GONE, session: 'fsblob-1-1'});
    await vi.runAllTimersAsync();

    expect(ops).toEqual(['clear', 'destroy', 'terminated']);
    expect(manager.blobStore).toBe(null);
  });

  it('goes the same way while a save runs', async () => {
    const {client, manager, ops} = await goingClient();
    let saveEnded;
    client.interfaceController.saveManager = {
      makingDownload: true,
      downloadCancel: vi.fn(),
      pendingSave: new Promise((resolve) => {
        saveEnded = resolve;
      }),
      resetMpvContentType: vi.fn(),
    };
    chrome.runtime.sendMessage = vi.fn(async () => {});
    client.destroy();
    expect(client.interfaceController.saveManager.downloadCancel).toHaveBeenCalled();
    setTimeout(saveEnded, 100);
    await vi.runAllTimersAsync();

    expect(ops).toEqual(['clear', 'destroy', 'terminated']);
    expect(manager.downloaders).toBe(null);
  });
});

describe('FastStreamClient, the seek preview shown', () => {
  /**
   * A client whose seek preview has its frame of 9 s on screen; 10 px a second on the bar.
   * @return {{client: Object, video: Object, context: EventEmitter}}
   */
  function previewOn9() {
    const client = makeClient({previewEnabled: true});
    const video = {readyState: 2, seeking: false, currentTime: 9, style: {}};
    // Seeks its element, as every player but an MP4 preview holding a place does.
    const player = Object.assign(new EventEmitter(), {getVideo: () => video});
    Object.defineProperty(player, 'currentTime', {configurable: true, get: () => video.currentTime, set: (value) => {
      video.currentTime = value;
      video.seeking = true;
    }});
    client.previewPlayer = player;
    client.interfaceController = {updateFragmentsLoaded() {}};
    const context = client.bindPreviewPlayer(player);
    vi.spyOn(client, 'previewPxApart').mockImplementation((a, b) => Math.abs(a - b) * 10);
    vi.spyOn(client, 'showPreview').mockImplementation(() => {});
    vi.spyOn(client, 'hidePreview').mockImplementation(() => {});
    video.seeking = true;
    client.seekPreview(9);
    video.seeking = false;
    player.emit(DefaultPlayerEvents.SEEKED);
    vi.mocked(client.showPreview).mockClear();
    vi.mocked(client.hidePreview).mockClear();
    return {client, video, context};
  }

  it('hides the last place\'s frame while its player holds a place far away', () => {
    // an MP4 preview past the known duration still shows the frame before (its element does not seek yet)
    const {client, video} = previewOn9();
    let held = null;
    Object.defineProperty(client.previewPlayer, 'currentTime', {get: () => held ?? video.currentTime, set: (value) => {
      held = value;
    }});
    client.seekPreview(120);
    expect(client.hidePreview).toHaveBeenCalledTimes(1);
    expect(client.showPreview).not.toHaveBeenCalled();
  });

  it('takes the end of an earlier seek for that seek\'s, not for a place its player holds', () => {
    const {client, video} = previewOn9();
    client.seekPreview(30);
    let held = null;
    Object.defineProperty(client.previewPlayer, 'currentTime', {get: () => held ?? video.currentTime, set: (value) => {
      held = value;
    }});
    client.seekPreview(120);
    video.seeking = false;
    client.previewPlayer.emit(DefaultPlayerEvents.SEEKED);
    expect(client.showPreview).not.toHaveBeenCalled();
    expect(client.previewSeeks.onScreen).toBe(30);
  });

  it('hides it while its element seeks far away, and shows the new frame once it is there', () => {
    const {client, video} = previewOn9();
    client.seekPreview(120);
    expect(client.hidePreview).toHaveBeenCalledTimes(1);
    expect(client.showPreview).not.toHaveBeenCalled();
    video.seeking = false;
    client.previewPlayer.emit(DefaultPlayerEvents.SEEKED);
    expect(client.showPreview).toHaveBeenCalledTimes(1);
  });

  it('keeps it while its element seeks a place near, and seeks the newest place next', () => {
    const {client, video} = previewOn9();
    client.seekPreview(10);
    client.seekPreview(11);
    expect(client.showPreview).toHaveBeenCalledTimes(2);
    expect(client.hidePreview).not.toHaveBeenCalled();
    expect(client.previewPlayer.currentTime).toBe(10);
    video.seeking = false;
    client.previewPlayer.emit(DefaultPlayerEvents.SEEKED);
    expect(client.previewPlayer.currentTime).toBe(11);
  });

  it('seeks the pointer\'s place once a seek has not ended for a second', () => {
    vi.useFakeTimers();
    try {
      const {client} = previewOn9();
      client.seekPreview(10);
      client.seekPreview(11);
      vi.advanceTimersByTime(SeekLostMs);
      expect(client.previewPlayer.currentTime).toBe(11);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts the second from the seek\'s start, not from the pointer\'s last move', () => {
    vi.useFakeTimers();
    try {
      const {client} = previewOn9();
      client.seekPreview(10);
      vi.advanceTimersByTime(SeekLostMs - 100);
      client.seekPreview(10.5);
      vi.advanceTimersByTime(99);
      expect(client.previewPlayer.currentTime).toBe(10);
      vi.advanceTimersByTime(1);
      expect(client.previewPlayer.currentTime).toBe(10.5);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Pictures of buffered keyframes at the given places (PreviewThumbnailer), each shown for its own place only.
   * @param {Object} client
   * @param {number[]} times
   */
  function withPictures(client, times) {
    vi.spyOn(client, 'showPreviewThumbnail').mockImplementation(() => {});
    client.previewThumbnailer = {
      point: vi.fn(),
      hide: vi.fn(),
      near: (time) => {
        const nearest = times.reduce((a, b) => Math.abs(b - time) < Math.abs(a - time) ? b : a, Infinity);
        return Math.abs(nearest - time) * 10 <= 30 ? {time: nearest} : null;
      },
    };
  }

  it('shows a buffered keyframe\'s picture at a far place at once, and the exact frame once it is there', () => {
    const {client, video} = previewOn9();
    withPictures(client, [8, 118]);
    client.seekPreview(120);
    expect(client.previewThumbnailer.point).toHaveBeenCalledWith(120);
    expect(client.showPreviewThumbnail).toHaveBeenCalledWith({time: 118});
    expect(client.hidePreview).not.toHaveBeenCalled();
    video.seeking = false;
    client.previewPlayer.emit(DefaultPlayerEvents.SEEKED);
    expect(client.showPreview).toHaveBeenCalledTimes(1);
  });

  it('shows no picture of another place: none within 30 px leaves the preview empty', () => {
    const {client} = previewOn9();
    withPictures(client, [8, 100]);
    client.seekPreview(120);
    expect(client.showPreviewThumbnail).not.toHaveBeenCalled();
    expect(client.hidePreview).toHaveBeenCalledTimes(1);
  });

  it('keeps the preview\'s own frame where it is nearer to the pointer than any picture', () => {
    const {client} = previewOn9();
    withPictures(client, [7]);
    client.seekPreview(9.5);
    expect(client.showPreview).toHaveBeenCalledTimes(1);
    expect(client.showPreviewThumbnail).not.toHaveBeenCalled();
  });

  it('takes every other place for far when the bar cannot be measured', () => {
    const client = makeClient({previewEnabled: true});
    Object.defineProperty(client, 'duration', {get: () => Infinity, configurable: true});
    expect(client.previewPxApart(0, 100)).toBe(Infinity);
    expect(client.previewPxApart(5, 5)).toBe(0);
  });
});

// Unparsed fMP4 ranges (start/end -1) in a download window are not taken for ranges long behind.
describe('FastStreamClient, a fragmented MP4\'s ranges not parsed yet, in a download window', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * A 600 s file in ten ranges of 60 s: the first four parsed, the next two downloaded
   * ahead of the parser, the last four waiting.
   * @param {number} time - Where it plays.
   * @param {Object} [options]
   * @return {{client: Object, frags: Array<Object>}}
   */
  function windowed(time, options = {}) {
    vi.stubGlobal('navigator', {onLine: true});
    const client = makeClient({downloadAll: false, maxSpeed: -1, ...options});
    const frags = [];
    for (let i = 0; i < 10; i++) {
      const fragment = new Fragment('L', i);
      fragment.getContext = () => ({url: 'u', rangeStart: i * 1e6, rangeEnd: (i + 1) * 1e6});
      if (i <= 3) {
        fragment.start = i * 60;
        fragment.end = i === 3 ? 600 : (i + 1) * 60;
        fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
        fragment.addReference(ReferenceTypes.MP4PLAYER);
      } else if (i <= 5) {
        fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
      }
      frags.push(fragment);
    }
    client.fragmentsStore = {L: frags};
    client.state.currentTime = time;
    client.state.bufferAhead = options.bufferAhead ?? 300;
    client.state.bufferBehind = 20;
    client.getVideoAhead = () => 120;
    client.needsUserInteraction = () => false;
    client.interfaceController.saveManager = {makingDownload: false};
    client.downloadManager = {
      yielding: false,
      waiting: false,
      holdTest: vi.fn(),
      getSpeed: () => 0,
      removeFile: vi.fn(),
      canGetFile: () => true,
      activeCount: () => 0,
      urgentParallel: () => 6,
    };
    client.player = {
      duration: 600,
      getVideo: () => null,
      currentFragment: frags[Math.min(3, Math.floor(time / 60))],
      currentAudioFragment: null,
      getCurrentVideoLevelID: () => 'L',
      getCurrentAudioLevelID: () => null,
      downloadFragment: vi.fn((fragment) => {
        fragment.status = DownloadStatus.DOWNLOAD_INITIATED;
        return Promise.resolve();
      }),
    };
    return {client, frags};
  }

  const started = (client) => client.player.downloadFragment.mock.calls.map(([fragment]) => fragment.sn);

  it('goes on downloading them ahead past 19 s, as far as the window reaches', () => {
    const {client} = windowed(25);
    expect(client.scheduler.shouldDownloadAll()).toBeFalsy();
    client.scheduler.predownloadFragments();
    // 300 s ahead of 25 s: the ranges that start, about, at 360 s and after wait.
    expect(started(client)).toEqual([]);
    const far = windowed(100);
    far.client.scheduler.predownloadFragments();
    expect(started(far.client)).toEqual([6]);
    const farther = windowed(200);
    farther.client.scheduler.predownloadFragments();
    expect(started(farther.client)).toEqual([6, 7, 8]);
  });

  it('keeps the ones it downloaded ahead, and lets go of those the window has passed', () => {
    const {client, frags} = windowed(25);
    client.scheduler.freeFragments(frags);
    expect(client.downloadManager.removeFile).not.toHaveBeenCalled();
    expect(frags[4].status).toBe(DownloadStatus.DOWNLOAD_COMPLETE);

    // Sought back to the start with a short window: they lie past it now.
    const short = windowed(5, {bufferAhead: 120});
    short.client.scheduler.freeFragments(short.frags);
    expect(short.frags[4].status).toBe(DownloadStatus.WAITING);
    expect(short.frags[5].status).toBe(DownloadStatus.WAITING);
  });

  it('downloads them, and keeps them, while nothing tells where they lie', () => {
    // Only the first range parsed: no pace to place the others by.
    const {client, frags} = windowed(25);
    for (const fragment of frags.slice(1, 4)) {
      fragment.start = -1;
      fragment.end = -1;
    }
    client.scheduler.freeFragments(frags);
    expect(client.downloadManager.removeFile).not.toHaveBeenCalled();
    client.scheduler.predownloadFragments();
    expect(started(client)).toEqual([6, 7, 8, 9]);
  });
});

describe('FastStreamClient, what the other players hear (peerState)', () => {
  // perConnection set during the speed test and taken back after: a background player keeps waiting
  // its turn.
  const shared = (manager) => {
    const client = makeClient();
    client.downloadManager = manager;
    client.getVideoAhead = () => 0;
    client.isLive = () => false;
    client.scheduler.wantsNetwork = () => true;
    client.videoRate = () => 0;
    return client.peerState().shared;
  };

  it('says a server limits each connection only once the speed test says so', () => {
    expect(shared({perConnection: true, testing: true, limitedPerConnection: () => false})).toBe(true);
    expect(shared({perConnection: true, testing: false, limitedPerConnection: () => true})).toBe(false);
    expect(shared(null)).toBe(true);
  });
});

// The player-core audit: each case failed before its fix.
describe('FastStreamClient, the player-core audit', () => {
  /**
   * Records what the client plays, and at which time of its player.
   * @param {FastStreamClient} client
   * @return {Array<number>}
   */
  function recordPlays(client) {
    const plays = [];
    client.play = vi.fn(async () => {
      plays.push(client.player.currentTime);
    });
    return plays;
  }

  it('skips a source change that a later one replaced while it waited its turn', async () => {
    const client = makeClient();
    const built = [];
    client.playerLoader.createPlayer = vi.fn(async () => {
      const player = new FakePlayer(null);
      built.push(player);
      return player;
    });
    const changes = [
      client.setSource(makeSource('https://a.test/a.m3u8')),
      client.setSource(makeSource('https://a.test/b.m3u8')),
      client.setSource(makeSource('https://a.test/c.m3u8')),
    ];
    await Promise.all(changes);
    await settle();
    // a started at once; b was replaced by c before its turn.
    expect(built.length).toBe(2);
    expect(client.source.url).toBe('https://a.test/c.m3u8');
  });

  it('does not play again after the user paused an autoplay that started during the setup', async () => {
    const client = makeClient({autoPlay: true});
    const plays = recordPlays(client);
    client.setupPreviewPlayer = vi.fn(async () => {
      await settle();
    });
    await setSource(client, makeSource('http://127.0.0.1/film.mp4'), (made) => {
      made.setSource = async () => {
        made.emit(DefaultPlayerEvents.CANPLAY);
      };
    });
    expect(plays.length).toBe(1);
  });

  it('autoplays a source with a remembered time only once that time is applied', async () => {
    const client = makeClient({autoPlay: true, storeProgress: true});
    client.progressMemory = makeProgressMemory({lastTime: 1200});
    const plays = recordPlays(client);
    const player = await setSource(client, makeSource('http://127.0.0.1/film.mp4'), (made) => {
      made.duration = 7200;
      made.setSource = async () => {
        made.emit(DefaultPlayerEvents.CANPLAY);
      };
    });
    await settle();
    expect(player.seeks).toContain(1200);
    expect(plays).toEqual([1200]);
  });

  it('autoplays without the remembered time when its lookup does not answer', async () => {
    vi.useFakeTimers();
    const client = makeClient({autoPlay: true, storeProgress: true});
    client.progressMemory = makeProgressMemory({lastTime: 1200}, new Promise(() => {}));
    const plays = recordPlays(client);
    await setSource(client, makeSource('http://127.0.0.1/film.mp4'), (made) => {
      made.duration = 7200;
    });
    expect(plays).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(plays).toEqual([0]);
  });

  it('skips the remembered time for the episode it went on to, not for a source picked later', async () => {
    const client = makeClient({storeProgress: true, disableLoadProgress: true});
    client.progressMemory = makeProgressMemory({lastTime: 30});
    const next = await setSource(client, makeSource('http://127.0.0.1/ep2.mp4'));
    expect(next.seeks).not.toContain(30);
    client.progressMemory = makeProgressMemory({lastTime: 30});
    const picked = await setSource(client, makeSource('http://127.0.0.1/other.mp4'));
    expect(picked.seeks).toContain(30);
  });

  it('loads a source again without a failed codec where it was, with what it had, playing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = makeClient();
    client.downloadManager.keepStorageOnce = vi.fn();
    const source = makeSource('https://cdn.example/film.mpd');
    const first = await setSource(client, source, (player) => {
      player.duration = 7200;
      player.takeCodecReload = () => true;
    });
    first._currentTime = 3600.7;
    first.paused = false;
    const plays = recordPlays(client);
    let second = null;
    client.playerLoader.createPlayer = vi.fn(async () => {
      second = new FakePlayer(source);
      second.duration = 7200;
      return second;
    });

    first.emit(DefaultPlayerEvents.ERROR, {}, 'decode');
    await client.sourceChange;
    await settle();

    expect(client.source.url).toBe(source.url);
    expect(second.seeks).toContain(3600);
    expect(client.downloadManager.keepStorageOnce).toHaveBeenCalled();
    expect(plays).toEqual([3600]);
  });

  it('builds a player again once more when the rebuilt one fails before its first frame', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = makeClient();
    client.downloadManager.keepStorageOnce = vi.fn();
    client.recoveries = {url: null, times: []};
    const first = await setSource(client, makeSource('http://127.0.0.1/film.mp4'), (made) => {
      made.duration = 7200;
    });
    client.playedSource = client.source;
    first._currentTime = 600;
    let rebuilt = null;
    client.playerLoader.createPlayer = vi.fn(async () => {
      rebuilt = new FakePlayer(makeSource('http://127.0.0.1/film.mp4'));
      rebuilt.duration = 7200;
      return rebuilt;
    });
    expect(client.recoverPlayer(first, 'Playback stuck at 600')).toBe(true);
    await client.sourceChange;
    await settle();
    // No LOADEDDATA from the rebuilt one: the same place fails again.
    expect(client.recoverPlayer(rebuilt, 'Playback stuck at 600')).toBe(true);
  });

  it('does not predownload a live HLS stream as a whole video, whose duration is finite', () => {
    const client = makeClient({downloadAll: true});
    const player = new FakePlayer(makeSource('http://127.0.0.1/live.m3u8'));
    player.duration = 120;
    player.isLive = true;
    player.videoLevel = 'video-1';
    player.getVideoLevels = () => new Map([['video-1', {bitrate: 5e6}]]);
    client.player = player;
    client.scheduler.hasDownloadSpace = true;
    client.storageAvailable = 1e12;

    client.scheduler.updateHasDownloadSpace();

    expect(client.scheduler.hasDownloadSpace).toBe(false);
    expect(client.scheduler.shouldDownloadAll()).toBeFalsy();
  });

  it('does not go on to the next video while a live stream waits at its live edge', async () => {
    const client = makeClient({autoplayNext: true});
    const player = new FakePlayer(makeSource('http://127.0.0.1/live.m3u8'));
    player.duration = 120;
    player.isLive = true;
    player._currentTime = 119.6;
    client.player = player;
    client.state.hasNextVideo = true;
    client.bindPlayer(player);
    player.emit(DefaultPlayerEvents.WAITING);
    await settle();
    const navigations = chrome.runtime.sendMessage.mock.calls.filter(([message]) => message.type === MessageTypes.REQUEST_PLAYLIST_NAVIGATION);
    expect(navigations.length).toBe(0);
    expect(client.interfaceController.setBuffering).toHaveBeenCalledWith(true);
  });

  it('does not show "playing" for a play that was waiting on the last source\'s player', async () => {
    const client = makeClient();
    const player = new FakePlayer(makeSource('http://127.0.0.1/a.mp4'));
    const started = Promise.withResolvers();
    player.play = () => started.promise;
    client.player = player;
    client.startAudio = vi.fn();
    const playing = client.play();
    await client.resetPlayer();
    started.resolve();
    await playing;
    expect(client.interfaceController.play).not.toHaveBeenCalled();
  });

  it('applies the rest of the options when web storage is refused', () => {
    vi.stubGlobal('document', {body: {dataset: {}}, getElementById: () => null});
    const refused = () => {
      throw new Error('SecurityError');
    };
    vi.stubGlobal('localStorage', {setItem: refused, getItem: refused});
    vi.stubGlobal('sessionStorage', {setItem: refused, getItem: refused});
    const client = makeClient();
    client.videoAnalyzer.disable = vi.fn();
    client.interfaceController.updateAutoNextIndicator = vi.fn();
    client.loadProgressData = vi.fn(async () => {});

    client.setOptions({decodingAwareQuality: false, autoplayNext: true});

    expect(client.options.decodingAwareQuality).toBe(false);
    expect(client.options.autoplayNext).toBe(true);
  });

  it('follows the saved autoplay over an older build value for the tab, and keeps a stopped countdown off', () => {
    vi.stubGlobal('document', {body: {dataset: {}}, getElementById: () => null});
    // Before the switch was saved it wrote sessionStorage autoplayNext, which outlives an update in its tab.
    const session = {autoplayNext: 'true'};
    vi.stubGlobal('sessionStorage', {
      setItem: (key, value) => {
        session[key] = value;
      },
      getItem: (key) => session[key] ?? null,
      removeItem: (key) => {
        delete session[key];
      },
    });
    const client = makeClient();
    client.videoAnalyzer.disable = vi.fn();
    client.interfaceController.updateAutoNextIndicator = vi.fn();
    client.loadProgressData = vi.fn(async () => {});

    client.setOptions({autoplayNext: false});
    expect(client.options.autoplayNext).toBe(false);

    session.autoplayStopped = 'true';
    client.setOptions({autoplayNext: true});
    expect(client.options.autoplayNext).toBe(false);
  });

  it('lets go of a seek preview that failed while it was built, and keeps none', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const client = makeClient({previewEnabled: true});
    client.interfaceController.resetPreviewVideo = vi.fn();
    client.interfaceController.addPreviewVideo = vi.fn();
    client.player = new FakePlayer(makeSource('http://127.0.0.1/film.mp4'));
    let preview = null;
    client.playerLoader.createPlayer = vi.fn(async () => {
      preview = new FakePlayer(makeSource('http://127.0.0.1/film.mp4'));
      preview.destroy = vi.fn();
      // Its source fails, and the setup still ends.
      preview.setSource = async () => {
        preview.emit(DefaultPlayerEvents.ERROR, new Error('manifest failed'));
      };
      return preview;
    });

    await client.setupPreviewPlayer().catch(() => {});
    await settle();

    expect(client.previewPlayer).toBe(null);
    expect(preview.destroy).toHaveBeenCalled();
    expect(client.interfaceController.addPreviewVideo).not.toHaveBeenCalled();
  });
});

describe('FastStreamClient, the player-core audit: its review', () => {
  it('applies a remembered time that comes after the wait, unless the user has sought', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers();
    const client = makeClient({storeProgress: true});
    client.progressMemory = makeProgressMemory({lastTime: 1200}, slow.promise);
    const player = await setSource(client, makeSource('http://127.0.0.1/film.mp4'), (made) => {
      made.duration = 7200;
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(player.seeks).not.toContain(1200);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(player.seeks).toContain(1200);

    const sought = Promise.withResolvers();
    client.progressMemory = makeProgressMemory({lastTime: 1200}, sought.promise);
    const next = await setSource(client, makeSource('http://127.0.0.1/other.mp4'), (made) => {
      made.duration = 7200;
    });
    await vi.advanceTimersByTimeAsync(3000);
    client.currentTime = 60;
    sought.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(next.seeks).not.toContain(1200);
  });

  it('keeps the episode\'s skip of its remembered time for the stream tried after it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = makeClient({storeProgress: true, disableLoadProgress: true});
    client.progressMemory = makeProgressMemory({lastTime: 30});
    client.sourcesBrowser = {updateSources: vi.fn()};
    let player = null;
    client.playerLoader.createPlayer = vi.fn(async () => (player = new FakePlayer(client.source)));
    client.sourceRequests++;
    const fallback = makeSource('http://127.0.0.1/ep2-b.mp4');
    await client.setSourceInternal(makeSource('http://127.0.0.1/ep2-a.mp4'), {request: client.sourceRequests, sources: [fallback]});
    await settle();
    expect(client.tryNextSource()).toBe(true);
    await client.sourceChange;
    await settle();
    expect(client.source.url).toBe(fallback.url);
    expect(player.seeks).not.toContain(30);
  });

  it('arms nothing for a rebuild that a source picked meanwhile replaced', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = makeClient();
    client.downloadManager.keepStorageOnce = vi.fn();
    client.recoveries = {url: null, times: []};
    const first = await setSource(client, makeSource('http://127.0.0.1/a.mp4'), (made) => {
      made.duration = 7200;
    });
    client.playedSource = client.source;
    first._currentTime = 600;
    client.droppedFrameWatch.userChose('720');
    // A source change still running: the rebuild and the pick wait their turn.
    const held = Promise.withResolvers();
    client.sourceChange = held.promise;
    expect(client.recoverPlayer(first, 'Playback stuck at 600')).toBe(true);
    const picked = client.setSource(makeSource('http://127.0.0.1/b.mp4'));
    held.resolve();
    await picked;
    await settle();
    expect(client.source.url).toBe('http://127.0.0.1/b.mp4');
    expect(client.downloadManager.keepStorageOnce).not.toHaveBeenCalled();
    expect(client.droppedFrameWatch.chosen).toBe(null);
  });

  it('does not build again a source picked anew that fails before its first frame', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = makeClient();
    client.recoveries = {url: null, times: []};
    await setSource(client, makeSource('http://127.0.0.1/a.mp4'));
    client.playedSource = client.source;
    await setSource(client, makeSource('http://127.0.0.1/b.mp4'));
    const again = await setSource(client, makeSource('http://127.0.0.1/a.mp4'));
    expect(client.recoverPlayer(again, 'Playback stuck at 0')).toBe(false);
  });
});

describe('FastStreamClient.currentTime, a live stream\'s end', () => {
  it('seeks nowhere for Infinity: the media element throws on it', () => {
    const client = makeClient();
    const player = new FakePlayer(makeSource('https://cdn.test/live.mpd'));
    player.duration = Infinity;
    client.player = player;
    client.currentTime = Infinity;
    expect(player.seeks).toEqual([]);
    client.currentTime = 12;
    expect(player.seeks).toEqual([12]);
  });
});

describe('FastStreamClient.currentTime, the downloads running at a seek', () => {
  /**
   * Seeks once in a video of 4 s fragments, downloaded 0-100 s, downloading 100-108 s, 124-128 s and 200-204 s.
   * @param {number} to
   * @param {boolean} [wasShort] - Concentrating at the old place; the player then lets go of playback's request
   *   there as it takes the new place, which cancels the far ones as DownloadManager.letGo does.
   * @return {number[]} Where the downloads it cancelled start.
   */
  const cancelledAt = (to, wasShort = false) => {
    const client = makeClient();
    const player = new FakePlayer(makeSource('http://127.0.0.1/film.mp4'));
    player.duration = 400;
    if (wasShort) {
      client.scheduler.concentrating = true;
      Object.defineProperty(player, 'currentTime', {get: () => to, set: () => {
        client.scheduler.playbackLetGo();
      }});
    }
    client.player = player;
    client.isLive = () => false;
    const status = (start) => start < 100 ? DownloadStatus.DOWNLOAD_COMPLETE :
      start < 108 || start === 124 || start === 200 ? DownloadStatus.DOWNLOAD_INITIATED : DownloadStatus.WAITING;
    const fragments = Array.from({length: 100}, (_, i) => ({
      start: i * 4,
      end: i * 4 + 4,
      status: status(i * 4),
      canFree: () => true,
      getContext: () => ({start: i * 4}),
    }));
    Object.defineProperty(client, 'fragments', {value: fragments});
    Object.defineProperty(client, 'audioFragments', {value: undefined});
    const cancelled = [];
    client.downloadManager = {cancelIfCheap: (/** @type {{start: number}} */ details) => cancelled.push(details.start)};
    client.state.currentTime = 20;
    client.currentTime = to;
    return cancelled;
  };

  it('cancels none where it has plenty downloaded ahead of the new place', () => {
    // A seek (a click on the progress bar seeks twice) into what was downloaded cancelled the
    // downloads more than 30 s ahead of the new place, those at the end of it: the green part of
    // the progress bar went, and came again only with the next round of downloads.
    expect(cancelledAt(60)).toEqual([]);
    expect(cancelledAt(2)).toEqual([]);
    // 10 s there: not short of video (PlayheadFirst's SHORT_S).
    expect(cancelledAt(90)).toEqual([]);
    // Short of video at the old place: the request playback let go of there was judged by the old
    // place, and the downloads at the end of what it has went after all.
    expect(cancelledAt(60, true)).toEqual([]);
    expect(new Set(cancelledAt(150, true))).toEqual(new Set([100, 104, 124, 200]));
  });

  it('short of video there, cancels those more than 30 s after the new place, as before', () => {
    expect(cancelledAt(96)).toEqual([200]);
    expect(cancelledAt(92)).toEqual([124, 200]);
    // A place it has not downloaded, far from them.
    expect(cancelledAt(150)).toEqual([100, 104, 124, 200]);
  });
});

describe('FastStreamClient, downloading the video again', () => {
  // A reload no longer mends a load that went wrong while the buffer is kept (BufferStash): the more menu's
  // button and the notice of a buffer taken back start the video over without it.

  it('builds the player again where it was, playing, without keeping what it downloaded', async () => {
    const client = makeClient();
    client.downloadManager.keepStorageOnce = vi.fn();
    const source = makeSource('https://cdn.example/v.m3u8');
    const first = await setSource(client, source);
    first._currentTime = 42.7;
    first.paused = false;
    let second = null;
    client.playerLoader.createPlayer = vi.fn(async () => (second = new FakePlayer(null)));

    expect(client.downloadAgain()).toBe(true);
    await vi.waitFor(() => expect(second).not.toBe(null));
    await settle();

    expect(client.downloadManager.keepStorageOnce).not.toHaveBeenCalled();
    expect(client.downloadManager.reset).toHaveBeenCalledTimes(2);
    expect(client.source.url).toBe('https://cdn.example/v.m3u8');
    second.emit(DefaultPlayerEvents.LOADEDMETADATA);
    await settle();
    expect(second.seeks).toContain(42);
    expect(client.interfaceController.hideBufferKept).toHaveBeenCalled();
  });

  it('does not replace a source that is on its way in', async () => {
    const client = makeClient();
    await setSource(client, makeSource('https://cdn.example/a.m3u8'));
    // setSource(B) counted its request; its reset still waits (for a save to be cancelled, say).
    client.sourceRequests++;
    client.playerLoader.createPlayer = vi.fn();
    expect(client.downloadAgain()).toBe(false);
    await settle();
    expect(client.playerLoader.createPlayer).not.toHaveBeenCalled();
  });

  it('does nothing without a player, or for a file', async () => {
    const client = makeClient();
    expect(client.downloadAgain()).toBe(false);
    await setSource(client, makeSource('blob:moz-extension://faststream/1'));
    expect(client.downloadAgain()).toBe(false);
  });
});

describe('FastStreamClient, a buffer taken back', () => {
  /**
   * A client whose background answers BUFFER_TAKE with a hand-over, and whose download manager takes `adopted`.
   * @param {{taken: number, bytes: number}} adopted
   * @return {FastStreamClient}
   */
  function clientTaking(adopted) {
    const client = makeClient();
    client.downloadManager.bufferHandOff = {adopt: vi.fn(() => ({
      ...adopted,
      onDisk: Promise.resolve(0),
      checked: Promise.resolve(adopted.same ?? true),
      check: 'its check',
    }))};
    chrome.runtime.sendMessage = vi.fn(async () => ({
      page: 'https://site.test/watch',
      handOff: {url: 'https://cdn.example/v.m3u8', session: null, entries: [{url: 'https://cdn.example/s1.ts'}]},
    }));
    return client;
  }

  it('says how much it reuses apart from the status line, and its button downloads the video again', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const client = clientTaking({taken: 1, bytes: 1.4e9});
    await setSource(client, makeSource('https://cdn.example/v.m3u8'));

    const call = await vi.waitFor(() => {
      expect(client.interfaceController.showBufferKept).toHaveBeenCalled();
      return client.interfaceController.showBufferKept.mock.calls[0];
    });
    expect(call[0]).toBe(1.4e9);
    expect(client.interfaceController.setStatusMessage.mock.calls.some(([key]) => key === 'reused')).toBe(false);
    client.downloadAgain = vi.fn();
    call[1]();
    expect(client.downloadAgain).toHaveBeenCalledTimes(1);
  });

  it('does not download another video again, clicked once that one plays', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const client = clientTaking({taken: 1, bytes: 1.4e9});
    await setSource(client, makeSource('https://cdn.example/v.m3u8'));
    const call = await vi.waitFor(() => {
      expect(client.interfaceController.showBufferKept).toHaveBeenCalled();
      return client.interfaceController.showBufferKept.mock.calls[0];
    });
    client.source = makeSource('https://cdn.example/other.m3u8');
    client.downloadAgain = vi.fn();
    call[1]();
    expect(client.downloadAgain).not.toHaveBeenCalled();
  });

  it('says nothing when its check finds another video\'s data under the new link', async () => {
    const client = clientTaking({taken: 1, bytes: 1.4e9, same: false});
    await setSource(client, makeSource('https://cdn.example/v.m3u8'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.interfaceController.showBufferKept).not.toHaveBeenCalled();
    expect(client.bufferTakenBack.checked).toBe(false);
  });

  it('tells the stash the check\'s word on a lent buffer, and uses it only once the stash let it go', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const [same, stashLets, used] of [[true, true, true], [true, false, false], [false, false, false]]) {
      const client = clientTaking({taken: 1, bytes: 1.4e9, same});
      client.downloadManager.bufferHandOff.confirmLent = vi.fn((check, taken) => taken);
      const answers = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = vi.fn(async (message) => (message.type === 'BUFFER_LENT' ? stashLets :
        {...await answers(message), lent: 7}));
      await setSource(client, makeSource('https://cdn.example/v.m3u8'));
      await vi.waitFor(() => expect(client.bufferTakenBack.checked).toBe(used));
      expect(client.downloadManager.bufferHandOff.adopt).toHaveBeenCalledWith(expect.anything(), 'https://cdn.example/v.m3u8', {lent: true});
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({type: 'BUFFER_LENT', lent: 7, same});
      expect(client.downloadManager.bufferHandOff.confirmLent).toHaveBeenCalledWith('its check', same && stashLets);
      expect(client.interfaceController.showBufferKept).toHaveBeenCalledTimes(used ? 1 : 0);
    }
  });

  it('says nothing when none of it was taken (another link)', async () => {
    const client = clientTaking({taken: 0, bytes: 0});
    await setSource(client, makeSource('https://cdn.example/v.m3u8'));
    expect(client.interfaceController.showBufferKept).not.toHaveBeenCalled();
  });
});

// What the download scheduling does as a whole, pinned before it moved out of the client: the next fragment, a save's
// reserved ones, the order of the steps on the tick and at a seek, and when the player wants the network.
describe('FastStreamClient, the download scheduling as a whole', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * A fragment of a level, 4 s long.
   * @param {string} level
   * @param {number} sn
   * @param {string} [status]
   * @return {Object}
   */
  const frag = (level, sn, status = DownloadStatus.WAITING) => ({
    level,
    sn,
    start: sn * 4,
    end: sn * 4 + 4,
    status,
    canFree: () => true,
    getContext: () => ({url: `${level}/${sn}`}),
  });

  /**
   * A client playing level v (and a: its own audio) at a time, its fragments by sn.
   * @param {Array<Object>} video
   * @param {?Array<Object>} audio
   * @param {number} time
   * @return {Object}
   */
  function playing(video, audio, time) {
    const client = makeClient();
    client.fragmentsStore = {v: video, ...(audio ? {a: audio} : {})};
    client.state.currentTime = time;
    client.player = {
      currentFragment: video[Math.floor(time / 4)] || null,
      currentAudioFragment: audio ? audio[Math.floor(time / 4)] || null : null,
      getCurrentVideoLevelID: () => 'v',
      getCurrentAudioLevelID: () => audio ? 'a' : null,
    };
    return client;
  }

  it('downloads next the first fragment waiting from the one playing on, else the last before it', () => {
    const {WAITING, DOWNLOAD_COMPLETE: DONE} = DownloadStatus;
    const statuses = (list) => list.map((status, sn) => frag('v', sn, status));
    expect(playing(statuses([WAITING, DONE, DONE, DONE, WAITING, WAITING]), null, 9).scheduler.getNextToDownload().sn).toBe(4);
    expect(playing(statuses([WAITING, WAITING, DONE, DONE, DONE, DONE]), null, 9).scheduler.getNextToDownload().sn).toBe(1);
    // The one playing itself, when it waits.
    expect(playing(statuses([DONE, DONE, WAITING, WAITING]), null, 9).scheduler.getNextToDownload().sn).toBe(2);
    expect(playing(statuses([DONE, DONE, DONE]), null, 9).scheduler.getNextToDownload()).toBeFalsy();
    const none = playing(statuses([WAITING]), null, 0);
    none.player.currentFragment = null;
    expect(none.scheduler.getNextToDownload()).toBeNull();
  });

  it('takes, of the video and the audio waiting, the one that starts nearer the playhead; the audio on a tie', () => {
    const {WAITING, DOWNLOAD_COMPLETE: DONE} = DownloadStatus;
    const track = (level, list) => list.map((status, sn) => frag(level, sn, status));
    // At 9 s: the video's next starts at 16 s, the audio's at 12 s.
    const nearer = playing(track('v', [DONE, DONE, DONE, DONE, WAITING]), track('a', [DONE, DONE, DONE, WAITING]), 9);
    expect(nearer.scheduler.getNextToDownload().level).toBe('a');
    const video = playing(track('v', [DONE, DONE, DONE, WAITING]), track('a', [DONE, DONE, DONE, DONE, WAITING]), 9);
    expect(video.scheduler.getNextToDownload().level).toBe('v');
    const tie = playing(track('v', [DONE, DONE, DONE, WAITING]), track('a', [DONE, DONE, DONE, WAITING]), 9);
    expect(tie.scheduler.getNextToDownload().level).toBe('a');
    const audioOnly = playing(track('v', [DONE, DONE, DONE]), track('a', [DONE, DONE, DONE, WAITING]), 9);
    expect(audioOnly.scheduler.getNextToDownload().level).toBe('a');
  });

  /**
   * A save running with nothing else to download: the fragments it holds (canFree false) that wait.
   * @param {Array<number>} videoStarts
   * @param {Array<number>} audioStarts
   * @param {number} room - How many downloads canGetFile takes.
   * @return {{downloaded: boolean, started: string[]}}
   */
  function saving(videoStarts, audioStarts, room) {
    vi.stubGlobal('navigator', {onLine: true});
    const reserved = (level, start) => ({
      level,
      start,
      end: start + 4,
      status: DownloadStatus.WAITING,
      canFree: () => false,
      getContext: () => ({}),
    });
    const client = makeClient({maxSpeed: -1});
    client.fragmentsStore = {v: videoStarts.map((start) => reserved('v', start)), a: audioStarts.map((start) => reserved('a', start))};
    client.fragmentsStore.v.push(frag('v', 9, DownloadStatus.WAITING));
    client.player = {
      getCurrentVideoLevelID: () => 'v',
      getCurrentAudioLevelID: () => 'a',
      getVideo: () => null,
      currentFragment: null,
      currentAudioFragment: null,
      downloadFragment: vi.fn(() => Promise.resolve()),
    };
    client.getVideoAhead = () => 120;
    client.needsUserInteraction = () => false;
    client.interfaceController.saveManager = {makingDownload: true};
    let left = room;
    client.downloadManager = {
      yielding: false,
      waiting: false,
      holdTest: vi.fn(),
      getSpeed: () => 0,
      canGetFile: () => left-- > 0,
      activeCount: () => 0,
    };
    const downloaded = client.scheduler.predownloadFragments();
    return {downloaded, started: client.player.downloadFragment.mock.calls.map(([fragment]) => `${fragment.level}:${fragment.start}`)};
  }

  it('while a save runs and nothing else downloads, downloads the fragments the save holds, the audio first when it starts sooner', () => {
    expect(saving([8, 12], [4, 8], 10)).toEqual({downloaded: true, started: ['a:4', 'a:8']});
    expect(saving([4, 8], [8, 12], 10)).toEqual({downloaded: true, started: ['v:4', 'v:8']});
    expect(saving([4, 8], [], 1)).toEqual({downloaded: true, started: ['v:4']});
    expect(saving([4, 8], [], 0)).toEqual({downloaded: false, started: []});
  });

  /**
   * One tick of the main loop, its steps recorded.
   * @param {Object} options
   * @return {string[]}
   */
  function tickSteps(options) {
    vi.useFakeTimers();
    const steps = [];
    const client = makeClient(options);
    client.needsUserInteraction = () => false;
    client.player = {};
    client.fragmentsStore = {v: [], a: []};
    client.getCurrentVideoLevelID = () => 'v';
    client.getCurrentAudioLevelID = () => 'a';
    client.interfaceController.tick = () => steps.push('interface');
    client.updatePeers = () => steps.push('peers');
    client.updatePreview = () => steps.push('preview');
    client.checkLevelChange = () => steps.push('level');
    client.scheduler.enforceMemoryBudget = () => steps.push('budget');
    client.scheduler.predownloadFragments = () => steps.push('predownload');
    client.scheduler.freeFragments = (fragments) => steps.push(fragments === client.fragmentsStore.v ? 'free video' : 'free audio');
    client.scheduler.updateHasDownloadSpace = () => steps.push('room');
    client.scheduler.hasDownloadSpace = true;
    client.mainloop();
    return steps;
  }

  it('on each tick, keeps to the RAM budget, then downloads ahead, then lets go behind, then measures the room', () => {
    expect(tickSteps({downloadAll: false})).toEqual([
      'peers',
      'budget',
      'preview',
      'predownload',
      'free video',
      'free audio',
      'interface',
      'level',
      'room',
    ]);
    // A video downloaded whole keeps what it has.
    expect(tickSteps({downloadAll: true})).toEqual(['peers', 'budget', 'preview', 'predownload', 'interface', 'level', 'room']);
  });

  it('at a seek, decides whether it is short of video before the player moves, and cancels after the others heard', () => {
    const steps = [];
    const client = makeClient();
    const player = new FakePlayer(makeSource('http://127.0.0.1/film.mp4'));
    player.duration = 400;
    Object.defineProperty(player, 'currentTime', {get: () => 0, set: () => steps.push('player')});
    client.player = player;
    client.isLive = () => false;
    client.getVideoAhead = () => {
      steps.push('ahead');
      return 0;
    };
    client.peers = {noteSeek: () => steps.push('noteSeek')};
    client.updatePeers = () => steps.push('peers');
    client.syncedAudioPlayer = {setCurrentTime: () => steps.push('audio')};
    const fragments = Array.from({length: 100}, (_, i) => ({
      start: i * 4,
      end: i * 4 + 4,
      status: i === 60 ? DownloadStatus.DOWNLOAD_INITIATED : DownloadStatus.WAITING,
      canFree: () => true,
      getContext: () => ({}),
    }));
    Object.defineProperty(client, 'fragments', {value: fragments});
    Object.defineProperty(client, 'audioFragments', {value: undefined});
    client.downloadManager = {cancelIfCheap: () => steps.push('cancel')};
    client.currentTime = 20;
    expect(steps).toEqual(['ahead', 'player', 'noteSeek', 'peers', 'cancel', 'audio']);
  });

  it('wants the network only with downloaders running, unpaused, below its RAM share, online, with something it would start', () => {
    vi.stubGlobal('navigator', {onLine: true});
    const wants = ({manager = {}, memoryFull = false, next = frag('v', 2), downloadAll = false, room = true, time = 0, ...rest} = {}) => {
      const client = makeClient({maxSpeed: -1, downloadAll, ...rest});
      client.player = {};
      client.isLive = () => false;
      client.needsUserInteraction = () => false;
      client.scheduler.getNextToDownload = () => next;
      client.scheduler.hasDownloadSpace = room;
      client.scheduler.memoryFull = memoryFull;
      client.state.currentTime = time;
      client.downloadManager = {downloaders: [], paused: false, activeCount: () => 0, ...manager};
      return client.scheduler.wantsNetwork();
    };
    expect(wants()).toBe(true);
    expect(wants({memoryFull: true})).toBe(false);
    expect(wants({manager: {paused: true}})).toBe(false);
    expect(wants({manager: {downloaders: null}})).toBe(false);
    expect(wants({maxSpeed: 0})).toBe(false);
    expect(wants({next: null})).toBe(false);
    expect(wants({next: null, manager: {activeCount: () => 1}})).toBe(true);
    // Past "Buffer ahead" (300 s), or behind "Buffer behind" (20 s): not unless the whole video is downloaded.
    expect(wants({next: frag('v', 100)})).toBe(false);
    expect(wants({next: frag('v', 1), time: 100})).toBe(false);
    expect(wants({next: frag('v', 100), downloadAll: true})).toBe(true);
    expect(wants({next: frag('v', 100), downloadAll: true, room: false})).toBe(false);
  });
});
