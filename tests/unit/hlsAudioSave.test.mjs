import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {StreamTypes, TS_CLOCK, audioUnits, h264AccessUnit, muxSegment, videoUnits} from './helpers/mpegts.mjs';

// One audio track of an HLS stream saved as a file of its own (HLSAudioSave.mjs): a language that never played
// has its playlist read through the download manager and its segments stored and fetched as the player would; the
// sound inside a level's own segments is demuxed out of them. The real hls.js (parser, transmuxer), the save's
// writers and Mediabunny, with an in-memory blob store; the player is HLSPlayer's own methods on a stand-in hls.js.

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

// The transmuxer does not ask MSE what to produce (hls2mp4.test.mjs).
globalThis.MediaSource = {isTypeSupported: () => true};

const {default: HLSPlayer} = await import('../../chrome/player/players/hls/HLSPlayer.mjs');
const {hlsAudioSource} = await import('../../chrome/player/players/hls/HLSAudioSave.mjs');
const {storeLevel} = await import('../../chrome/player/players/hls/HLSFragmentStore.mjs');
const {M3U8Parser, PlaylistLevelType} = await import('../../chrome/player/modules/hls.mjs');
const {DownloadStatus} = await import('../../chrome/player/enums/DownloadStatus.mjs');
const {cutFragments, makeMp4, tracksOf} = await import('./helpers/mediaFiles.mjs');

const RATE = 48000;
const FRAMES = 94;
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
 * @param {string[]} segments - Their addresses, relative to the playlist.
 * @param {{map?: string, live?: boolean}} [options]
 * @return {string} A media playlist, 2 s a segment.
 */
function playlist(segments, {map, live = false} = {}) {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    ...(map ? [`#EXT-X-MAP:URI="${map}"`] : []),
    ...segments.flatMap((segment) => ['#EXTINF:2.0,', segment]),
    ...(live ? [] : ['#EXT-X-ENDLIST']),
    '',
  ].join('\n');
}

/**
 * Two seconds of AAC in a transport stream, from `start` s on.
 * @param {number} start
 * @param {boolean} [withPicture] - Muxed with H.264, as a level without renditions carries its sound.
 * @return {Uint8Array}
 */
function tsSegment(start, withPicture = false) {
  const ticks = Math.round(start * TS_CLOCK);
  return muxSegment({
    video: withPicture ? {type: StreamTypes.H264, units: videoUnits({start: ticks, count: 50, frame: TS_CLOCK / 25, picture: h264AccessUnit})} : undefined,
    audio: {type: StreamTypes.AAC, units: audioUnits({start: ticks, count: FRAMES, sampleRate: RATE})},
  });
}

/**
 * HLSPlayer's own methods on a stand-in hls.js, client and download manager. Files are served from `files`, by
 * address; what was asked for is noted.
 * @param {Object} options
 * @param {Array<Object>} options.audioTracks - hls.js's audio tracks.
 * @param {Array<Object>} [options.levels]
 * @param {number} [options.audioTrack] - The one playing; -1 for none.
 * @param {Map<string, string|Uint8Array>} options.files
 * @return {Object}
 */
function hlsPlayer({
  audioTracks,
  levels = [{details: {totalduration: 6, live: false}, audioCodec: 'mp4a.40.2', videoCodec: 'avc1.42c014'}],
  audioTrack = 0,
  files,
}) {
  const store = {};
  const entries = new Map();
  const asked = [];
  const client = {
    getFragments: (level) => store[level],
    getFragment: (level, sn) => store[level] ? store[level][sn] : null,
    makeFragment: (level, sn, fragment) => {
      (store[level] ||= [])[sn] = fragment;
    },
    downloadManager: {
      downloaderLimit: () => 2,
      getEntry: (context) => entries.get(context.url) ?? null,
      getFile(details, callbacks) {
        asked.push(details);
        const data = files.get(details.url);
        if (data === undefined) {
          callbacks.onFail({});
        } else {
          callbacks.onSuccess({url: details.url, getDataFromBlob: async () => data});
        }
        return {abort() {}};
      },
    },
  };
  const player = Object.assign(Object.create(HLSPlayer.prototype), {
    client,
    source: {url: `${SITE}/master.m3u8`, headers: {'X-Token': 'secret'}},
    variableList: null,
    hls: {audioTracks, levels, audioTrack, currentLevel: 0, loadLevel: 0},
    fragmentRequester: {
      requestFragment(fragment, callbacks) {
        const url = fragment.getContext().url;
        asked.push({url});
        const data = files.get(url);
        entries.set(url, {getData: async () => new Blob([data]), getDataFromBlob: async () => data.slice().buffer});
        fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
        callbacks.onSuccess({url, data: undefined});
        return {abort() {}};
      },
    },
  });
  return {player, store, asked};
}

/**
 * Stores a level's playlist as HLSPlayer.trackUpdated does once hls.js has loaded it.
 * @param {Object} player
 * @param {string} url
 * @param {string} text
 * @param {number} trackID - 0 a level, 1 an audio track.
 * @param {number} index
 * @return {Object} The details.
 */
function storePlayed(player, url, text, trackID, index) {
  const details = M3U8Parser.parseLevelPlaylist(text, url, index, trackID ? PlaylistLevelType.AUDIO : PlaylistLevelType.MAIN, 0, null);
  details.trackID = trackID;
  storeLevel(player.client, details, (level) => player.getIdentifier(trackID, level));
  return details;
}

const options = () => ({onProgress: () => {}, registerCancel: () => {}});

describe('HLS: an audio rendition that never played', () => {
  const tracks = [
    {url: `${SITE}/audio/en.m3u8`, lang: 'en', name: 'English', audioCodec: 'mp4a.40.2'},
    {url: `${SITE}/audio/de.m3u8`, lang: 'de', name: 'Deutsch', audioCodec: 'mp4a.40.2'},
  ];
  const files = new Map([
    [`${SITE}/audio/de.m3u8`, playlist(['de/0.ts', 'de/1.ts', 'de/2.ts'])],
    [`${SITE}/audio/de/0.ts`, tsSegment(10)],
    [`${SITE}/audio/de/1.ts`, tsSegment(12)],
    [`${SITE}/audio/de/2.ts`, tsSegment(14)],
  ]);

  it('reads its playlist, stores its segments under its level and saves its sound alone', async () => {
    const {player, store, asked} = hlsPlayer({audioTracks: tracks, files});
    expect(player.canSaveAudio('1:1')).toEqual({canSave: true, isComplete: false});

    const result = await player.saveAudioTrack('1:1', options());

    // The playlist with the source's headers (its own site), as text.
    expect(asked[0]).toEqual({url: `${SITE}/audio/de.m3u8`, responseType: 'text', headers: {'X-Token': 'secret'}});
    expect(asked.slice(1).map((request) => request.url)).toEqual(['0', '1', '2'].map((n) => `${SITE}/audio/de/${n}.ts`));
    // Stored as hls.js's own load of it would be: a later switch to it finds them.
    expect(store['1:1'].map((fragment) => [fragment.start, fragment.end])).toEqual([[0, 2], [2, 4], [4, 6]]);
    expect(store['1:0']).toBeUndefined();

    expect(result.extension).toBe('m4a');
    const saved = await tracksOf(result.blob);
    expect(saved.map((track) => [track.type, track.codec])).toEqual([['audio', 'aac']]);
    expect(saved[0].packets.length).toBe(3 * FRAMES);
    result.release();
  });

  it('reads a playlist once: saved again, its stored segments serve', async () => {
    const {player, asked} = hlsPlayer({audioTracks: tracks, files});
    await player.saveAudioTrack('1:1', options());
    const count = asked.length;
    await player.saveAudioTrack('1:1', options());
    expect(asked.slice(count).map((request) => request.url)).not.toContain(`${SITE}/audio/de.m3u8`);
    expect(player.canSaveAudio('1:1')).toEqual({canSave: true, isComplete: true});
  });

  it('fails when the playlist cannot be loaded', async () => {
    const {player} = hlsPlayer({audioTracks: tracks, files: new Map()});
    await expect(player.saveAudioTrack('1:1', options())).rejects.toThrow('could not be loaded');
  });

  it('refuses a delta playlist before storing fragments or fetching segments', async () => {
    const url = tracks[1].url;
    const delta = playlist(['de/1.ts']).replace('#EXTINF:', '#EXT-X-SKIP:SKIPPED-SEGMENTS=1\n#EXTINF:');
    const {player, store, asked} = hlsPlayer({audioTracks: tracks, files: new Map([[url, delta]])});

    await expect(player.saveAudioTrack('1:1', options())).rejects.toThrow('skips segments');
    expect(store['1:1']).toBeUndefined();
    expect(asked.map((request) => request.url)).toEqual([url]);
  });
  it.each([false, true])('cancels a pending playlist even without an abort notification (already cancelled: %s)',
      async (alreadyCancelled) => {
        const {player, store} = hlsPlayer({audioTracks: tracks, files});
        // Releasing a watcher does not notify it when another consumer still holds the download.
        const abort = vi.fn();
        vi.spyOn(player.client.downloadManager, 'getFile').mockReturnValue({abort});
        const registerCancel = vi.fn((cancel) => {
          if (alreadyCancelled) cancel();
        });
        const saving = player.saveAudioTrack('1:1', {...options(), registerCancel});
        expect(registerCancel).toHaveBeenCalledTimes(1);
        if (!alreadyCancelled) registerCancel.mock.calls[0][0]();
        await expect(saving).rejects.toThrow('Cancelled');
        expect(abort).toHaveBeenCalledTimes(1);
        expect(store['1:1']).toBeUndefined();
      });

  it('refuses one of a live stream: its window moves on with the stream', () => {
    const {player} = hlsPlayer({audioTracks: tracks, files, levels: [{details: {totalduration: 6, live: true}}]});
    expect(player.canSaveAudio('1:1')).toEqual({canSave: false, isComplete: false, live: true});
    storePlayed(player, `${SITE}/audio/en.m3u8`, playlist(['en/0.ts'], {live: true}), 1, 0);
    expect(player.canSaveAudio('1:0')).toEqual({canSave: true, isComplete: false});
  });

  it('knows no id the stream does not have', () => {
    const {player} = hlsPlayer({audioTracks: tracks, files});
    expect(hlsAudioSource(player, '1:5')).toBe(null);
    expect(hlsAudioSource(player, '0:0')).toBe(null);
    expect(player.canSaveAudio('1:5')).toEqual({canSave: false, isComplete: false});
  });
});

describe('HLS: an fMP4 audio rendition', () => {
  it('joins its init segment and fragments into an audio file, packet for packet', async () => {
    const source = await makeMp4({audio: [{codec: 'aac', language: 'eng', marker: 0x33, seconds: 4}], video: false, fastStart: 'fragmented'});
    const {init, fragments} = cutFragments(source);
    expect(fragments.length).toBeGreaterThan(1);
    const files = new Map([
      [`${SITE}/audio/en.m3u8`, playlist(fragments.map((_, i) => `en/${i}.m4s`), {map: 'en/init.mp4'})],
      [`${SITE}/audio/en/init.mp4`, init],
      ...fragments.map((fragment, i) => [`${SITE}/audio/en/${i}.m4s`, fragment]),
    ]);
    const {player} = hlsPlayer({
      audioTracks: [{url: `${SITE}/audio/en.m3u8`, lang: 'en', name: 'English', audioCodec: 'mp4a.40.2'}],
      audioTrack: -1,
      files,
    });

    const result = await player.saveAudioTrack('1:0', options());
    const saved = await tracksOf(result.blob);
    const original = await tracksOf(source);
    expect(saved.map((track) => track.codec)).toEqual(['aac']);
    expect(saved[0].packets).toEqual(original[0].packets);
  });
});

describe('HLS: the sound inside the level\'s segments', () => {
  it('demuxes it out of a transport stream that carries the picture too', async () => {
    const files = new Map([
      [`${SITE}/video/0.ts`, tsSegment(1.4, true)],
      [`${SITE}/video/1.ts`, tsSegment(3.4, true)],
    ]);
    const {player} = hlsPlayer({audioTracks: [], audioTrack: -1, files});
    storePlayed(player, `${SITE}/video/main.m3u8`, playlist(['0.ts', '1.ts']), 0, 0);
    expect(hlsAudioSource(player, null)).toMatchObject({rendition: false, identifier: '0:0'});
    expect(player.canSaveAudio(null)).toEqual({canSave: true, isComplete: false});

    const result = await player.saveAudioTrack(null, options());
    const saved = await tracksOf(result.blob);
    expect(saved.map((track) => [track.type, track.codec])).toEqual([['audio', 'aac']]);
    expect(saved[0].packets.length).toBe(2 * FRAMES);
  });

  it('takes it from there for a rendition without a playlist of its own', () => {
    const {player} = hlsPlayer({audioTracks: [{url: '', lang: 'en', name: 'Main', audioCodec: 'mp4a.40.2'}], files: new Map()});
    storePlayed(player, `${SITE}/video/main.m3u8`, playlist(['0.ts']), 0, 0);
    expect(hlsAudioSource(player, '1:0')).toMatchObject({rendition: false, identifier: '0:0'});
  });
});
