// @ts-check
// Saving one audio track as a file of its own: what every player's saveAudioTrack shares.
import {DownloadStatus} from '../enums/DownloadStatus.mjs';
import {ReferenceTypes} from '../enums/ReferenceTypes.mjs';

/**
 * What a player's saveAudioTrack gets from SaveManager.saveAudioTrack.
 * @typedef {{registerCancel: (cancel: () => void) => void, onProgress: (progress: number) => void}} AudioSaveOptions
 */

/**
 * A saved audio track: the file, its extension, and what closes the blob store it reads from.
 * @typedef {{blob: Blob, extension: string, release: (removeFiles?: boolean) => void}} AudioSaveResult
 */

/**
 * Whether a player can save an audio track: live, when only the track playing can be saved from a live stream.
 * @typedef {{canSave: boolean, isComplete: boolean, live?: boolean}} AudioSaveCheck
 */

/**
 * A save's fragment as the converters read it (HLS2MP4, MP4Merger, Remuxer).
 * @template {import('./Fragment.mjs').Fragment} [F=import('./Fragment.mjs').Fragment]
 * @typedef {{track: number, fragment: F,
 *   getEntry: (options?: {keepPinned?: boolean}) => ReturnType<typeof import('./SaveFragmentFetcher.mjs').savedEntry>}} SaveFragment
 */

// What a file name cannot hold, and spaces: the tag is one word of the name.
const NOT_IN_A_NAME = /["*:<>?|/\\\p{Cc}\p{Cf}\s]+/gu;
const MAX_TAG_LENGTH = 40;

/**
 * The name an audio track is saved under, without its extension: `<name>.audio.<language or label>`.
 * @param {string} name - The video's name, as the video's save suggests it.
 * @param {?{language?: string, label?: string}|undefined} level - None for the sound of a video without audio levels.
 * @return {string}
 */
export function audioFileName(name, level) {
  const tag = (level?.language || level?.label || '').replace(NOT_IN_A_NAME, '_')
      .replace(/^[_.]+|[_.]+$/g, '').slice(0, MAX_TAG_LENGTH);
  return `${name}.audio` + (tag ? `.${tag}` : '');
}

/**
 * @param {Array<import('./Fragment.mjs').Fragment|undefined>|undefined} fragments - A store's level, holes included.
 * @return {boolean} Whether it has any media fragment (the init segment at -1 aside).
 */
export function hasMedia(fragments) {
  return !!fragments?.some(Boolean);
}

/**
 * @param {Array<import('./Fragment.mjs').Fragment|undefined>} fragments - A store's level; its init segment at -1.
 * @return {boolean} Whether every fragment, the init segment too, is downloaded.
 */
export function allDownloaded(fragments) {
  const init = /** @type {import('./Fragment.mjs').Fragment|undefined} */ (/** @type {Object<number, *>} */ (fragments)[-1]);
  if (init && init.status !== DownloadStatus.DOWNLOAD_COMPLETE) return false;
  return fragments.every((fragment) => !fragment || fragment.status === DownloadStatus.DOWNLOAD_COMPLETE);
}

/**
 * A store level's media fragments in order, without its holes and init segment.
 * @template {import('./Fragment.mjs').Fragment} F
 * @param {Array<F|undefined>} fragments
 * @return {Array<F>}
 */
export function mediaFragments(fragments) {
  return /** @type {Array<F>} */ (fragments.filter(Boolean));
}

/**
 * Pins a save's fragments (ReferenceTypes.SAVER), each read through the fetcher and let go of once read, as the
 * video's save does (HLSPlayer.saveVideo): unpin() lets go of the rest.
 * @template {import('./Fragment.mjs').Fragment} F
 * @param {Array<F>} fragments - The fetcher's, in the same order.
 * @param {number} track - What the converter takes them as: 0 the level, 1 a separate audio track.
 * @param {import('./SaveFragmentFetcher.mjs').SaveFragmentFetcher} fetcher
 * @param {(fragment: F) => ?import('./SaveFragmentFetcher.mjs').Entry} entryOf - The download manager's entry.
 * @return {Array<SaveFragment<F>>}
 */
export function pinForSave(fragments, track, fetcher, entryOf) {
  return fragments.map((fragment, index) => {
    fragment.addReference(ReferenceTypes.SAVER);
    return {
      track,
      fragment,
      // Let go of once read, except for the remuxer (keepPinned): it reads the store's Blobs as it writes.
      getEntry: async ({keepPinned = false} = {}) => {
        if (keepPinned) fragment.addReference(ReferenceTypes.SAVER);
        const entry = await fetcher.entry(index, () => entryOf(fragment));
        if (!keepPinned) fragment.removeReference(ReferenceTypes.SAVER);
        return entry;
      },
    };
  });
}

/**
 * Lets go of whatever is still pinned for the save: what it never read, what the remuxer read.
 * @param {Array<SaveFragment>} saveFragments
 */
export function unpin(saveFragments) {
  saveFragments.forEach((data) => data.fragment.removeReference(ReferenceTypes.SAVER));
}

/**
 * The track Firefox's own player plays of a file with several: the one marked default, else the first.
 * @param {Array<import('../modules/remux/remuxer.mjs').InputAudioTrack>} tracks
 * @return {Promise<import('../modules/remux/remuxer.mjs').InputAudioTrack|null>}
 */
export async function primaryAudioTrack(tracks) {
  for (const track of tracks) {
    if ((await track.getDisposition()).default) return track;
  }
  return tracks[0] || null;
}

/**
 * Copies the sound out of fragments that carry the picture too (one fMP4 or WebM stream for both): the remuxer
 * reads the init segment and the fragments as one file, and copies only its audio track.
 * @param {Array<SaveFragment>} saveFragments - Pinned (pinForSave).
 * @param {?Uint8Array} initData - Its init segment; null for fragments that start themselves.
 * @param {number} duration - Seconds, for the progress.
 * @param {AudioSaveOptions} options
 * @return {Promise<AudioSaveResult>}
 */
export async function copyAudioOfFragments(saveFragments, initData, duration, options) {
  const {Remuxer} = await import('../modules/remux/remuxer.mjs');
  const {BlobSource} = await import('../modules/remux/mediabunny.mjs');
  const remuxer = new Remuxer(options.registerCancel);
  /** @type {BlobPart[]} */
  const parts = [];
  if (initData) parts.push(/** @type {Uint8Array<ArrayBuffer>} */ (initData));
  try {
    // Downloading is most of the wait: it fills the progress up to the copy.
    for (let i = 0; i < saveFragments.length; i++) {
      remuxer.checkCancelled();
      // The store's own Blobs, read while the file is written: kept pinned until the save is over.
      parts.push(await (await saveFragments[i].getEntry({keepPinned: true})).getData());
      options.onProgress(0.9 * (i + 1) / saveFragments.length);
    }
  } catch (e) {
    remuxer.destroy(/* immediate */ true);
    throw remuxer.cancelled ? new Error('Cancelled') : e;
  }
  remuxer.on('progress', (/** @type {number} */ progress) => options.onProgress(0.9 + 0.1 * progress));
  const {blob, extension} = await remuxer.copyAudio(new BlobSource(new Blob(parts)), async (tracks) => tracks[0] || null, duration);
  return {blob, extension, release: (removeFiles) => remuxer.release(removeFiles)};
}
