// @ts-check
// One audio track of an MP4 file saved as a file of its own (MP4Player.saveAudioTrack).
import {ReferenceTypes} from '../../enums/ReferenceTypes.mjs';
import {SaveFragmentFetcher} from '../SaveFragmentFetcher.mjs';
import {allDownloaded} from '../AudioTrackSave.mjs';

/** @typedef {import('./MP4Player.mjs').default} MP4Player */
/** @typedef {import('./MP4Fragment.mjs').MP4Fragment} MP4Fragment */

// MP4Player's level ids: '<track kind>:<index>', 1 its audio tracks.
const AUDIO_TRACK = 1;

// Allow reads of large MP4 indexes, while bounding each contiguous allocation independently of the file length.
const MAX_READ_BYTES = 32 * 1024 * 1024;

/** @param {number} start @param {number} end */
function checkReadRange(start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    throw new RangeError('Invalid MP4 read range');
  }
  if (end - start > MAX_READ_BYTES) {
    throw new RangeError('MP4 read exceeds the 32 MiB limit');
  }
}

/** @typedef {typeof import('../../modules/remux/mediabunny.mjs').CustomSource} CustomSourceClass */

/**
 * @param {CustomSourceClass} CustomSource
 * @param {ConstructorParameters<CustomSourceClass>[0]} options
 * @return {InstanceType<CustomSourceClass>}
 */
export function boundedMp4Source(CustomSource, options) {
  // Mediabunny 1.66.5 allocates the slice inside _read, before calling options.read.
  // The internal hook is omitted from its public types.
  const source = /** @type {InstanceType<CustomSourceClass> & {
    _read: (start: number, end: number, min: number, max: number) => unknown
  }} */ (new CustomSource(options));
  if (typeof source._read !== 'function') throw new Error('Mediabunny read hook is unavailable');
  const read = source._read.bind(source);
  source._read = (start, end, min, max) => {
    checkReadRange(start, end);
    return read(start, end, min, max);
  };
  return source;
}

/**
 * Reads byte ranges of a file out of its stored ranges (MP4Player's fragments, one every `size` bytes), each fetched
 * when first needed. A track's samples are read in file order, so the last few ranges are kept.
 */
export class StoredFileReader {
  /**
   * @param {number} size - Bytes per stored range.
   * @param {(index: number) => Promise<Uint8Array>} bytesOf - A range's bytes.
   * @param {number} [kept] - How many ranges to keep.
   */
  constructor(size, bytesOf, kept = 3) {
    this.size = size;
    this.bytesOf = bytesOf;
    this.kept = kept;
    // In the order they were first asked for: the oldest goes first.
    /** @type {Map<number, Promise<Uint8Array>>} */
    this.ranges = new Map();
  }

  /**
   * @param {number} index
   * @return {Promise<Uint8Array>}
   */
  range(index) {
    let bytes = this.ranges.get(index);
    if (!bytes) {
      bytes = this.bytesOf(index);
      this.ranges.set(index, bytes);
      // A failed read is not kept: asked for again, it is fetched again.
      bytes.catch(() => this.ranges.delete(index));
      while (this.ranges.size > this.kept) {
        this.ranges.delete(/** @type {number} */ (this.ranges.keys().next().value));
      }
    }
    return bytes;
  }

  /**
   * @param {number} start - The first byte.
   * @param {number} end - The byte after the last.
   * @return {Promise<Uint8Array>}
   */
  async read(start, end) {
    checkReadRange(start, end);
    const out = new Uint8Array(end - start);
    for (let index = Math.floor(start / this.size); index * this.size < end; index++) {
      const bytes = await this.range(index);
      const from = Math.max(start, index * this.size);
      const to = Math.min(end, index * this.size + bytes.byteLength);
      if (to <= from) throw new Error(`The stored range at ${index * this.size} holds no byte ${from}`);
      out.set(bytes.subarray(from - index * this.size, to - index * this.size), from - start);
      // A range shorter than its place (the file's end) has nothing after it.
      if (to < Math.min(end, (index + 1) * this.size)) throw new Error(`The stored range at ${index * this.size} ends at ${to}`);
    }
    return out;
  }
}

/**
 * @param {MP4Player} player
 * @param {string|null} levelId - A getAudioLevels or getSavableAudioLevels id; null for the sound that plays.
 * @return {?number} The track's place among the file's audio tracks; null for none.
 */
export function mp4AudioIndex(player, levelId) {
  const tracks = player.metaData?.audioTracks || [];
  if (levelId === null) {
    const playing = player.currentAudioTrack;
    if (playing !== null && tracks[playing]) return playing;
    return tracks.length ? 0 : null;
  }
  const {trackID, levelID} = player.getIndexes(levelId);
  return trackID === AUDIO_TRACK && tracks[levelID] ? levelID : null;
}

/**
 * @param {MP4Player} player
 * @param {string|null} levelId
 * @return {import('../AudioTrackSave.mjs').AudioSaveCheck}
 */
export function canSaveMp4Audio(player, levelId) {
  const fragments = /** @type {Array<MP4Fragment>|undefined} */ (player.client.getFragments(player.getCurrentVideoLevelID()));
  // The file is read where its track's samples are: its length has to be known.
  if (mp4AudioIndex(player, levelId) === null || !player.fileLength || !fragments) return {canSave: false, isComplete: false};
  return {canSave: true, isComplete: allDownloaded(fragments)};
}

/**
 * Copies one audio track's samples into an audio file, any codec (Dolby and DTS too, which Firefox cannot play):
 * Mediabunny reads the file through its stored ranges, and only the ranges that hold the track are fetched.
 * @param {MP4Player} player
 * @param {string|null} levelId
 * @param {import('../AudioTrackSave.mjs').AudioSaveOptions} options
 * @param {number} rangeSize - MP4Player's bytes per stored range.
 * @return {Promise<import('../AudioTrackSave.mjs').AudioSaveResult>}
 */
export async function saveMp4Audio(player, levelId, options, rangeSize) {
  const index = mp4AudioIndex(player, levelId);
  if (index === null) throw new Error('The file has no such audio track');
  const fileLength = player.fileLength;
  if (!fileLength) throw new Error('The file\'s length is not known');
  const client = player.client;
  const fragments = /** @type {Array<MP4Fragment>} */ (client.getFragments(player.getCurrentVideoLevelID()) || []);

  const fetcher = new SaveFragmentFetcher(player.fragmentRequester, fragments, client.downloadManager.downloaderLimit());
  const reader = new StoredFileReader(rangeSize, async (i) => {
    const fragment = fragments[i];
    if (!fragment) throw new Error(`No stored range at ${i * rangeSize}`);
    // Held while it is read: playback may let go of a range it passed.
    fragment.addReference(ReferenceTypes.SAVER);
    try {
      const entry = await fetcher.entry(i, () => client.downloadManager.getEntry(fragment.getContext()));
      return new Uint8Array(await entry.getDataFromBlob());
    } finally {
      fragment.removeReference(ReferenceTypes.SAVER);
    }
  });

  const {Remuxer} = await import('../../modules/remux/remuxer.mjs');
  const {CustomSource} = await import('../../modules/remux/mediabunny.mjs');
  const remuxer = new Remuxer(options.registerCancel);
  options.registerCancel(() => fetcher.cancel());
  remuxer.on('progress', options.onProgress);
  try {
    const {blob, extension} = await remuxer.copyAudio(boundedMp4Source(CustomSource, {
      getSize: () => fileLength,
      read: (start, end) => reader.read(start, end),
    }), async (tracks) => tracks[index] || null, player.duration);
    return {blob, extension, release: (removeFiles) => remuxer.release(removeFiles)};
  } catch (e) {
    fetcher.cancel();
    throw e;
  }
}
