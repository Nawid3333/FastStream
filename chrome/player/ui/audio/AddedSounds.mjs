// @ts-check
import {PlayerModes} from '../../enums/PlayerModes.mjs';
import {EventEmitter} from '../../modules/eventemitter.mjs';
import {EnvUtils} from '../../utils/EnvUtils.mjs';
import {VideoSource} from '../../VideoSource.mjs';
import {codecName} from '../UnplayableAudio.mjs';

// What the video's own sound is known by among the shifts.
export const OWN_SOUND = 'own';

// Mediabunny's codec names, as UnplayableAudio.mjs names them.
const CODEC_KEYS = new Map([['ac3', 'ac-3'], ['eac3', 'ec-3'], ['dts', 'dtsc'], ['truehd', 'mlpa']]);
// What Firefox's own player plays, and of it what a fragmented MP4 holds for it.
const FIREFOX_PLAYS = /^(aac|mp3|opus|vorbis|flac|pcm-|ulaw|alaw)/;
const COPIES_TO_MP4 = new Set(['aac', 'mp3', 'opus', 'flac']);
// A copy waits for the file after this many packets: the muxer's queue stays short.
const PACKETS_PER_WAIT = 256;
// A track copy can stay in RAM even when disk storage was requested.
const MAX_COPY_BYTES = 256 * 1024 * 1024;
const MAX_COPY_EXPANSION = 2;
// Budget for muxer bookkeeping too, even for empty packets.
const COPY_BYTES_PER_PACKET = 64;

/**
 * A sound track added from a file: one per sound track the file has.
 * @typedef {{
 *   id: string,
 *   file: File,
 *   name: ?string,
 *   language: ?string,
 *   codec: ?string,
 *   playable: boolean,
 *   reason: ?string,
 *   trackIndex: number,
 *   whole: boolean,
 *   blob: ?Blob,
 *   url: ?string,
 *   source: ?VideoSource,
 *   start: number,
 *   store: ?import('../../modules/FSBlob.mjs').FSBlob,
 * }} AddedSound
 * - name: the track's own name; language: its language code, none for 'und'.
 * - codec: Mediabunny's name for it (aac, opus, eac3...); null when unknown.
 * - reason: why it cannot play, said in its row.
 * - whole: the file plays as it is (a sound file with one track); else the track is copied out first.
 * - blob, url, source: what plays, once it is ready.
 * - start: seconds after the file's start its first sound comes, which a copy (starting at 0) leaves out.
 * - store: where a copy's pieces are (on disk), deleted with the sound.
 */

/**
 * @param {?string} codec - Mediabunny's name.
 * @return {string}
 */
export function soundCodecName(codec) {
  if (!codec) return '';
  return codecName(CODEC_KEYS.get(codec) || codec);
}

/**
 * Whether Firefox plays a sound, and how: as its file is, or copied out of it.
 * @param {?string} codec
 * @param {boolean} whole - It plays as its file is.
 * @return {{playable: boolean, reason: ?string}} reason: a message key, with the codec's name for $1.
 */
export function soundPlayability(codec, whole) {
  if (!codec) {
    // Mediabunny knows every sound Firefox plays: one it does not know, Firefox does not play either. A file
    // Mediabunny cannot read at all is tried as it is (whole).
    return whole ? {playable: true, reason: null} : {playable: false, reason: 'player_audio_added_unplayable'};
  }
  if (!FIREFOX_PLAYS.test(codec)) return {playable: false, reason: 'player_audio_added_unplayable'};
  if (!whole && !COPIES_TO_MP4.has(codec)) return {playable: false, reason: 'player_audio_added_cannot_copy'};
  return {playable: true, reason: null};
}

/**
 * The sound tracks of a file, as rows of the sound menu. A file Mediabunny cannot read is one row, tried as it is.
 * @param {File} file
 * @param {() => string} nextId
 * @return {Promise<AddedSound[]>}
 */
export async function readSoundTracks(file, nextId) {
  /** @type {?import('../../modules/remux/mediabunny.mjs').Input} */
  let input = null;
  /** @type {Array<{codec: ?string, name: ?string, language: ?string}>} */
  let tracks;
  let hasPicture = false;
  // Mediabunny (1.6 MB) only once a sound is added: the client makes AddedSounds at every start. Outside the try: a
  // module that does not load is an error (the menu says so), not a file Firefox should try as it is.
  const {ALL_FORMATS, BlobSource, Input} = await import('../../modules/remux/mediabunny.mjs');
  try {
    input = new Input({source: new BlobSource(file), formats: ALL_FORMATS});
    const audioTracks = await input.getAudioTracks();
    hasPicture = (await input.getVideoTracks()).length > 0;
    tracks = await Promise.all(audioTracks.map(async (track) => {
      const language = await track.getLanguageCode();
      return {codec: track.codec, name: await track.getName(), language: language && language !== 'und' ? language : null};
    }));
  } catch (e) {
    console.warn('Mediabunny cannot read the added file; Firefox tries it as it is', e);
    tracks = [{codec: null, name: null, language: null}];
    hasPicture = false;
  } finally {
    input?.dispose();
  }
  const whole = !hasPicture && tracks.length === 1;
  return tracks.map((track, trackIndex) => ({
    id: nextId(),
    file,
    ...track,
    ...soundPlayability(track.codec, whole),
    trackIndex,
    whole,
    blob: null,
    url: null,
    source: null,
    start: 0,
    store: null,
  }));
}

/**
 * Copies one sound track of a file into a fragmented MP4, its pieces on disk (MP4Writer).
 * @param {File} file
 * @param {number} trackIndex
 * @param {import('../../modules/FSBlob.mjs').FSBlob} store
 * @param {(fraction: number) => void} onProgress
 * @param {() => boolean} cancelled
 * @return {Promise<{blob: Blob, start: number}>}
 */
export async function copySoundTrack(file, trackIndex, store, onProgress, cancelled) {
  const [{ALL_FORMATS, BlobSource, EncodedPacketSink, Input}, {MP4Writer}] = await Promise.all([
    import('../../modules/remux/mediabunny.mjs'),
    import('../../modules/remux/mp4-writer.mjs'),
  ]);
  const input = new Input({source: new BlobSource(file), formats: ALL_FORMATS});
  /** @type {?import('../../modules/remux/mp4-writer.mjs').MP4Writer} */
  let writer = null;
  try {
    const track = (await input.getAudioTracks())[trackIndex];
    if (!track) throw new Error('The sound track is gone from the file');
    const decoderConfig = await track.getDecoderConfig();
    let duration = 0;
    try {
      duration = await input.computeDuration();
    } catch (e) {
      // No progress then: the copy goes on.
    }
    writer = new MP4Writer(store, {video: null, audio: track.codec});
    await writer.start();
    /** @type {?number} */
    let start = null;
    let count = 0;
    let payloadBytes = 0;
    const maxPayloadBytes = file.size * MAX_COPY_EXPANSION;
    let lastShown = 0;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      if (cancelled()) throw new Error('Cancelled');
      payloadBytes += packet.data.byteLength;
      if (payloadBytes > maxPayloadBytes || payloadBytes + (count + 1) * COPY_BYTES_PER_PACKET > MAX_COPY_BYTES) {
        throw new Error('The sound track exceeds the copy size limit');
      }
      if (start === null) start = packet.timestamp;
      const added = writer.add('audio', packet, count === 0 ? {decoderConfig} : undefined);
      count++;
      if (count % PACKETS_PER_WAIT === 0) {
        await added;
      } else {
        // finalize() throws the first error the file hit.
        added.catch(() => {});
      }
      if (duration > 0 && packet.timestamp - lastShown >= 5) {
        lastShown = packet.timestamp;
        onProgress(Math.min(1, packet.timestamp / duration));
      }
    }
    if (count === 0) throw new Error('The sound track has no sound');
    if (cancelled()) throw new Error('Cancelled');
    const blob = await writer.finalize();
    writer = null;
    return {blob, start: Math.max(0, start || 0)};
  } finally {
    await writer?.cancel().catch(() => {});
    input.dispose();
  }
}

/**
 * Deletes a copy's pieces.
 * @param {import('../../modules/FSBlob.mjs').FSBlob} store
 */
function closeStore(store) {
  Promise.resolve().then(() => store.close(true)).catch((e) => console.warn('Could not remove a copied sound', e));
}

/**
 * The sounds added to the video from files, which of them plays, and each sound's shift. They belong to one video:
 * cleared when the next comes, kept across its player's rebuilds (recovery, a quality switch).
 */
export class AddedSounds extends EventEmitter {
  /** @param {import('../../FastStreamClient.mjs').FastStreamClient} client */
  constructor(client) {
    super();
    this.client = client;
    /** @type {AddedSound[]} */
    this.sounds = [];
    /** @type {?string} The added sound playing; null for the video's own. */
    this.activeId = null;
    /** @type {Map<string, number>} Milliseconds each sound plays later than as it is (OWN_SOUND for the video's). */
    this.shifts = new Map();
    /** @type {?string} The sound being copied out of its file. */
    this.preparingId = null;
    this.generation = 0;
    this.lastId = 0;
  }

  /**
   * Reads a file's sound tracks into the list. One playable sound from it starts playing at once; with several,
   * the menu lists them to choose from.
   * @param {File} file
   * @return {Promise<AddedSound[]>}
   */
  async addFile(file) {
    const generation = this.generation;
    const sounds = await readSoundTracks(file, () => `added-${++this.lastId}`);
    if (generation !== this.generation) return [];
    this.sounds.push(...sounds);
    this.emit('changed');
    return sounds;
  }

  /**
   * @param {?string} id
   * @return {?AddedSound}
   */
  get(id) {
    return this.sounds.find((sound) => sound.id === id) || null;
  }

  /** @return {?AddedSound} */
  active() {
    return this.get(this.activeId);
  }

  /**
   * Plays an added sound instead of the video's own (null: the own sound again). A sound in a file with a picture or
   * several sounds is copied out first, once.
   * @param {?string} id
   * @return {Promise<boolean>} Whether it plays now.
   */
  async activate(id) {
    if (id === null) {
      this.activeId = null;
      this.preparingId = null;
      this.emit('changed');
      this.client.updateSound();
      return true;
    }
    const sound = this.get(id);
    if (!sound || !sound.playable) return false;
    if (!sound.source) {
      const generation = this.generation;
      this.preparingId = id;
      this.emit('changed');
      try {
        await this.prepare(sound, () => generation !== this.generation || this.preparingId !== id);
      } catch (e) {
        if (generation !== this.generation || this.preparingId !== id) return false;
        this.preparingId = null;
        this.emit('changed');
        this.emit('failed', sound, e);
        return false;
      }
      if (generation !== this.generation || this.preparingId !== id) {
        // Removed or cleared while it was copied: its copy goes too.
        if (!this.sounds.includes(sound)) this.release(sound);
        return false;
      }
      this.preparingId = null;
    }
    this.activeId = id;
    this.emit('changed');
    this.client.updateSound();
    return true;
  }

  /**
   * @param {AddedSound} sound
   * @param {() => boolean} cancelled
   */
  async prepare(sound, cancelled) {
    if (sound.whole) {
      sound.blob = sound.file;
    } else {
      // Loaded when first needed: the storage modules want a page around them.
      const {FSBlob} = await import('../../modules/FSBlob.mjs');
      if (cancelled()) throw new Error('Cancelled');
      const store = new FSBlob({memoryOnly: EnvUtils.isIncognito() || this.client.options?.bufferToDisk === false});
      try {
        const copied = await copySoundTrack(sound.file, sound.trackIndex, store,
            (fraction) => this.emit('progress', sound, fraction), cancelled);
        if (cancelled()) throw new Error('Cancelled');
        sound.blob = copied.blob;
        sound.start = copied.start;
        sound.store = store;
      } catch (e) {
        closeStore(store);
        throw e;
      }
    }
    sound.url = URL.createObjectURL(sound.blob);
    sound.source = new VideoSource(sound.url, {}, PlayerModes.DIRECT);
  }

  /**
   * Its player failed: the video's own sound plays again.
   * @param {*} error
   */
  failed(error) {
    const sound = this.active();
    if (!sound) return;
    this.activeId = null;
    this.emit('changed');
    this.emit('failed', sound, error);
    this.client.updateSound();
  }

  /** @param {string} id */
  remove(id) {
    const sound = this.get(id);
    if (!sound) return;
    if (this.preparingId === id) this.preparingId = null;
    this.sounds = this.sounds.filter((other) => other !== sound);
    this.shifts.delete(id);
    const wasActive = this.activeId === id;
    if (wasActive) this.activeId = null;
    this.release(sound);
    this.emit('changed');
    if (wasActive) this.client.updateSound();
  }

  /**
   * @param {?string} [id] - An added sound's; OWN_SOUND or none for the video's own.
   * @return {number} Milliseconds it plays later than as it is.
   */
  getShift(id) {
    return this.shifts.get(id || OWN_SOUND) || 0;
  }

  /**
   * @param {?string} id - As getShift.
   * @param {number} shift
   */
  setShift(id, shift) {
    this.shifts.set(id || OWN_SOUND, Math.round(shift));
    this.client.updateSound();
  }

  /** @return {?VideoSource} What plays instead of the video's own sound. */
  activeSource() {
    return this.active()?.source || null;
  }

  /**
   * Milliseconds the sound playing plays later than the video's own sound as the options set it.
   * @return {number}
   */
  activeShift() {
    const sound = this.active();
    if (!sound) return this.getShift(OWN_SOUND);
    return this.getShift(sound.id) + sound.start * 1000;
  }

  /** @param {AddedSound} sound */
  release(sound) {
    if (sound.url) URL.revokeObjectURL(sound.url);
    sound.url = null;
    sound.source = null;
    sound.blob = null;
    if (sound.store) closeStore(sound.store);
    sound.store = null;
  }

  /** The next video: none of these belongs to it. */
  clear() {
    this.generation++;
    const hadSound = this.activeId !== null;
    this.sounds.forEach((sound) => this.release(sound));
    this.sounds = [];
    this.activeId = null;
    this.preparingId = null;
    this.shifts.clear();
    this.emit('cleared');
    this.emit('changed');
    if (hadSound) this.client.updateSound();
  }
}
