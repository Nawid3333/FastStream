// @ts-check
import {DownloadStatus} from '../enums/DownloadStatus.mjs';

/** @typedef {import('../players/Fragment.mjs').Fragment} Fragment */
/** @typedef {(context: import('./DownloadEntry.mjs').DownloadRequest) => string} IdentifierOf */

/**
 * The order a going player's downloads are handed over in (BufferHandOff.handOff), the part the next player needs
 * first at the front: init segments, then the levels playing (from the playhead on, nearest first, then behind it,
 * nearest first), then the other levels the same way.
 * @param {Object<string, Array<?Fragment>>} fragmentsStore - Every level's and track's fragments.
 * @param {number} time - The playhead.
 * @param {Array<?string|number>} playing - The video and audio levels playing.
 * @param {IdentifierOf} identifierOf - A fragment's context to its download's identifier.
 * @return {string[]} Identifiers.
 */
export function handOffOrder(fragmentsStore, time, playing, identifierOf) {
  /** @type {string[]} */
  const init = [];
  const levels = Object.entries(fragmentsStore || {});
  const isPlaying = new Set(playing.map(String));
  const rest = [
    ...levels.filter(([level]) => isPlaying.has(level)),
    ...levels.filter(([level]) => !isPlaying.has(level)),
  ].flatMap(([, fragments]) => nearestFirst(fragments, time, identifierOf, init));
  return [...init, ...rest];
}

/**
 * @param {?Array<?Fragment>} fragments - One level's.
 * @param {number} time
 * @param {IdentifierOf} identifierOf
 * @param {string[]} init - Gets the level's init segments.
 * @return {string[]} The others: from the playhead on, nearest first, then behind it, nearest first.
 */
function nearestFirst(fragments, time, identifierOf, init) {
  /** @type {Array<[number, string]>} */
  const ahead = [];
  /** @type {Array<[number, string]>} */
  const behind = [];
  // Kept at -1, which no loop over the array reaches; HLS's has the sn 'initSegment'.
  const initSegment = /** @type {?Record<number, ?Fragment>} */ (fragments)?.[-1];
  if (initSegment?.status === DownloadStatus.DOWNLOAD_COMPLETE) init.push(identifierOf(initSegment.getContext()));
  for (const fragment of fragments || []) {
    if (!fragment || fragment.status !== DownloadStatus.DOWNLOAD_COMPLETE) continue;
    const identifier = identifierOf(fragment.getContext());
    if (fragment.end > time) {
      ahead.push([fragment.start - time, identifier]);
    } else {
      behind.push([time - fragment.end, identifier]);
    }
  }
  const nearest = (/** @type {[number, string]} */ a, /** @type {[number, string]} */ b) => a[0] - b[0];
  return [...ahead.sort(nearest), ...behind.sort(nearest)].map(([, identifier]) => identifier);
}
