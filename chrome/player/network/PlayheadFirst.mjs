// @ts-check

import {downloadedAhead} from './BufferAhead.mjs';

// Short of video, a player downloads only its next seconds: parallel downloads share the line.

export const SHORT_S = 10;
export const HEALTHY_S = 20;
export const URGENT_PARALLEL = 2;
export const KEEP_AHEAD_S = 30;
export const KEEP_BEHIND_S = 5;
// The fragments the playhead is in: also one starting this soon after it.
export const AT_PLAYHEAD_S = 0.1;
// What playback may ask for first around the playhead. At a fragment's edge hls.js takes the one before or after
// it (maxFragLookUpTolerance 0.25 s, maxBufferHole 0.5 s); an MP4's times are whole seconds, floored, so a range
// can hold the video of up to a second before the time it starts at.
export const STORE_BEHIND_S = 1.5;
export const STORE_AHEAD_S = 0.5;

// DownloadStatus.DOWNLOAD_INITIATED, not imported: a pure module.
const INITIATED = 2;

/**
 * @param {number} ahead
 * @param {boolean} wasConcentrating
 * @return {boolean}
 */
export function shouldConcentrate(ahead, wasConcentrating) {
  if (ahead < SHORT_S) return true;
  if (ahead >= HEALTHY_S) return false;
  return wasConcentrating;
}

/**
 * @template {{start: number, end: number, status: number}} F
 * @param {Array<F|undefined|null>|undefined|null} fragments
 * @param {number} time
 * @param {number} behind
 * @param {number} ahead
 * @return {F[]}
 */
export function downloadingOutside(fragments, time, behind, ahead) {
  if (!fragments || !Number.isFinite(time)) return [];
  /** @type {F[]} */
  const outside = [];
  for (const fragment of fragments) {
    // -1 (times not parsed yet) is finite, so known means not negative.
    if (fragment && fragment.status === INITIATED &&
        fragment.start >= 0 && fragment.end >= 0 &&
        (fragment.end < time - behind || fragment.start > time + ahead)) {
      outside.push(fragment);
    }
  }
  return outside;
}

/**
 * Running downloads that do not hold the playhead: a seek cancels them to have the line.
 * @template {{start: number, end: number, status: number, canFree: () => boolean}} F
 * @param {Array<Array<F|undefined|null>|undefined|null>} tracks
 * @param {number} time
 * @return {F[]}
 */
export function besidePlayhead(tracks, time) {
  return tracks.flatMap((fragments) => downloadingOutside(fragments, time, 0, AT_PLAYHEAD_S))
      .filter((fragment) => fragment.canFree());
}

/**
 * Whether the store has, in every track, what playback asks for first at this time: the fragments from
 * STORE_BEHIND_S before it to STORE_AHEAD_S after it. A seek or a stall there needs no network.
 * @param {Array<Array<{start: number, end: number, status: number}|undefined|null>|undefined|null>} tracks
 * @param {number} time
 * @return {boolean}
 */
export function storeHoldsPlayhead(tracks, time) {
  const from = Math.max(0, time - STORE_BEHIND_S);
  const known = tracks.filter((fragments) => !!fragments && fragments.length > 0);
  return known.length > 0 && known.every((fragments) => from + downloadedAhead(fragments, from) > time + STORE_AHEAD_S);
}
