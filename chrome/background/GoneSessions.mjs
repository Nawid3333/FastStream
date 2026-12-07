// @ts-check
import {keptUntil} from '../player/network/SessionPrune.mjs';

/**
 * The session directory a player's reset deletes as the player goes (SESSION_GONE), deleted here when the page went
 * first: a closing tab's OPFS worker can end before its delete runs, and the files then stayed until some later
 * player's start pruned them (storage.md, "Players in many tabs"). Never one kept for the next player of its video.
 */

// The page's own delete first; then a worker that is ending may still hold a file open, which refuses the delete.
export const GoneDeleteDelaysMs = [2000, 2000, 4000, 6000];
// A player's own session (opfs-worker.mjs newSessionName): a kept buffer's own directory (`-kept…`) is never one.
const PlayerSession = /^fsblob-\d+-\d+$/;

/**
 * @return {Promise<?FileSystemDirectoryHandle>} OPFS `fsblob`; null where there is none, or no player wrote there yet.
 */
export async function fsblobRoot() {
  if (typeof navigator.storage?.getDirectory !== 'function') return null;
  try {
    return await (await navigator.storage.getDirectory()).getDirectoryHandle('fsblob');
  } catch (e) {
    if (/** @type {DOMException} */ (e)?.name === 'NotFoundError') return null;
    throw e;
  }
}

export class GoneSessions {
  /**
   * @param {Object} options
   * @param {(session: string) => Promise<boolean>} options.kept - The stash keeps it (BufferStash.holds).
   * @param {() => Promise<?FileSystemDirectoryHandle>} [options.root]
   * @param {number[]} [options.delays] - Before each try.
   */
  constructor({kept, root = fsblobRoot, delays = GoneDeleteDelaysMs}) {
    this.kept = kept;
    this.root = root;
    this.delays = delays;
    /** @type {Set<string>} */
    this.deleting = new Set();
  }

  /**
   * @param {*} session - As the player named it.
   * @return {?Promise<void>} Its deletion; null for a name that is no player's session, or one already going.
   */
  gone(session) {
    if (typeof session !== 'string' || !PlayerSession.test(session) || this.deleting.has(session)) return null;
    this.deleting.add(session);
    return this.remove(session)
        .catch((e) => console.warn('Could not delete a gone player\'s files', e))
        .finally(() => this.deleting.delete(session));
  }

  /**
   * @param {string} session
   * @return {Promise<void>}
   */
  async remove(session) {
    for (const delay of this.delays) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      const root = await this.root();
      if (!root || await this.kept(session) || await keptUntil(root, session) > Date.now()) return;
      try {
        await root.removeEntry(session, {recursive: true});
        return;
      } catch (e) {
        // Gone already: the page's own delete, or a prune. Anything else: a file still held open, tried again.
        if (/** @type {DOMException} */ (e)?.name === 'NotFoundError') return;
      }
    }
    // The heartbeat prune takes it once its heartbeat is stale.
  }
}
