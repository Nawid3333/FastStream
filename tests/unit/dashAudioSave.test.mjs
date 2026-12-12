import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// One audio track of a DASH stream saved as a file of its own (DashAudioSave.mjs): another language's adaptation
// set, which dash.js never loaded, has its representation made from the manifest and its segments listed through
// the audio stream processor's segment controller (a template, or a single file's index), stored and fetched as
// the player's own; a stream without audio of its own has its sound copied out of the video's fragments. The
// save's merger, remuxer and Mediabunny are the real ones; dash.js is a stand-in with the calls DashPlayer makes.

vi.mock('../../chrome/player/modules/FSBlob.mjs', () => ({
  FSBlob: class {
    constructor() {
      this.blobs = new Map();
      this.next = 0;
      this.opfsManager = null;
    }
    saveBlob(blob) {
      const id = `blob${this.next++}`;
      this.blobs.set(id, blob);
      return id;
    }
    createBlob(data) {
      return this.saveBlob(new Blob([data]));
    }
    getBlob(id) {
      return this.blobs.get(id);
    }
    close() {}
  },
}));

vi.mock('../../chrome/player/utils/BlobManager.mjs', () => ({
  BlobManager: {getDataFromBlob: async (blob) => blob.arrayBuffer()},
}));

// dash.js needs a window to load; the player here never makes one.
vi.mock('../../chrome/player/modules/dash.mjs', () => ({MediaPlayer: () => ({create: () => ({})})}));

const {default: DashPlayer} = await import('../../chrome/player/players/dash/DashPlayer.mjs');
const {dashAudioSource} = await import('../../chrome/player/players/dash/DashAudioSave.mjs');
const {DashFragment} = await import('../../chrome/player/players/dash/DashFragment.mjs');
const {DownloadStatus} = await import('../../chrome/player/enums/DownloadStatus.mjs');
const {cutFragments, makeMp4, tracksOf} = await import('./helpers/mediaFiles.mjs');

const SITE = 'https://media.example';

beforeEach(() => {
  for (const method of ['log', 'debug', 'info', 'warn']) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * A representation as dash.js makes one from the manifest.
 * @param {string} id
 * @param {string} type
 * @param {{segmentBase?: boolean}} [options] - segmentBase: one file with an index, its init range found in it.
 * @return {Object}
 */
function representation(id, type, {segmentBase = false} = {}) {
  const rep = {
    id,
    range: segmentBase ? null : 'listed',
    presentationTimeOffset: 0,
    adaptation: {type, period: {start: 0}},
    hasInitialization() {
      return this.range !== null;
    },
    hasSegments: () => !segmentBase,
  };
  return rep;
}

/**
 * @param {string} type
 * @param {string} lang
 * @param {Array<Object>} reps
 * @return {Object} dash.js's MediaInfo of an adaptation set.
 */
function mediaInfo(type, lang, reps) {
  return {
    type,
    lang,
    mimeType: `${type}/mp4`,
    codec: `${type}/mp4; codecs="mp4a.40.2"`,
    streamInfo: {duration: 4},
    bitrateList: reps.map((rep) => ({id: rep.id, bandwidth: 128000})),
  };
}

/**
 * DashPlayer's own methods on a stand-in dash.js, client and download manager. Files are served from `files` by
 * address and range; `listings` says each representation's segments (template ones) or index (SegmentBase ones).
 * @param {Object} options
 * @param {Array<Object>} options.audio - MediaInfos, the first one playing.
 * @param {Object} options.video
 * @param {Map<string, Uint8Array>} options.files
 * @param {Object<string, {init: string, segments?: string[], index?: Array<[number, number]>, initRange?: number}>} options.listings
 * @param {boolean} [options.live]
 * @param {number} [options.periods]
 * @return {Object}
 */
function dashPlayer({audio, video, files, listings, live = false, periods = 1}) {
  const store = {};
  const entries = new Map();
  const made = [];
  const asked = [];
  const key = (context) => `${context.url}|${context.rangeStart ?? ''}`;
  const processor = (info) => ({
    getType: () => info.type,
    getMediaInfo: () => info,
    getRepresentationController: () => ({getCurrentRepresentation: () => info.representations[0]}),
    getSegmentsController: () => ({
      getAllSegments: (rep) => listings[rep.id].segments.map((media, index) => ({media, index, rep})),
      updateInitData: async (rep) => {
        rep.range = `0-${listings[rep.id].initRange - 1}`;
        return rep;
      },
      updateSegmentData: async (rep) => ({segments: listings[rep.id].index.map(([start, end], i) => ({
        media: null,
        mediaRange: `${start}-${end - 1}`,
        startTime: i * 96000,
        duration: 96000,
        timescale: 48000,
      }))}),
    }),
    getDashHandler: () => ({
      getInitRequest: (info, rep) => ({url: listings[rep.id].init, range: rep.range === 'listed' ? null : rep.range}),
      _getRequestForSegment: (info, segment) => ({
        url: segment.media ?? listings[segment.representation.id].init,
        range: segment.mediaRange ?? null,
        startTime: segment.presentationStartTime ?? segment.index * 2,
        duration: segment.duration ?? 2,
        index: segment.index,
      }),
    }),
  });
  const stream = {getStreamProcessors: () => [processor(video), ...(audio.length ? [processor(audio[0])] : [])]};
  const client = {
    getFragments: (level) => store[level],
    getFragment: (level, sn) => store[level] ? store[level][sn] : null,
    makeFragment: (level, sn, fragment) => {
      (store[level] ||= [])[sn] = fragment;
    },
    downloadManager: {
      downloaderLimit: () => 2,
      getEntry: (context) => entries.get(key(context)) ?? null,
    },
  };
  const player = Object.assign(Object.create(DashPlayer.prototype), {
    client,
    source: {url: `${SITE}/manifest.mpd`, headers: {}},
    representationDetails: new Map(),
    listedSegments: 0,
    savedRepresentations: new WeakSet(),
    dash: {
      getStreamController: () => ({getStreams: () => Array(periods).fill(stream), getActiveStream: () => stream}),
      getTracksFor: (type) => type === 'audio' ? audio : [video],
      getDashAdapter: () => ({getVoRepresentations: (info) => {
        made.push(info.lang);
        return info.madeRepresentations;
      }}),
      isDynamic: () => live,
    },
    fragmentRequester: {
      requestFragment(fragment, callbacks) {
        const context = fragment.getContext();
        asked.push(key(context));
        const data = files.get(context.url).slice(context.rangeStart ?? 0, context.rangeEnd);
        entries.set(key(context), {getData: async () => new Blob([data]), getDataFromBlob: async () => data.buffer});
        fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
        callbacks.onSuccess({}, undefined);
        return {abort() {}};
      },
    },
  });
  return {player, store, made, asked};
}

/**
 * Stores what DashPlayer.extractFragments stores for an adaptation set that plays.
 * @param {Object} store
 * @param {string} level
 * @param {string} base
 * @param {number} count
 */
function storePlayed(store, level, base, count) {
  store[level] = [];
  store[level][-1] = new DashFragment({url: `${base}/init.mp4`, range: null, level, index: -1, startTime: 0, duration: 0});
  for (let i = 0; i < count; i++) {
    store[level][i] = new DashFragment({url: `${base}/${i}.m4s`, range: null, level, index: i, startTime: i * 2, duration: 2});
  }
}

/**
 * An audio-only (or muxed) fMP4 stream's files under base: init.mp4 and 0.m4s, 1.m4s, ...
 * @param {string} base
 * @param {Uint8Array} file - makeMp4 with fastStart 'fragmented'.
 * @return {{files: Array<[string, Uint8Array]>, count: number}}
 */
function served(base, file) {
  const {init, fragments} = cutFragments(file);
  return {
    files: [[`${base}/init.mp4`, init], ...fragments.map((fragment, i) => [`${base}/${i}.m4s`, fragment])],
    count: fragments.length,
  };
}

const options = () => ({onProgress: () => {}, registerCancel: () => {}});

describe('DASH: the segments of every representation listed into the store', () => {
  /** A player of one video and one audio representation, two segments each. */
  const listed = () => {
    const video = Object.assign(mediaInfo('video', '', []), {representations: [representation('v1', 'video')]});
    const audio = Object.assign(mediaInfo('audio', 'en', []), {representations: [representation('en', 'audio')]});
    const {player, store} = dashPlayer({audio: [audio], video, files: new Map(), listings: {
      v1: {init: `${SITE}/v/init.mp4`, segments: [`${SITE}/v/1.m4s`, `${SITE}/v/2.m4s`]},
      en: {init: `${SITE}/a/init.mp4`, segments: [`${SITE}/a/1.m4s`, `${SITE}/a/2.m4s`]},
    }});
    Object.defineProperties(player.client, {
      fragments: {get: () => store['video-v1']},
      audioFragments: {get: () => store['audio-en']},
    });
    return {player, store};
  };

  it('counts a live stream\'s segments once, however often its manifest is read again', () => {
    const {player, store} = listed();
    for (let i = 0; i < 1000; i++) player.extractAllFragments();
    expect(player.listedSegments).toBe(4);
    expect(store['audio-en']).toHaveLength(2);
  });

  it('lists no more past the limit, and saves no video without its sound', () => {
    const {player, store} = listed();
    player.listedSegments = 499999;
    player.extractAllFragments();
    expect(store['video-v1']).toHaveLength(2);
    expect(store['audio-en']).toHaveLength(0);
    expect(player.canSave()).toEqual({canSave: false, isComplete: false});
  });

  it('saves no video whose list ended at the limit: the file would end there too', () => {
    const {player} = listed();
    player.extractAllFragments();
    expect(player.canSave().canSave).toBe(true);
    player.listedSegments = 500000;
    expect(player.canSave().canSave).toBe(false);
  });
});

describe('DASH: another language\'s adaptation set, never played', () => {
  it('lists its segments from the manifest, stores them under its level and saves them', async () => {
    const english = mediaInfo('audio', 'en', [representation('en', 'audio')]);
    english.representations = [representation('en', 'audio')];
    const germanRep = representation('de', 'audio');
    const german = mediaInfo('audio', 'de', [germanRep]);
    german.madeRepresentations = [germanRep];
    const file = await makeMp4({audio: [{codec: 'aac', language: 'deu', marker: 0x44, seconds: 4}], video: false, fastStart: 'fragmented'});
    const {files, count} = served(`${SITE}/de`, file);
    const {player, store, made} = dashPlayer({
      audio: [english, german],
      video: Object.assign(mediaInfo('video', '', []), {representations: [representation('v1', 'video')]}),
      files: new Map(files),
      listings: {de: {init: `${SITE}/de/init.mp4`, segments: Array.from({length: count}, (_, i) => `${SITE}/de/${i}.m4s`)}},
    });
    expect(player.canSaveAudio('audio-de')).toEqual({canSave: true, isComplete: false});

    const result = await player.saveAudioTrack('audio-de', options());

    expect(made).toEqual(['de']);
    expect(store['audio-de'][-1].getContext().url).toBe(`${SITE}/de/init.mp4`);
    expect(store['audio-de'].length).toBe(count);
    expect(store['audio-en']).toBeUndefined();
    expect(result.extension).toBe('m4a');
    const saved = await tracksOf(result.blob);
    expect(saved.map((track) => [track.type, track.codec])).toEqual([['audio', 'aac']]);
    expect(saved[0].packets).toEqual((await tracksOf(file))[0].packets);
    expect(player.canSaveAudio('audio-de')).toEqual({canSave: true, isComplete: true});
  });

  it('reads a single file\'s index for its segments and its init segment\'s range', async () => {
    const germanRep = representation('de', 'audio', {segmentBase: true});
    const german = mediaInfo('audio', 'de', [germanRep]);
    german.madeRepresentations = [germanRep];
    const english = mediaInfo('audio', 'en', []);
    english.representations = [representation('en', 'audio')];
    const file = await makeMp4({audio: [{codec: 'aac', language: 'deu', marker: 0x55, seconds: 4}], video: false, fastStart: 'fragmented'});
    const {init, fragments} = cutFragments(file);
    let at = init.byteLength;
    const index = fragments.map((fragment) => [at, at += fragment.byteLength]);
    const {player, store, asked} = dashPlayer({
      audio: [english, german],
      video: Object.assign(mediaInfo('video', '', []), {representations: [representation('v1', 'video')]}),
      files: new Map([[`${SITE}/de.mp4`, file]]),
      listings: {de: {init: `${SITE}/de.mp4`, index, initRange: init.byteLength}},
    });

    const result = await player.saveAudioTrack('audio-de', options());

    expect(asked[0]).toBe(`${SITE}/de.mp4|0`);
    expect(store['audio-de'].map((fragment) => [fragment.getContext().rangeStart, fragment.getContext().rangeEnd])).toEqual(index);
    expect(store['audio-de'].map((fragment) => fragment.start)).toEqual(index.map((_, i) => i * 2));
    const saved = await tracksOf(result.blob);
    expect(saved[0].packets).toEqual((await tracksOf(file))[0].packets);
  });

  it('can cancel while initialization discovery is still pending', async () => {
    const germanRep = representation('de', 'audio', {segmentBase: true});
    const german = mediaInfo('audio', 'de', [germanRep]);
    german.representations = [germanRep];
    const {player, store} = dashPlayer({
      audio: [german],
      video: Object.assign(mediaInfo('video', '', []), {representations: [representation('v1', 'video')]}),
      files: new Map(),
      listings: {},
    });
    const {promise, resolve} = Promise.withResolvers();
    const updateInitData = vi.fn(() => promise);
    const stream = player.dash.getStreamController().getActiveStream();
    const processor = stream.getStreamProcessors().find((candidate) => candidate.getType() === 'audio');
    processor.getSegmentsController = () => ({updateInitData});
    stream.getStreamProcessors = () => [processor];

    const registerCancel = vi.fn();
    const save = player.saveAudioTrack('audio-de', {...options(), registerCancel});
    expect(updateInitData).toHaveBeenCalledOnce();
    expect(registerCancel).toHaveBeenCalledOnce();
    registerCancel.mock.calls[0][0]();
    await expect(save).rejects.toThrow('Cancelled');

    // An answer after that neither lists into the store, by then maybe the next video's, nor changes the track that plays.
    updateInitData.mock.calls[0][0].range = '0-10';
    resolve();
    await promise;
    expect(store['audio-de']).toBeUndefined();
    expect(germanRep.range).toBeNull();
  });

  it('refuses one of a live stream, and a stream of several periods', () => {
    const english = mediaInfo('audio', 'en', [representation('en', 'audio')]);
    english.representations = [representation('en', 'audio')];
    const german = mediaInfo('audio', 'de', [representation('de', 'audio')]);
    const video = Object.assign(mediaInfo('video', '', []), {representations: [representation('v1', 'video')]});
    const live = dashPlayer({audio: [english, german], video, files: new Map(), listings: {}, live: true});
    expect(live.player.canSaveAudio('audio-de')).toEqual({canSave: false, isComplete: false, live: true});
    storePlayed(live.store, 'audio-en', `${SITE}/en`, 2);
    expect(live.player.canSaveAudio('audio-en')).toEqual({canSave: true, isComplete: false});
    expect(live.player.canSaveAudio(null)).toEqual({canSave: true, isComplete: false});

    const periods = dashPlayer({audio: [english, german], video, files: new Map(), listings: {}, periods: 2});
    expect(periods.player.canSaveAudio('audio-en')).toEqual({canSave: false, isComplete: false});
    expect(dashAudioSource(periods.player, 'audio-xx')).toBe(null);
  });
});

describe('DASH: a stream without audio of its own', () => {
  it('copies the sound out of the video\'s fragments', async () => {
    const file = await makeMp4({audio: [{codec: 'aac', language: 'eng', marker: 0x66}], fastStart: 'fragmented'});
    const {files, count} = served(`${SITE}/v1`, file);
    const video = Object.assign(mediaInfo('video', '', []), {representations: [representation('v1', 'video')]});
    const {player, store} = dashPlayer({audio: [], video, files: new Map(files), listings: {}});
    storePlayed(store, 'video-v1', `${SITE}/v1`, count);
    expect(dashAudioSource(player, null)).toEqual({separate: false, identifier: 'video-v1'});

    const result = await player.saveAudioTrack(null, options());
    const saved = await tracksOf(result.blob);
    const original = (await tracksOf(file)).filter((track) => track.type === 'audio');
    expect(saved.map((track) => [track.type, track.codec])).toEqual([['audio', 'aac']]);
    expect(saved[0].packets).toEqual(original[0].packets);
    // Nothing stays held for the save.
    expect(store['video-v1'].every((fragment) => fragment.references.length === 0)).toBe(true);
  });
});
