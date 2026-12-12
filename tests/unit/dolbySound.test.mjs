import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// Dolby Digital sound, which Firefox does not decode, converted to Opus into MP4Player's audio SourceBuffer
// (DolbySound.mjs): a conversion's order of work, its pace behind the playhead, a new start, a failure; which tracks
// MP4Player converts and which it takes. The browser's side (sound heard, in time) is in dolby-sound.e2e.mjs.

// The status line's elements are the player page's; none here.
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {}}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({
  Localize: {getMessage: (key, substitutions = []) => [key, ...substitutions].join('|')},
}));

const originalMediaSource = globalThis.MediaSource;
const originalAudioEncoder = globalThis.AudioEncoder;

beforeEach(() => {
  // Firefox: no Dolby decoder, Opus in MP4 and WebCodecs' encoder.
  globalThis.MediaSource = {isTypeSupported: (type) => !/"(ac-3|ec-3)"/.test(type)};
  globalThis.AudioEncoder = function AudioEncoder() {};
  // Each test its own module state: a failed conversion turns it off for the page.
  vi.resetModules();
});

afterEach(() => {
  globalThis.MediaSource = originalMediaSource;
  globalThis.AudioEncoder = originalAudioEncoder;
  vi.restoreAllMocks();
});

/**
 * A Mediabunny that "converts" samples of a second each: every add() is a fragment ([3] then [4]), the first also
 * the init's moov ([2]) after the ftyp ([1]) its start wrote.
 * @param {number[]} times - The track's samples' times.
 * @param {{tracks?: Object[], readEnd?: number}} [options]
 */
function fakeMediabunny(times, {tracks, readEnd = 1} = {}) {
  const added = [];
  const outputs = [];
  const inputs = [];
  const sample = (timestamp) => ({
    timestamp,
    duration: 1,
    setTimestamp(value) {
      this.timestamp = value;
    },
    close: vi.fn(),
  });
  const mediabunny = {
    ALL_FORMATS: [],
    Input: class {
      constructor({source}) {
        this.source = source;
        this.dispose = vi.fn();
        inputs.push(this);
      }

      async getAudioTracks() {
        return tracks ?? [{id: 7, codec: 'eac3', canDecode: async () => true, source: this.source}];
      }
    },
    CustomSource: class {
      constructor(options) {
        this.options = options;
      }

      _read(start, end) {
        return this.options.read(start, end);
      }
    },
    NullTarget: class {},
    Mp4OutputFormat: class {
      constructor(options) {
        this.options = options;
      }
    },
    Output: class {
      constructor({format}) {
        this.format = format.options;
        this.cancelled = false;
        this.finalized = false;
        outputs.push(this);
      }

      addAudioTrack(source) {
        source.output = this;
      }

      async start() {
        this.format.onFtyp(new Uint8Array([1]), 0);
      }

      async cancel() {
        this.cancelled = true;
      }

      async finalize() {
        this.finalized = true;
      }
    },
    AudioSampleSource: class {
      constructor(config) {
        this.config = config;
        this.count = 0;
      }

      async add(sample) {
        added.push(sample.timestamp);
        if (this.count++ === 0) this.output.format.onMoov(new Uint8Array([2]), 1);
        this.output.format.onMoof(new Uint8Array([3]), 2, sample.timestamp);
        this.output.format.onMdat(new Uint8Array([4]), 3);
      }
    },
    AudioSampleSink: class {
      constructor(track) {
        this.track = track;
      }

      async* samples(from) {
        // The track's bytes: read through the source, as Mediabunny does.
        await this.track.source._read(0, readEnd);
        for (const time of times) {
          if (time + 1 > from) yield sample(time);
        }
      }
    },
  };
  return {mediabunny, added, outputs, inputs};
}

/** A SourceBuffer wrapper that writes down what it is asked to do, in order. */
function fakeWrapper() {
  const ops = [];
  return {
    ops,
    setTimestampOffset: vi.fn(async (offset) => {
      ops.push(['offset', offset]);
    }),
    appendBuffer: vi.fn(async (data, {media}) => {
      ops.push([media ? 'media' : 'init', Array.from(data)]);
    }),
  };
}

/**
 * @param {Object} mediabunny
 * @param {Object} wrapper
 * @param {{playhead?: () => number, ahead?: number}} [options]
 */
async function converterOf(mediabunny, wrapper, {playhead = () => 0, ahead = 100, read} = {}) {
  const {SoundConverter} = await import('../../chrome/player/players/DolbySound.mjs');
  const file = {size: 1000, read: vi.fn(read ?? (async () => new Uint8Array(0))), close: vi.fn()};
  const events = {playhead, ahead: () => ahead, ended: vi.fn(), failed: vi.fn()};
  const converter = new SoundConverter(file, 7, wrapper, events, async () => mediabunny);
  return {converter, file, events};
}

describe('the sound conversion', () => {
  it('puts the SourceBuffer\'s offset first, then its init, then fragments timed from 0, and says when it ended', async () => {
    const {mediabunny, added, outputs} = fakeMediabunny([8, 9, 10, 11]);
    const wrapper = fakeWrapper();
    const {converter, events} = await converterOf(mediabunny, wrapper);
    converter.start(9.5);
    await vi.waitFor(() => expect(events.ended).toHaveBeenCalledOnce());
    // From the sample holding 9.5: the one at 9.
    expect(wrapper.ops).toEqual([['offset', 9], ['init', [1, 2]], ['media', [3, 4]], ['media', [3, 4]], ['media', [3, 4]]]);
    expect(added).toEqual([0, 1, 2]);
    expect(outputs[0].finalized).toBe(true);
    expect(converter.ended).toBe(true);
    expect(events.failed).not.toHaveBeenCalled();
  });

  it('encodes stereo Opus at 48 kHz', async () => {
    const {mediabunny} = fakeMediabunny([0]);
    const sources = [];
    const Base = mediabunny.AudioSampleSource;
    mediabunny.AudioSampleSource = class extends Base {
      constructor(config) {
        super(config);
        sources.push(config);
      }
    };
    const {converter, events} = await converterOf(mediabunny, fakeWrapper());
    converter.start(0);
    await vi.waitFor(() => expect(events.ended).toHaveBeenCalled());
    expect(sources[0]).toMatchObject({codec: 'opus', transform: {numberOfChannels: 2, sampleRate: 48000}});
  });

  it('waits once it is far enough past the playhead, and goes on when the playhead moves', async () => {
    const {mediabunny, added} = fakeMediabunny([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    let playhead = 0;
    const {converter, events} = await converterOf(mediabunny, fakeWrapper(), {playhead: () => playhead, ahead: 2});
    converter.start(0);
    // Up to 2 s past the playhead: the samples ending at 1, 2 and 3 s.
    await vi.waitFor(() => expect(added).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(added).toHaveLength(3);
    playhead = 5;
    converter.wake();
    await vi.waitFor(() => expect(added).toHaveLength(8));
    expect(events.ended).not.toHaveBeenCalled();
    converter.destroy();
  });

  it('starts over at a new time: the run before appends nothing more and its output is dropped', async () => {
    const {mediabunny, outputs} = fakeMediabunny([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const wrapper = fakeWrapper();
    let playhead = 0;
    const {converter} = await converterOf(mediabunny, wrapper, {playhead: () => playhead, ahead: 2});
    converter.start(0);
    await vi.waitFor(() => expect(wrapper.ops.filter(([op]) => op === 'media')).toHaveLength(3));
    playhead = 6;
    converter.start(6);
    await vi.waitFor(() => expect(outputs).toHaveLength(2));
    await vi.waitFor(() => expect(outputs[0].cancelled).toBe(true));
    await vi.waitFor(() => expect(wrapper.ops.filter(([op]) => op === 'offset')).toHaveLength(2));
    const second = wrapper.ops.findIndex(([op, value]) => op === 'offset' && value === 6);
    // After the second run's offset: its own init and fragments only (three, up to 2 s past 6).
    await vi.waitFor(() => expect(wrapper.ops.slice(second)).toEqual([
      ['offset', 6],
      ['init', [1, 2]],
      ['media', [3, 4]],
      ['media', [3, 4]],
      ['media', [3, 4]],
    ]));
    converter.destroy();
  });

  it('tries a failed read again after 2 s and 4 s, as the picture does its ranges, and goes on', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const {mediabunny} = fakeMediabunny([0, 1]);
      let failures = 2;
      const {converter, events, file} = await converterOf(mediabunny, fakeWrapper(), {read: async () => {
        if (failures-- > 0) throw new Error('network');
        return new Uint8Array(0);
      }});
      converter.start(0);
      await vi.advanceTimersByTimeAsync(1999);
      expect(file.read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(file.read).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(4000);
      await vi.waitFor(() => expect(events.ended).toHaveBeenCalledOnce());
      expect(events.failed).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up when the reads keep failing, after three tries', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const {mediabunny} = fakeMediabunny([0, 1]);
      const {converter, events, file} = await converterOf(mediabunny, fakeWrapper(), {read: async () => {
        throw new Error('network');
      }});
      converter.start(0);
      await vi.advanceTimersByTimeAsync(2000 + 4000 + 8000);
      await vi.waitFor(() => expect(events.failed).toHaveBeenCalledOnce());
      expect(file.read).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails without starting a download when the parser asks for too many bytes', async () => {
    const {mediabunny} = fakeMediabunny([0], {readEnd: 33 * 1024 * 1024});
    const {converter, events, file} = await converterOf(mediabunny, fakeWrapper());
    file.size = 64 * 1024 * 1024;
    converter.start(0);
    const error = new RangeError('MP4 read exceeds the 32 MiB limit');
    await vi.waitFor(() => expect(events.failed).toHaveBeenCalledWith(error));
    expect(file.read).not.toHaveBeenCalled();
    converter.destroy();
  });

  it('tells its failure', async () => {
    const {mediabunny} = fakeMediabunny([0], {tracks: []});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {converter, events} = await converterOf(mediabunny, fakeWrapper());
    converter.start(0);
    await vi.waitFor(() => expect(events.failed).toHaveBeenCalledOnce());
    expect(String(events.failed.mock.calls[0][0])).toContain('no audio track 7');
  });

  it('stops, closes the file and lets the reader go when destroyed', async () => {
    const {mediabunny, added, inputs} = fakeMediabunny([0, 1, 2, 3, 4, 5]);
    const {converter, file, events} = await converterOf(mediabunny, fakeWrapper(), {ahead: 1});
    converter.start(0);
    await vi.waitFor(() => expect(added.length).toBeGreaterThan(0));
    converter.destroy();
    const count = added.length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(added).toHaveLength(count);
    expect(file.close).toHaveBeenCalledOnce();
    expect(inputs[0].dispose).toHaveBeenCalledOnce();
    expect(events.failed).not.toHaveBeenCalled();
  });
});

describe('which sound converts', () => {
  it('Dolby Digital and Dolby Digital Plus, where WebCodecs and Opus in MP4 are there', async () => {
    const {canConvertSound} = await import('../../chrome/player/players/DolbySound.mjs');
    expect(canConvertSound('ac-3')).toBe(true);
    expect(canConvertSound('ec-3')).toBe(true);
    expect(canConvertSound('mp4a.40.2')).toBe(false);
    expect(canConvertSound('dtsc')).toBe(false);
    globalThis.AudioEncoder = undefined;
    expect(canConvertSound('ec-3')).toBe(false);
  });

  it('none on the page once a conversion failed', async () => {
    const {canConvertSound, soundConversionFailed} = await import('../../chrome/player/players/DolbySound.mjs');
    soundConversionFailed();
    expect(canConvertSound('ec-3')).toBe(false);
  });
});

const VIDEO = {id: 1, codec: 'hev1.2.4.L150.90', language: 'und'};
const EAC3 = {id: 2, codec: 'ec-3', language: 'eng', bitrate: 960000, name: 'SoundHandler'};
const AC3_DE = {id: 3, codec: 'ac-3', language: 'deu', bitrate: 640000, name: 'SoundHandler'};
const AAC = {id: 4, codec: 'mp4a.40.2', language: 'eng', bitrate: 128000, name: 'SoundHandler'};

/**
 * A player that read a file with these tracks (mp4UnplayableAudio.test.mjs): real track handling, the rest stood in for.
 * @param {Array<Object>} audioTracks
 * @param {{fileLength?: number, isFragmented?: boolean, prefer?: string}} [options]
 */
async function playerOf(audioTracks, {fileLength = 5000000, isFragmented = false, prefer} = {}) {
  const {default: MP4Player} = await import('../../chrome/player/players/mp4/MP4Player.mjs');
  const player = Object.create(MP4Player.prototype);
  const videoTracks = [VIDEO];
  const traks = [...videoTracks, ...audioTracks].map((track) => ({tkhd: {track_id: track.id, flags: 1}, samples: []}));
  Object.assign(player, {
    isPreview: false,
    isAudioOnly: false,
    pendingSeek: null,
    previewSeek: null,
    fileLength,
    running: true,
    currentVideoTrack: 0,
    currentAudioTrack: 0,
    videoTracks: [],
    audioTracks: [],
    converter: null,
    conversionFailed: false,
    video: {currentTime: 0},
    mp4box: {moov: {traks}},
    // The file's ranges are made already.
    client: {
      getFragment: () => ({}),
      getLevelManager: () => ({
        getCurrentAudioLevelID: () => null,
        filterAudioLevelsByLanguage: (levels) => prefer ? levels.filter((level) => level.language === prefer) : levels,
      }),
    },
    emit: vi.fn(),
  });
  for (const step of ['estimateTotalSizeFromMetadats', 'setFragmentTimes', 'updateDuration', 'setupHLS', 'load']) {
    player[step] = vi.fn();
  }
  player.onMetadataParsed({videoTracks, audioTracks, isFragmented});
  return player;
}

describe('MP4Player and converted sound', () => {
  it('plays a file whose only sound is Dolby with it converted, and says nothing is missing', async () => {
    const {DefaultPlayerEvents} = await import('../../chrome/player/enums/DefaultPlayerEvents.mjs');
    const {CONVERTED_MIME} = await import('../../chrome/player/players/DolbySound.mjs');
    const player = await playerOf([EAC3]);
    expect(player.currentAudioTrack).toBe(0);
    expect(player.emit).not.toHaveBeenCalledWith(DefaultPlayerEvents.AUDIO_UNPLAYABLE, expect.anything());
    expect(Array.from(player.getAudioLevels().keys())).toEqual(['1:0']);
    expect(player.audioMime(0)).toBe(CONVERTED_MIME);
  });

  it('takes the AAC over Dolby of the same language, and lists both', async () => {
    const player = await playerOf([EAC3, AAC]);
    expect(player.currentAudioTrack).toBe(1);
    expect(Array.from(player.getAudioLevels().keys())).toEqual(['1:0', '1:1']);
    expect(player.audioMime(1)).toBe('audio/mp4; codecs="mp4a.40.2"');
  });

  it('takes Dolby in the preferred language over AAC in another', async () => {
    const player = await playerOf([AC3_DE, AAC], {prefer: 'deu'});
    expect(player.currentAudioTrack).toBe(0);
    expect(player.convertsSound(0)).toBe(true);
  });

  it('converts nothing in a fragmented file, or one of unknown length', async () => {
    const {DefaultPlayerEvents} = await import('../../chrome/player/enums/DefaultPlayerEvents.mjs');
    for (const options of [{isFragmented: true}, {fileLength: 0}]) {
      const player = await playerOf([EAC3], options);
      expect(player.currentAudioTrack).toBe(null);
      expect(player.emit).toHaveBeenCalledWith(DefaultPlayerEvents.AUDIO_UNPLAYABLE, ['ec-3']);
    }
  });

  it('asks to be built again once when the conversion fails, and converts nothing more on the page', async () => {
    const {DefaultPlayerEvents} = await import('../../chrome/player/enums/DefaultPlayerEvents.mjs');
    const {canConvertSound} = await import('../../chrome/player/players/DolbySound.mjs');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const player = await playerOf([EAC3]);
    const converter = {destroy: vi.fn()};
    player.converter = converter;
    player.onConversionFailed(new Error('broken'));
    expect(converter.destroy).toHaveBeenCalledOnce();
    expect(player.running).toBe(false);
    expect(player.emit).toHaveBeenCalledWith(DefaultPlayerEvents.ERROR, expect.stringContaining('broken'));
    expect(player.takeCodecReload()).toBe(true);
    expect(player.takeCodecReload()).toBe(false);
    expect(canConvertSound('ec-3')).toBe(false);
  });

  it('ends the stream only once the conversion reached the end', async () => {
    const player = await playerOf([EAC3]);
    const idle = {updating: false, sourceBuffer: {updating: false}, toDo: []};
    Object.assign(player, {
      metaData: {...player.metaData, isFragmented: false},
      mediaSource: {readyState: 'open', endOfStream: vi.fn()},
      videoSourceBuffer: idle,
      audioSourceBuffer: idle,
      mp4box: {...player.mp4box, fragmentedTracks: [{trak: {nextSample: 3, samples: [1, 2, 3]}}]},
      converter: {ended: false},
    });
    player.checkEndOfStream();
    expect(player.mediaSource.endOfStream).not.toHaveBeenCalled();
    player.converter.ended = true;
    player.checkEndOfStream();
    expect(player.mediaSource.endOfStream).toHaveBeenCalledOnce();
  });
});
