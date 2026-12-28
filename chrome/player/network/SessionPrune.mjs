// @ts-check
import {BufferKeepMaxMs, KeptRecordFile} from '../options/BufferKeep.mjs';

// The players' session directories under OPFS `fsblob`: each player writes a heartbeat into its own, and one whose
// heartbeat stopped is a player gone without deleting its files (a crash, a Firefox closed with it open).

// A page in the back-forward cache, or a computer asleep, writes no heartbeat for a while.
export const STALE_MS = 60000;
export const META_FILE = '_meta.json';
// How long past its time a kept session is left alone, for one taken or lent (BufferStash.LendMs) at the last moment:
// its new heartbeat comes within that, unless the computer sleeps in between.
const KEPT_GRACE_MS = 2 * STALE_MS;

/**
 * @param {FileSystemDirectoryHandle} root - `fsblob`.
 * @param {string} name
 * @return {Promise<{time: ?number, unreadable?: boolean}>} Null: none or a broken one (dead). Unreadable: its owner writes it (alive).
 */
async function readHeartbeat(root, name) {
  let fileHandle;
  try {
    const dir = await root.getDirectoryHandle(name);
    fileHandle = await dir.getFileHandle(META_FILE);
  } catch (e) {
    return {time: null};
  }
  let text;
  try {
    text = await (await fileHandle.getFile()).text();
  } catch (e) {
    return {time: null, unreadable: true};
  }
  try {
    return {time: JSON.parse(text).updated_time ?? null};
  } catch (e) {
    // Its owner never leaves it half written (it holds the lock while writing): a crash did.
    return {time: null};
  }
}

/**
 * @param {FileSystemDirectoryHandle} root - `fsblob`.
 * @param {string} name
 * @return {Promise<boolean>} Whether its heartbeat is stale or missing.
 */
async function stopped(root, name) {
  const {time, unreadable} = await readHeartbeat(root, name);
  return !unreadable && (!time || Date.now() - time > STALE_MS);
}

/**
 * @param {string} name
 * @return {?number}
 */
function sessionCreatedTime(name) {
  const match = /^fsblob-(\d+)-/.exec(name);
  return match ? Number(match[1]) : null;
}

/**
 * Until when the background keeps a gone player's session for the next player of its video (BufferStash); 0 for
 * none, a broken record, or a time past BufferKeepMaxMs from now.
 * @param {FileSystemDirectoryHandle} root - `fsblob`.
 * @param {string} name
 * @return {Promise<number>}
 */
export async function keptUntil(root, name) {
  try {
    const dir = await root.getDirectoryHandle(name);
    const until = JSON.parse(await (await (await dir.getFileHandle(KeptRecordFile)).getFile()).text())?.until;
    return Number.isFinite(until) && until <= Date.now() + BufferKeepMaxMs ? until : 0;
  } catch (e) {
    return 0;
  }
}

/**
 * Deletes sessions whose heartbeat is stale or missing; one younger than STALE_MS has none yet, and one the
 * background keeps stays until its time is up and a while longer (the background itself deletes it at its time).
 * @param {FileSystemDirectoryHandle} root - `fsblob`.
 * @param {?string} [ownName] - The caller's own session.
 * @return {Promise<void>}
 */
export async function pruneSessions(root, ownName = null) {
  const stale = [];
  for await (const name of root.keys()) {
    if (name === ownName) continue;
    const created = sessionCreatedTime(name);
    if (created !== null && Date.now() - created <= STALE_MS) continue;
    // Its heartbeat once more after its record: a kept session taken in between got a new one before the record went
    // (KeptBufferDisk.removeRecord).
    if (await stopped(root, name) && await keptUntil(root, name) + KEPT_GRACE_MS <= Date.now() && await stopped(root, name)) {
      stale.push(name);
    }
  }
  await Promise.all(stale.map(async (name) => {
    try {
      await root.removeEntry(name, {recursive: true});
    } catch (e) {
      // Another tab may be pruning or closing it: the next prune takes it.
    }
  }));
}
