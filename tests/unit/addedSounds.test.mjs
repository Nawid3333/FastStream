import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {FSBlob} from '../../chrome/player/modules/FSBlob.mjs';
import {MP4Writer} from '../../chrome/player/modules/remux/mp4-writer.mjs';
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MkvOutputFormat,
  Output,
} from '../../chrome/player/modules/remux/mediabunny.mjs';

// Sounds added to a video from files (the sound menu): read into rows, a track copied out of a file with a picture or
// several sounds, played instead of the video's own, shifted, and gone with the next video.

vi.mock('../../chrome/player/modules/Localize.mjs', () => ({Localize: {getMessage: (key) => key}}));
vi.mock('../../chrome/player/network/IndexedDBManager.mjs', () => ({IndexedDBManager: class {}}));
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {}}));

const {AddedSounds, copySoundTrack, readSoundTracks, soundPlayability, soundCodecName, OWN_SOUND} =
  await import('../../chrome/player/ui/audio/AddedSounds.mjs');
const {addToVolumeSums, volumeOf} = await import('../../chrome/player/ui/audio/AudioSyncer.mjs');

/**
 * A WAV file of a 440 Hz tone.
 * @param {number} seconds
 * @return {File}
 */
function wavFile(seconds = 1) {
  const rate = 8000;
  const frames = rate * seconds;
  const bytes = new DataView(new ArrayBuffer(44 + frames * 2));
  const text = (at, value) => [...value].forEach((char, i) => bytes.setUint8(at + i, char.charCodeAt(0)));
  text(0, 'RIFF');
  bytes.setUint32(4, 36 + frames * 2, true);
  text(8, 'WAVEfmt ');
  bytes.setUint32(16, 16, true);
  bytes.setUint16(20, 1, true);
  bytes.setUint16(22, 1, true);
  bytes.setUint32(24, rate, true);
  bytes.setUint32(28, rate * 2, true);
  bytes.setUint16(32, 2, true);
  bytes.setUint16(34, 16, true);
  text(36, 'data');
  bytes.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) bytes.setInt16(44 + i * 2, Math.round(Math.sin(i / rate * 2 * Math.PI * 440) * 16000), true);
  return new File([bytes.buffer], 'tone.wav', {type: 'audio/wav'});
}

/**
 * A Matroska file with a picture and two AAC sound tracks (packets of made-up bytes: read and copied, never decoded).
 * @param {{start?: number}} [options] - start: seconds the second sound's first packet comes at.
 * @return {Promise<File>}
 */
async function filmFile({start = 0} = {}) {
  const output = new Output({format: new MkvOutputFormat(), target: new BufferTarget()});
  const video = new EncodedVideoPacketSource('vp9');
  const first = new EncodedAudioPacketSource('aac');
  const second = new EncodedAudioPacketSource('aac');
  output.addVideoTrack(video);
  output.addAudioTrack(first, {languageCode: 'eng'});
  output.addAudioTrack(second, {languageCode: 'deu', name: 'Kommentar'});
  await output.start();
  const audioConfig = {codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 48000, description: new Uint8Array([0x11, 0x90])};
  for (let i = 0; i < 50; i++) {
    const time = i * 0.04;
    await video.add(new EncodedPacket(new Uint8Array(20).fill(i), i === 0 ? 'key' : 'delta', time, 0.04),
        i === 0 ? {decoderConfig: {codec: 'vp09.00.10.08', codedWidth: 64, codedHeight: 64}} : undefined);
    await first.add(new EncodedPacket(new Uint8Array(12).fill(1), 'key', time, 0.04), i === 0 ? {decoderConfig: audioConfig} : undefined);
    await second.add(new EncodedPacket(new Uint8Array(12).fill(2), 'key', start + time, 0.04), i === 0 ? {decoderConfig: audioConfig} : undefined);
  }
  await output.finalize();
  return new File([output.target.buffer], 'film.mkv', {type: 'video/x-matroska'});
}

/**
 * Pieces kept in RAM as the FSBlob would keep them on disk (MP4Writer's createBlob and getBlob).
 * @return {Object}
 */
function memoryStore() {
  const pieces = new Map();
  let next = 0;
  return {
    createBlob(data) {
      const id = `piece${next++}`;
      pieces.set(id, new Blob([data.slice()]));
      return id;
    },
    getBlob: (id) => pieces.get(id),
  };
}

let ids = 0;
const nextId = () => `added-${++ids}`;

describe('the sounds of an added file', () => {
  it('plays a sound file of one track as it is', async () => {
    const [sound, ...rest] = await readSoundTracks(wavFile(), nextId);
    expect(rest).toEqual([]);
    expect(sound).toMatchObject({codec: 'pcm-s16', whole: true, playable: true, trackIndex: 0, language: null});
  });

  it('lists each sound of a file with a picture, with its language and name, to be copied out', async () => {
    const sounds = await readSoundTracks(await filmFile(), nextId);
    expect(sounds.map(({codec, language, name, whole, playable, trackIndex}) => ({codec, language, name, whole, playable, trackIndex}))).toEqual([
      {codec: 'aac', language: 'eng', name: null, whole: false, playable: true, trackIndex: 0},
      {codec: 'aac', language: 'deu', name: 'Kommentar', whole: false, playable: true, trackIndex: 1},
    ]);
    expect(new Set(sounds.map((sound) => sound.id)).size).toBe(2);
  });

  it('tries a file it cannot read as it is', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sounds = await readSoundTracks(new File([new Uint8Array(4000).fill(7)], 'sound.xyz'), nextId);
    expect(sounds).toHaveLength(1);
    expect(sounds[0]).toMatchObject({codec: null, whole: true, playable: true});
  });

  it('says which sounds Firefox cannot play, and which cannot be copied into an MP4', () => {
    expect(soundPlayability('eac3', true)).toEqual({playable: false, reason: 'player_audio_added_unplayable'});
    expect(soundPlayability('dts', false)).toEqual({playable: false, reason: 'player_audio_added_unplayable'});
    expect(soundPlayability('truehd', false).playable).toBe(false);
    expect(soundPlayability('vorbis', true)).toEqual({playable: true, reason: null});
    expect(soundPlayability('vorbis', false)).toEqual({playable: false, reason: 'player_audio_added_cannot_copy'});
    expect(soundPlayability('pcm-s16', false).playable).toBe(false);
    for (const codec of ['aac', 'mp3', 'opus', 'flac']) expect(soundPlayability(codec, false)).toEqual({playable: true, reason: null});
    // A sound Mediabunny does not know, in a file it reads: Firefox does not know it either.
    expect(soundPlayability(null, false).playable).toBe(false);
    expect(soundCodecName('eac3')).toBe('Dolby Digital Plus (E-AC-3)');
    expect(soundCodecName('truehd')).toBe('Dolby TrueHD');
    expect(soundCodecName('aac')).toBe('aac');
  });

  it('copies one sound out of the file, its packets as they were, and where it starts', async () => {
    const progress = vi.fn();
    const {blob, start} = await copySoundTrack(await filmFile({start: 0.5}), 1, memoryStore(), progress, () => false);
    expect(start).toBeCloseTo(0.5, 3);
    const input = new Input({source: new BlobSource(blob), formats: ALL_FORMATS});
    const tracks = await input.getAudioTracks();
    expect(tracks).toHaveLength(1);
    expect(await input.getVideoTracks()).toEqual([]);
    expect(tracks[0].codec).toBe('aac');
    const packets = [];
    for await (const packet of new EncodedPacketSink(tracks[0]).packets()) packets.push(packet);
    expect(packets).toHaveLength(50);
    expect(packets[0].timestamp).toBeCloseTo(0, 3);
    expect([...packets[0].data]).toEqual(new Array(12).fill(2));
    input.dispose();
  });

  it('stops a copy that was cancelled', async () => {
    await expect(copySoundTrack(await filmFile(), 0, memoryStore(), () => {}, () => true)).rejects.toThrow('Cancelled');
  });
});

describe('the added sounds of a video', () => {
  /** @type {Object} */
  let client;
  /** @type {InstanceType<typeof AddedSounds>} */
  let added;

  beforeEach(() => {
    vi.stubGlobal('URL', Object.assign(Object.create(URL), {createObjectURL: vi.fn(() => 'blob:sound'), revokeObjectURL: vi.fn()}));
    client = {updateSound: vi.fn(), options: {}};
    added = new AddedSounds(client);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('plays an added sound instead of the video\'s own, with its shift, and the own sound again', async () => {
    const [sound] = await added.addFile(wavFile());
    expect(await added.activate(sound.id)).toBe(true);
    expect(added.activeSource()).toMatchObject({url: 'blob:sound', mode: 'direct'});
    expect(client.updateSound).toHaveBeenCalledTimes(1);

    added.setShift(sound.id, 250.4);
    expect(added.activeShift()).toBe(250);
    // The own sound keeps a shift of its own.
    added.setShift(null, -40);
    expect(added.getShift(OWN_SOUND)).toBe(-40);
    expect(added.activeShift()).toBe(250);

    await added.activate(null);
    expect(added.activeSource()).toBe(null);
    expect(added.activeShift()).toBe(-40);
  });

  it('counts where a copied sound starts in its shift', async () => {
    const sounds = await added.addFile(await filmFile({start: 0.5}));
    const store = memoryStore();
    // The storage module wants a page: the copy is given its store here.
    vi.spyOn(added, 'prepare').mockImplementation(async (sound, cancelled) => {
      const copied = await copySoundTrack(sound.file, sound.trackIndex, store, () => {}, cancelled);
      sound.blob = copied.blob;
      sound.start = copied.start;
      sound.url = 'blob:copy';
      sound.source = /** @type {*} */ ({url: 'blob:copy'});
    });
    expect(await added.activate(sounds[1].id)).toBe(true);
    expect(added.activeShift()).toBeCloseTo(500, 0);
  });

  it.each([
    {name: 'source-relative', packetSize: (file) => file.size, sourceSize: (file) => file.size, accepted: 2},
    {name: 'absolute', packetSize: () => 128 * 1024 * 1024, sourceSize: () => 256 * 1024 * 1024, accepted: 1},
  ])('rejects a copy over its $name budget before queuing another packet', async ({packetSize, sourceSize, accepted}) => {
    const file = await filmFile();
    const [sound] = await added.addFile(file);
    client.options.bufferToDisk = false;
    const failed = vi.fn();
    added.on('failed', failed);
    const size = sourceSize(file);
    const data = new Uint8Array(packetSize(file));
    // Keep the real file and track setup. Inject packet payloads at the demuxer boundary
    // and observe the writer without allocating the resulting MP4.
    // BlobSource's constructor must see the true size so its reads stay within the fixture.
    const reportedSize = vi.spyOn(file, 'size', 'get').mockReturnValueOnce(file.size).mockReturnValue(size);
    const packets = vi.spyOn(EncodedPacketSink.prototype, 'packets').mockImplementation(async function* () {
      for (let i = 0; i < 3; i++) yield new EncodedPacket(data, 'key', i, 1);
    });
    const add = vi.spyOn(MP4Writer.prototype, 'add').mockResolvedValue(undefined);
    const cancel = vi.spyOn(MP4Writer.prototype, 'cancel');
    const close = vi.spyOn(FSBlob.prototype, 'close');
    try {
      expect(await added.activate(sound.id)).toBe(false);
      expect(add).toHaveBeenCalledTimes(accepted);
      expect(cancel).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledWith(true);
      expect(failed).toHaveBeenCalledWith(sound, new Error('The sound track exceeds the copy size limit'));
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    } finally {
      for (const spy of [reportedSize, packets, add, cancel, close]) spy.mockRestore();
    }
  });

  it('does not play a sound Firefox cannot play', async () => {
    const [sound] = await added.addFile(wavFile());
    sound.playable = false;
    expect(await added.activate(sound.id)).toBe(false);
    expect(client.updateSound).not.toHaveBeenCalled();
  });

  it('goes back to the video\'s own sound when the added one fails, and says so', async () => {
    const [sound] = await added.addFile(wavFile());
    await added.activate(sound.id);
    const failed = vi.fn();
    added.on('failed', failed);
    added.failed(new Error('decode'));
    expect(added.activeId).toBe(null);
    expect(failed).toHaveBeenCalledWith(sound, expect.any(Error));
    expect(client.updateSound).toHaveBeenCalledTimes(2);
  });

  it('removes a sound, the one playing too', async () => {
    const [sound] = await added.addFile(wavFile());
    await added.activate(sound.id);
    added.setShift(sound.id, 100);
    // A copy's pieces go with it.
    const store = {close: vi.fn()};
    sound.store = store;
    added.remove(sound.id);
    await vi.waitFor(() => expect(store.close).toHaveBeenCalledWith(true));
    expect(added.sounds).toEqual([]);
    expect(added.activeId).toBe(null);
    expect(added.getShift(sound.id)).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:sound');
    expect(client.updateSound).toHaveBeenCalledTimes(3);
  });

  it('forgets every sound and shift for the next video, and a file read across it', async () => {
    const [sound] = await added.addFile(wavFile());
    await added.activate(sound.id);
    added.setShift(null, 80);
    const reading = added.addFile(wavFile());
    const cleared = vi.fn();
    added.on('cleared', cleared);
    added.clear();
    expect(cleared).toHaveBeenCalled();
    expect(await reading).toEqual([]);
    expect(added.sounds).toEqual([]);
    expect(added.activeId).toBe(null);
    expect(added.getShift(null)).toBe(0);
  });
});

describe('the added sound\'s volume line', () => {
  it('measures a sound in tenths of a second, as the analyzer does', () => {
    const sums = new Map();
    const rate = 1000;
    // 0.1 s of a full-scale square, then 0.1 s of silence.
    const plane = new Float32Array(200).map((_, i) => (i < 100 ? (i % 2 ? 1 : -1) : 0));
    addToVolumeSums([plane], rate, 2, sums);
    expect([...sums.keys()]).toEqual([20, 21]);
    expect(volumeOf(sums.get(20))).toBeCloseTo(0, 5);
    expect(volumeOf(sums.get(21))).toBe(-70);
    expect(volumeOf([0, 0])).toBe(-70);
  });
});
