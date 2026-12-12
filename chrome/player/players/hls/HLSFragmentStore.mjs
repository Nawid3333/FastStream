// @ts-check
import {DownloadStatus} from '../../enums/DownloadStatus.mjs';
import {HLSFragment} from './HLSFragment.mjs';

// A level's array holds its segments in order, without holes (a live stream's sn may jump by millions). A segment's
// own sn counts from the level's first (snBase), so saving still sees what is missing.

/** @typedef {Array<HLSFragment> & {snBase?: number}} FragmentStore */
/**
 * @param {FragmentStore|undefined} fragments - None before the level was first stored.
 * @param {number} sn - The media sequence from hls.js.
 * @return {?number} The array position, or null if the loader must fetch the segment directly.
 */
export function storeIndex(fragments, sn) {
  if (!fragments || !Number.isFinite(sn)) return null;
  let low = 0;
  let high = fragments.length;
  while (low < high) {
    const index = Math.floor((low + high) / 2);
    const sequence = Number(fragments[index].hlsFrag.sn);
    if (sequence === sn) return index;
    if (sequence < sn) low = index + 1;
    else high = index;
  }
  return null;
}

/**
 * Stores a playlist's segments, its first init segment as fragment -1.
 * Passed segments of a live window that hold nothing are forgotten.
 * @param {import('../../FastStreamClient.mjs').FastStreamClient} client
 * @param {import('../../modules/hls.mjs').LevelDetails} levelDetails
 * @param {(level: number) => string} identifierOf
 */
export function storeLevel(client, levelDetails, identifierOf) {
  const fragments = levelDetails.fragments;
  // A live window starts where hls.js placed it, or each refresh would overlap the old fragments.
  let time = fragments[0]?.start || 0;
  /** @type {Map<string, {base: number, entries: Map<number, HLSFragment>}>} */
  const levels = new Map();
  fragments.forEach((fragment, i) => {
    const identifier = identifierOf(fragment.level);
    if (fragment.initSegment && i === 0) {
      fragment.initSegment.trackID = levelDetails.trackID;
      if (!client.getFragment(identifier, -1)) {
        client.makeFragment(identifier, -1, new HLSFragment(fragment.initSegment, 0, 0));
      }
    }
    const start = time;
    time += fragment.duration;
    const end = time;
    fragment.levelIdentifier = identifier;
    fragment.trackID = levelDetails.trackID;

    const sequence = fragment.sn;
    if (typeof sequence !== 'number' || !Number.isFinite(sequence)) return;
    let level = levels.get(identifier);
    if (!level) {
      const store = /** @type {FragmentStore|undefined} */ (client.getFragments(identifier));
      level = {base: store?.snBase ?? sequence, entries: new Map()};
      levels.set(identifier, level);
      for (const stored of store || []) {
        const storedSequence = Number(stored.hlsFrag.sn);
        if (levelDetails.live && storedSequence < sequence && stored.status === DownloadStatus.WAITING && stored.canFree()) {
          continue;
        }
        level.entries.set(storedSequence, stored);
      }
    }

    if (sequence < level.base) return;
    const stored = level.entries.get(sequence);
    // One not downloaded yet takes the latest address: a live playlist renews its segments' tokens.
    if (!stored || (stored.status === DownloadStatus.WAITING && stored.canFree() && stored.hlsFrag.url !== fragment.url)) {
      level.entries.set(sequence, new HLSFragment(fragment, start, end, sequence - level.base));
    }
  });

  for (const [identifier, {base, entries}] of levels) {
    const sequences = [...entries.keys()].sort((a, b) => a - b);
    sequences.forEach((sequence, index) => {
      client.makeFragment(identifier, index, /** @type {HLSFragment} */ (entries.get(sequence)));
    });
    const store = /** @type {FragmentStore|undefined} */ (client.getFragments(identifier));
    if (store) {
      store.length = sequences.length;
      store.snBase = base;
    }
  }
}
