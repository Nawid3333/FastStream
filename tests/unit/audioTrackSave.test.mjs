import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// One audio track saved as a file of its own (the audio menu's download): its name, which track, and only that
// track's packets in the file. The MP4 player's file and a direct file go through the real Mediabunny and the
// save's MP4 writer, with an in-memory blob store; the files are made by Mediabunny too (helpers/mediaFiles.mjs).

const stores = [];

vi.mock('../../chrome/player/modules/FSBlob.mjs', () => ({
  FSBlob: class {
    constructor() {
      stores.push(this);
      this.blobs = new Map();
      this.next = 0;
      this.closed = false;
    }
    createBlob(data) {
      const id = 'piece' + this.next++;
      this.blobs.set(id, new Blob([data]));
      return id;
    }
    getBlob(id) {
      return this.blobs.get(id);
    }
    close(removeFiles) {
      this.closed = true;
      this.removedFiles = !!removeFiles;
    }
  },
}));

const {audioFileName, allDownloaded, hasMedia, mediaFragments} = await import('../../chrome/player/players/AudioTrackSave.mjs');
const {Remuxer, audioContainer} = await import('../../chrome/player/modules/remux/remuxer.mjs');
const {StoredFileReader, boundedMp4Source, canSaveMp4Audio, mp4AudioIndex, saveMp4Audio} = await import('../../chrome/player/players/mp4/MP4AudioSave.mjs');
const {MP4Fragment} = await import('../../chrome/player/players/mp4/MP4Fragment.mjs');
const {DownloadStatus} = await import('../../chrome/player/enums/DownloadStatus.mjs');
const {default: DirectVideoPlayer} = await import('../../chrome/player/players/DirectVideoPlayer.mjs');
const mb = await import('../../chrome/player/modules/remux/mediabunny.mjs');
const {BufferSource} = mb;
const {makeMp4, tracksOf} = await import('./helpers/mediaFiles.mjs');

// A film with an AAC track and a Dolby (AC-3) one, which Firefox cannot play.
const AUDIO = [
  {codec: 'aac', language: 'eng', marker: 0x21},
  {codec: 'ac3', language: 'deu', name: 'Dolby'},
];

beforeEach(() => {
  stores.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * What a save is given: its progress, and its cancels.
 * @return {{options: Object, progress: number[], cancels: Array<() => void>}}
 */
function saveOptions() {
  const progress = [];
  const cancels = [];
  return {
    progress,
    cancels,
    options: {onProgress: (p) => progress.push(p), registerCancel: (cancel) => cancels.push(cancel)},
  };
}

describe('audioFileName', () => {
  it('names the file after the video and the track\'s language', () => {
    expect(audioFileName('clip', {language: 'en', label: 'English'})).toBe('clip.audio.en');
    expect(audioFileName('My_film', {language: 'pt-BR', label: ''})).toBe('My_film.audio.pt-BR');
  });

  it('takes the track\'s label without a language, and nothing without either', () => {
    expect(audioFileName('clip', {language: '', label: 'Director commentary'})).toBe('clip.audio.Director_commentary');
    expect(audioFileName('clip', {language: '', label: ''})).toBe('clip.audio');
    expect(audioFileName('clip', undefined)).toBe('clip.audio');
  });

  it('keeps out what a file name cannot hold, and a label that would make it long', () => {
    expect(audioFileName('clip', {label: 'a/b:c*?"<>| \u0007d'})).toBe('clip.audio.a_b_c_d');
    expect(audioFileName('clip', {label: '..hidden..'})).toBe('clip.audio.hidden');
    expect(audioFileName('clip', {label: 'x'.repeat(100)})).toBe('clip.audio.' + 'x'.repeat(40));
  });
});

describe('the fragments of a store level', () => {
  const fragment = (status) => ({status});
  const level = (...statuses) => statuses.map((status) => status === null ? undefined : fragment(status));

  it('counts as downloaded only with its init segment, and skips its holes', () => {
    const done = level(DownloadStatus.DOWNLOAD_COMPLETE, null, DownloadStatus.DOWNLOAD_COMPLETE);
    expect(allDownloaded(done)).toBe(true);
    done[-1] = fragment(DownloadStatus.WAITING);
    expect(allDownloaded(done)).toBe(false);
    expect(allDownloaded(level(DownloadStatus.DOWNLOAD_COMPLETE, DownloadStatus.DOWNLOAD_FAILED))).toBe(false);
  });

  it('has media only with a fragment besides its init segment', () => {
    const initOnly = [];
    initOnly[-1] = fragment(DownloadStatus.DOWNLOAD_COMPLETE);
    expect(hasMedia(initOnly)).toBe(false);
    expect(hasMedia(undefined)).toBe(false);
    const sparse = [];
    sparse[3] = fragment(DownloadStatus.WAITING);
    expect(hasMedia(sparse)).toBe(true);
    expect(mediaFragments(sparse)).toEqual([sparse[3]]);
  });
});

describe('Remuxer.copyAudio', () => {
  it('copies only the chosen track, packet for packet, Dolby too', async () => {
    const file = await makeMp4({audio: AUDIO});
    const before = await tracksOf(file);
    for (const [index, codec] of [[0, 'aac'], [1, 'ac3']]) {
      const remuxer = new Remuxer();
      const progress = [];
      remuxer.on('progress', (p) => progress.push(p));
      const {blob, extension} = await remuxer.copyAudio(new BufferSource(file), async (tracks) => tracks[index], 2);
      const after = await tracksOf(blob);
      expect(extension).toBe('m4a');
      expect(blob.type).toBe('audio/mp4');
      expect(after.map((track) => [track.type, track.codec])).toEqual([['audio', codec]]);
      const original = before.filter((track) => track.type === 'audio')[index];
      expect(after[0].packets).toEqual(original.packets);
      expect(progress.at(-1)).toBe(1);
      expect(stores.at(-1).closed).toBe(false);
      remuxer.release();
      expect(stores.at(-1).closed).toBe(true);
    }
  });

  it('fails for a track the file does not have, and lets go of what it wrote', async () => {
    const file = await makeMp4({audio: AUDIO.slice(0, 1)});
    await expect(new Remuxer().copyAudio(new BufferSource(file), async (tracks) => tracks[3], 2))
        .rejects.toThrow('no such audio track');
    expect(stores.at(-1).closed).toBe(true);
    expect(stores.at(-1).removedFiles).toBe(true);
  });

  it('ends as cancelled when the save is cancelled', async () => {
    const file = await makeMp4({audio: AUDIO.slice(0, 1)});
    const {options, cancels} = saveOptions();
    const remuxer = new Remuxer(options.registerCancel);
    const copy = remuxer.copyAudio(new BufferSource(file), async (tracks) => {
      cancels.forEach((cancel) => cancel());
      return tracks[0];
    }, 2);
    await expect(copy).rejects.toThrow('Cancelled');
  });

  it('writes a codec MP4 has no sample entry for into a MOV', async () => {
    expect(audioContainer('aac')).toEqual({container: 'mp4', extension: 'm4a'});
    expect(audioContainer('ac3')).toEqual({container: 'mp4', extension: 'm4a'});
    expect(audioContainer('dts')).toEqual({container: 'mp4', extension: 'm4a'});
    expect(audioContainer('ulaw')).toEqual({container: 'mov', extension: 'mov'});
    expect(audioContainer('pcm-u8')).toEqual({container: 'mov', extension: 'mov'});

    // Two seconds of telephone sound in a WAV.
    const target = new mb.BufferTarget();
    const output = new mb.Output({format: new mb.WavOutputFormat(), target});
    const source = new mb.EncodedAudioPacketSource('ulaw');
    output.addAudioTrack(source);
    await output.start();
    for (let i = 0; i < 20; i++) {
      await source.add(new mb.EncodedPacket(new Uint8Array(800).fill(i), 'key', i * 0.1, 0.1),
          i ? undefined : {decoderConfig: {codec: 'ulaw', sampleRate: 8000, numberOfChannels: 1}});
    }
    await output.finalize();
    const {blob, extension} = await new Remuxer().copyAudio(new BufferSource(new Uint8Array(target.buffer)), async (tracks) => tracks[0], 2);
    expect([extension, blob.type]).toEqual(['mov', 'video/quicktime']);
    const after = await tracksOf(blob);
    expect(after.map((track) => [track.type, track.codec])).toEqual([['audio', 'ulaw']]);
    expect(after[0].packets.reduce((sum, packet) => sum + packet.byteLength, 0)).toBe(16000);
  });
});

describe('StoredFileReader', () => {
  const file = Uint8Array.from({length: 25}, (_, i) => i);
  const reader = (asked) => new StoredFileReader(10, async (index) => {
    asked.push(index);
    return file.slice(index * 10, index * 10 + 10);
  });

  it('reads across stored ranges, each fetched once while kept', async () => {
    const asked = [];
    const read = reader(asked);
    expect(Array.from(await read.read(8, 22))).toEqual(Array.from(file.subarray(8, 22)));
    expect(Array.from(await read.read(20, 25))).toEqual([20, 21, 22, 23, 24]);
    expect(asked).toEqual([0, 1, 2]);
  });

  it('fails for bytes past the last stored range\'s end', async () => {
    await expect(reader([]).read(20, 26)).rejects.toThrow('ends at 25');
  });

  it('rejects oversized reads before asking for any stored range', async () => {
    const asked = [];
    await expect(reader(asked).read(0, 33 * 1024 * 1024)).rejects.toThrow('MP4 read exceeds the 32 MiB limit');
    expect(asked).toEqual([]);
  });

  it('rejects an oversized parser slice before Mediabunny invokes the read callback', () => {
    const read = vi.fn();
    const source = boundedMp4Source(mb.CustomSource, {getSize: () => 64 * 1024 * 1024, read});
    expect(() => source._read(0, 33 * 1024 * 1024, 0, Infinity)).toThrow('MP4 read exceeds the 32 MiB limit');
    expect(read).not.toHaveBeenCalled();
  });
});

/**
 * MP4Player as its audio save sees it: the file in stored ranges the download manager fills when asked.
 * @param {Uint8Array} file
 * @param {Object} [options]
 * @param {number} [options.rangeSize]
 * @param {?number} [options.currentAudioTrack]
 * @param {number} [options.fileLength]
 * @return {Object}
 */
function mp4Player(file, {rangeSize = 4096, currentAudioTrack = 0, fileLength = file.byteLength} = {}) {
  const source = {url: 'https://media.example/film.mp4'};
  const fragments = [];
  for (let i = 0; i * rangeSize < file.byteLength; i++) {
    fragments.push(new MP4Fragment('0:0', i, source, i * rangeSize, Math.min((i + 1) * rangeSize, file.byteLength)));
  }
  const entries = new Map();
  const downloaded = [];
  return {
    fragments,
    downloaded,
    metaData: {audioTracks: [{codec: 'mp4a.40.2'}, {codec: 'ac-3'}]},
    currentAudioTrack,
    fileLength,
    duration: 2,
    getCurrentVideoLevelID: () => '0:0',
    getIndexes: (id) => ({trackID: parseInt(id.split(':')[0]), levelID: parseInt(id.split(':')[1])}),
    client: {
      getFragments: (level) => level === '0:0' ? fragments : undefined,
      downloadManager: {
        downloaderLimit: () => 2,
        getEntry: (context) => entries.get(context.rangeStart) ?? null,
      },
    },
    fragmentRequester: {
      requestFragment(fragment, callbacks) {
        downloaded.push(fragment.sn);
        const bytes = file.slice(fragment.rangeStart, fragment.rangeEnd);
        entries.set(fragment.rangeStart, {getData: async () => new Blob([bytes]), getDataFromBlob: async () => bytes.buffer});
        fragment.status = DownloadStatus.DOWNLOAD_COMPLETE;
        callbacks.onSuccess();
        return {abort() {}};
      },
    },
  };
}

describe('MP4Player: one audio track saved', () => {
  it('saves the track asked for, a Dolby one too, reading only the ranges it is in', async () => {
    // Half a second of picture between the sound's chunks, 200 kB: more than Mediabunny reads across.
    const file = await makeMp4({audio: AUDIO, pictureBytes: 40000});
    const original = (await tracksOf(file)).filter((track) => track.type === 'audio');
    const player = mp4Player(file, {rangeSize: 16384});
    const {options, progress} = saveOptions();
    const result = await saveMp4Audio(player, '1:1', options, 16384);

    const after = await tracksOf(result.blob);
    expect(result.extension).toBe('m4a');
    expect(after.map((track) => track.codec)).toEqual(['ac3']);
    expect(after[0].packets).toEqual(original[1].packets);
    // The picture's ranges in between are never downloaded.
    expect(player.downloaded.length).toBeGreaterThan(0);
    expect(player.downloaded.length).toBeLessThan(player.fragments.length);
    expect(new Set(player.downloaded).size).toBe(player.downloaded.length);
    // Nothing stays held for the save.
    expect(player.fragments.every((fragment) => fragment.references.length === 0)).toBe(true);
    expect(progress.at(-1)).toBe(1);
    result.release(true);
    expect(stores.at(-1).removedFiles).toBe(true);
  });

  it('saves the track that plays for none named, and reads a file whose index is at its end', async () => {
    const file = await makeMp4({audio: AUDIO, fastStart: false});
    const original = (await tracksOf(file)).filter((track) => track.type === 'audio');
    const player = mp4Player(file, {currentAudioTrack: 0});
    const result = await saveMp4Audio(player, null, saveOptions().options, 4096);
    const after = await tracksOf(result.blob);
    expect(after.map((track) => track.codec)).toEqual(['aac']);
    expect(after[0].packets).toEqual(original[0].packets);
  });

  it('knows which ids name an audio track of the file', () => {
    const player = mp4Player(new Uint8Array(10));
    expect(mp4AudioIndex(player, '1:1')).toBe(1);
    expect(mp4AudioIndex(player, '1:2')).toBe(null);
    expect(mp4AudioIndex(player, '0:0')).toBe(null);
    expect(mp4AudioIndex({...player, currentAudioTrack: null}, null)).toBe(0);
    expect(mp4AudioIndex({...player, metaData: {audioTracks: []}}, null)).toBe(null);
  });

  it('cannot save before the file\'s length is known, and says whether all is downloaded', () => {
    expect(canSaveMp4Audio(mp4Player(new Uint8Array(10), {fileLength: 0}), '1:0')).toEqual({canSave: false, isComplete: false});
    const player = mp4Player(new Uint8Array(10));
    expect(canSaveMp4Audio(player, '1:0')).toEqual({canSave: true, isComplete: false});
    player.fragments.forEach((fragment) => fragment.status = DownloadStatus.DOWNLOAD_COMPLETE);
    expect(canSaveMp4Audio(player, '1:0')).toEqual({canSave: true, isComplete: true});
    expect(canSaveMp4Audio(player, '1:4')).toEqual({canSave: false, isComplete: false});
  });

  it('stops its downloads when cancelled', async () => {
    const file = await makeMp4({audio: AUDIO});
    const player = mp4Player(file);
    const {options, cancels} = saveOptions();
    player.fragmentRequester.requestFragment = (fragment, callbacks) => {
      // Never answers: the save waits on the network until it is cancelled.
      setTimeout(() => cancels.forEach((cancel) => cancel()));
      return {abort: () => callbacks.onAbort()};
    };
    await expect(saveMp4Audio(player, '1:0', options, 4096)).rejects.toThrow('Cancelled');
    expect(player.fragments.every((fragment) => fragment.references.length === 0)).toBe(true);
  });
});

describe('DirectVideoPlayer: the audio track saved', () => {
  /**
   * @param {Object} source
   * @return {DirectVideoPlayer}
   */
  const player = (source) => Object.assign(Object.create(DirectVideoPlayer.prototype), {source, video: {duration: 2}});

  it('saves the track Firefox plays, the one marked default, read with the source\'s headers', async () => {
    const file = await makeMp4({audio: [{...AUDIO[0], default: false}, AUDIO[1]]});
    const asked = [];
    const result = await player({url: 'https://media.example/film.mp4', headers: {'X-Token': 'abc'}}).saveAudioTrack(null,
        saveOptions().options, (url, init) => {
          asked.push({url, init});
          return new BufferSource(file);
        });
    expect(asked).toEqual([{
      url: 'https://media.example/film.mp4',
      init: expect.objectContaining({requestInit: {headers: {'X-Token': 'abc'}, credentials: 'same-origin'}}),
    }]);
    // Gives up on a server that keeps refusing, as Mediabunny's own default never does.
    expect(asked[0].init.getRetryDelay(1)).toBe(1);
    expect(asked[0].init.getRetryDelay(3)).toBe(null);
    expect((await tracksOf(result.blob)).map((track) => track.codec)).toEqual(['ac3']);
  });

  it('offers only the sound that plays: Firefox\'s player has no choice of track', async () => {
    expect(player({url: 'https://media.example/film.mp4'}).canSaveAudio(null)).toEqual({canSave: true, isComplete: true});
    expect(player({url: 'https://media.example/film.mp4'}).canSaveAudio('1:0').canSave).toBe(false);
    expect(player(null).canSaveAudio(null).canSave).toBe(false);
    await expect(player({url: 'https://media.example/film.mp4'}).saveAudioTrack('1:0', saveOptions().options))
        .rejects.toThrow('no such audio track');
  });

  it('rejects playlist bytes served as a direct file', async () => {
    const url = 'https://media.example/film.mp4';
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('#EXTM3U\n', {headers: {'Content-Length': '8'}}));

    await expect(player({url, headers: {Authorization: 'Bearer test-token'}}).saveAudioTrack(null, saveOptions().options))
        .rejects.toThrow(mb.UnsupportedInputFormatError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(url);
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer test-token');
  });
});
