// @ts-check
import {HLSFragment} from './HLSFragment.mjs';

/**
 * @typedef {import('./HLSPlayer.mjs').default} HLSPlayer
 * @typedef {import('./HLSFragmentStore.mjs').FragmentStore} FragmentStore
 */

/**
 * The init segment of what is saved: a file has one. A stream can name others on its way (EXT-X-MAP after an
 * advertisement); segments made for another one do not play behind it, and the file looked saved all the same.
 * @param {HLSPlayer} player
 * @param {FragmentStore} stored - The level's fragments, its init segment at -1.
 * @param {HLSFragment[]} fragments - Those of them that are saved.
 * @return {Promise<?Uint8Array>} Null for a level without one (a transport stream).
 */
export async function readSaveInit(player, stored, fragments) {
  const keyOf = (/** @type {HLSFragment} */ init) => Object.values(init.getContext()).join(' ');
  const {downloadManager} = player.client;
  const kept = stored[-1];
  /** @type {Map<string, HLSFragment>} */
  const inits = new Map();
  for (const {hlsFrag} of fragments) {
    if (!hlsFrag?.initSegment) continue;
    const init = new HLSFragment(hlsFrag.initSegment, 0, 0);
    if (!inits.has(keyOf(init))) inits.set(keyOf(init), init);
  }
  if (!inits.size) return kept ? player.readInitSegment(kept) : null;

  /** @type {?Uint8Array} */
  let first = null;
  for (const [key, init] of inits) {
    const isKept = !!kept && keyOf(kept) === key;
    // One that playback or an archive brought stays: an archive saved instead needs it.
    const isLoaded = isKept || !!downloadManager.getEntry(init.getContext());
    const data = await player.readInitSegment(isKept ? kept : init);
    if (!isLoaded) downloadManager.removeFile(init.getContext());
    if (first && !await describesSameTracks(first, data)) {
      throw new Error('The stream changes its init segment on the way: one file cannot hold both parts');
    }
    first ??= data;
  }
  return first;
}

/**
 * @param {Uint8Array} one
 * @param {Uint8Array} other
 * @return {Promise<boolean>} Whether segments made for the one play behind the other.
 */
async function describesSameTracks(one, other) {
  if (one.length === other.length && one.every((byte, i) => byte === other[i])) return true;
  const {createFile} = await import('../../modules/mp4box/mp4box.all.mjs');
  const [tracks, otherTracks] = [one, other].map((data) => {
    const file = createFile(false, undefined, {allowInvalidBoxTypes: true});
    const buffer = /** @type {import('../../modules/mp4box/mp4box.all.mjs').MP4BoxBuffer} */ (data.slice().buffer);
    buffer.fileStart = 0;
    file.appendBuffer(buffer);
    file.flush();
    return (file.moov?.traks || []).map(({tkhd, mdia}) => {
      const {start = 0, size} = mdia.minf.stbl.stsd;
      return [tkhd.track_id, mdia.mdhd.timescale, data.subarray(start, start + size)].join();
    }).sort().join('|');
  });
  return tracks === otherTracks;
}
