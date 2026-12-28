// @ts-check
import {BufferKeepMaxMs, BufferKeepRamOnlySeconds} from '../player/options/BufferKeep.mjs';

/**
 * A gone player's buffer, kept for the next player of the same video on the same page: in the background's RAM up to
 * BufferKeepRamOnlySeconds, longer on the disk (the RAM goes with the event page Firefox unloads when idle).
 */

export const BufferKeepMs = BufferKeepRamOnlySeconds * 1000;
// How long a buffer lent to a player under another link waits for its word (lendNear): its first part downloaded
// anew and compared takes seconds.
export const LendMs = 60 * 1000;
// The record of a buffer on the disk is written again after this much of its RAM was written there: what an event page
// that went meanwhile wrote and had not recorded is downloaded again.
const RecordEveryBytes = 64 * 1024 * 1024;

/**
 * @typedef {Object} HandedEntry
 * @property {string} url
 * @property {number} rangeStart
 * @property {number} rangeEnd
 * @property {string} responseType
 * @property {number} dataSize
 * @property {Blob} [blob]
 * @property {string} [file]
 */

/**
 * @typedef {Object} BufferHandOff
 * @property {string} url
 * @property {?string} session
 * @property {HandedEntry[]} entries
 */

/**
 * What a buffer kept on the disk says about itself, next to its files (`_kept.json`).
 * @typedef {Object} KeptRecord
 * @property {string} browser - The Firefox run it was kept in (KeptDisk.browserId).
 * @property {string} key - bufferKey.
 * @property {number} until - When it goes.
 * @property {number} since - When it was handed over: of two records of one video, the newer is kept.
 * @property {string} url
 * @property {HandedEntry[]} entries - Its files only.
 * @property {?string} [near] - nearKey: where takeNear finds it.
 */

/**
 * The disk of buffers kept longer than the event page lives (KeptBufferDisk.mjs; a stand-in in tests).
 * @typedef {Object} KeptDisk
 * @property {() => Promise<string>} browserId - Gone when Firefox closes: what an earlier run kept is deleted.
 * @property {() => Promise<string>} newSession - A session directory for a buffer that had none (all in RAM).
 * @property {(session: string, name: string, blob: Blob) => Promise<void>} writeFile - Keeps the event page up.
 * @property {(session: string, record: KeptRecord) => Promise<void>} writeRecord
 * @property {(session: string) => Promise<void>} removeRecord - Taken: its directory is the taker's to delete.
 * @property {() => Promise<Array<{session: string, record: *}>>} listKept - Every session with a record.
 * @property {(when: ?number) => void} schedule - Wakes the background then (an alarm); null for none.
 * @property {() => Promise<number>} limitBytes - What all buffers kept on the disk may hold together.
 */

/**
 * @typedef {Object} Kept
 * @property {BufferHandOff} handOff
 * @property {number} until
 * @property {number} since
 * @property {number} bytes
 * @property {boolean} onDisk
 * @property {?string} near - nearKey: the tab's page it was handed over in, for takeNear.
 * @property {ReturnType<typeof setTimeout>} timer
 * @property {Promise<void>} busy - Its write to the disk that runs now: a directory with a file open for writing
 *   cannot be deleted (Firefox locks it), so its deletion waits for that.
 */

/**
 * Same video, page, window kind and container: a private window's buffer must not reach the disk.
 * @param {{pageUrl: string, identifier: string, incognito: boolean, cookieStoreId?: ?string}} where
 * @return {string}
 */
export function bufferKey({pageUrl, identifier, incognito, cookieStoreId}) {
  return JSON.stringify([incognito ? 1 : 0, cookieStoreId || '', pageUrl, identifier]);
}

/**
 * @param {string} key - bufferKey's.
 * @return {?string} The hoster's page it names.
 */
function pageOf(key) {
  try {
    const page = JSON.parse(key)[2];
    return typeof page === 'string' ? page : null;
  } catch (e) {
    return null;
  }
}

/**
 * @param {HandedEntry[]} entries
 * @return {number}
 */
function sizeOf(entries) {
  return entries.reduce((sum, entry) => sum + (Number.isFinite(entry?.dataSize) ? entry.dataSize : 0), 0);
}

/**
 * A record read back from the disk, or null for one that is no record of this run's.
 * @param {*} record
 * @param {string} browser
 * @param {number} now
 * @return {?KeptRecord}
 */
function validRecord(record, browser, now) {
  if (!record || record.browser !== browser || typeof record.key !== 'string' || typeof record.url !== 'string' ||
      !Array.isArray(record.entries) || !Number.isFinite(record.until) || record.until <= now ||
      record.until > now + BufferKeepMaxMs) {
    return null;
  }
  const entries = record.entries.filter((/** @type {*} */ entry) => typeof entry?.url === 'string' && typeof entry.file === 'string');
  return {...record, entries};
}

/**
 * The tab's page, window kind and container: where a buffer is looked for when its own key finds none, because the
 * hoster's frame or the stream's link came anew in another form (another host, a token in the path).
 * @param {{topUrl: string, incognito: boolean, cookieStoreId?: ?string}} where
 * @return {string}
 */
export function nearKey({topUrl, incognito, cookieStoreId}) {
  return JSON.stringify([incognito ? 1 : 0, cookieStoreId || '', topUrl]);
}

/**
 * What a stream's link looks like apart from what a hoster issues anew: its scheme, how deep its path is, its
 * file's extension.
 * @param {string} url
 * @return {string}
 */
function linkShape(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/');
    const extension = (parts[parts.length - 1].match(/\.\w+$/) || [''])[0].toLowerCase();
    return [parsed.protocol, parts.length, extension].join(' ');
  } catch (e) {
    return '';
  }
}

export class BufferStash {
  /**
   * @param {Object} [options]
   * @param {number} [options.keepMs] - When put() is given none.
   * @param {(session: string) => (Promise<void>|void)} [options.dropSession]
   * @param {?KeptDisk} [options.disk] - None: nothing is kept longer than the RAM keeps it.
   */
  constructor({keepMs = BufferKeepMs, dropSession = () => {}, disk = null} = {}) {
    this.keepMs = keepMs;
    this.dropSession = dropSession;
    this.disk = disk;
    /** @type {Map<string, Kept>} */
    this.kept = new Map();
    /** @type {Map<number, {key: string, kept: Kept, to: string, timer: ReturnType<typeof setTimeout>}>} */
    this.lent = new Map();
    this.lends = 0;
    // What an unloaded event page kept on the disk: take() and expire() wait for it.
    this.ready = disk ? this.restore().catch((e) => console.warn('Could not read the buffers kept on the disk', e)) :
      Promise.resolve();
  }

  /**
   * @param {string} key
   * @param {BufferHandOff} handOff
   * @param {number} [keepMs] - 0: none kept, its files deleted.
   * @param {{ramOnly?: boolean, near?: ?string}} [where] - A private window's: in RAM, at most BufferKeepMs. near:
   *   nearKey, where takeNear finds it.
   */
  put(key, handOff, keepMs = this.keepMs, {ramOnly = false, near = null} = {}) {
    this.flush(key, handOff.session);
    if (!(keepMs > 0)) {
      this.drop(handOff.session);
      return;
    }
    // Past BufferKeepMs only on the disk: the RAM goes with the event page.
    const ms = Math.min(keepMs, ramOnly || !this.disk ? BufferKeepMs : BufferKeepMaxMs);
    const now = Date.now();
    /** @type {Kept} */
    const kept = {
      handOff,
      until: now + ms,
      since: now,
      bytes: sizeOf(handOff.entries),
      onDisk: false,
      near,
      timer: this.timerFor(key, ms),
      busy: Promise.resolve(),
    };
    this.kept.set(key, kept);
    if (this.disk && ms > BufferKeepMs) {
      this.keepOnDisk(key, kept).catch((e) => {
        // Taken or let go of while it was written: its directory went with it.
        if (this.kept.get(key) === kept) console.warn('Could not keep a handed-over buffer on the disk', e);
      });
    }
  }

  /**
   * @param {string} key
   * @return {Promise<?BufferHandOff>}
   */
  async take(key) {
    await this.ready;
    // One whose timer is late (a computer asleep) may be a player's prune's by now.
    this.expire();
    const kept = this.kept.get(key);
    if (!kept) return null;
    clearTimeout(kept.timer);
    this.kept.delete(key);
    this.taken(kept);
    return kept.handOff;
  }

  /**
   * @param {Kept} kept - Gone to its taker for good.
   */
  taken(kept) {
    if (!kept.onDisk) return;
    this.schedule();
    // Its record, read back by a later event page, would hand it over again: files the taker moved away, and a
    // newer buffer of the same video deleted as the older one.
    const session = kept.handOff.session;
    const disk = /** @type {KeptDisk} */ (this.disk);
    if (session) {
      kept.busy.then(() => disk.removeRecord(session))
          .catch((e) => console.warn('Could not remove a taken buffer\'s record', e));
    }
  }

  /**
   * A buffer handed over in the same tab page when the video's own key finds none: first one from the same hoster's
   * page (its link issued anew), then one whose link looks like this one's, the newest of them. Under this very link it
   * is taken; under another it is lent, as it may be another video's (a hoster's other language on the same page):
   * the taker checks its data (BufferHandOff.adopt) and says so (endLend); until then it is out of the stash, its
   * files where they are.
   * @param {string} near - nearKey.
   * @param {string} url - The new player's stream.
   * @param {string} to - Who it is lent to: only they end the lend.
   * @param {string} [own] - The new player's bufferKey, whose hoster's page goes first.
   * @return {Promise<?{handOff: BufferHandOff, lent: ?number}>}
   */
  async lendNear(near, url, to, own = '') {
    await this.ready;
    this.expire();
    const shape = linkShape(url);
    const page = pageOf(own);
    /** @type {(entry: [string, Kept]) => number} */
    const rank = ([key, kept]) => (page !== null && pageOf(key) === page ? 2 : 0) + (linkShape(kept.handOff.url) === shape ? 1 : 0);
    const found = [...this.kept].filter(([, kept]) => kept.near === near)
        .sort((a, b) => rank(b) - rank(a) || b[1].since - a[1].since);
    if (!found.length) return null;
    const [key, kept] = found[0];
    if (kept.handOff.url === url) {
      const handOff = await this.take(key);
      return handOff ? {handOff, lent: null} : null;
    }
    clearTimeout(kept.timer);
    this.kept.delete(key);
    const id = ++this.lends;
    // A taker gone without a word: it is back after LendMs.
    const timer = setTimeout(() => this.endLend(id, false, to), LendMs);
    this.lent.set(id, {key, kept, to, timer});
    return {handOff: kept.handOff, lent: id};
  }

  /**
   * The taker's word on a lent buffer: its video's, it has it for good (as take); another's, it is back under its own
   * key for the rest of its time, unless a newer one of that video is there now.
   * @param {number} id
   * @param {boolean} same
   * @param {string} from
   * @return {boolean} Whether the taker has it.
   */
  endLend(id, same, from) {
    const lent = this.lent.get(id);
    if (!lent || lent.to !== from) return false;
    clearTimeout(lent.timer);
    this.lent.delete(id);
    const {key, kept} = lent;
    if (same) {
      this.taken(kept);
      return true;
    }
    const left = kept.until - Date.now();
    const newer = this.kept.get(key);
    if (newer || !(left > 0)) {
      if (kept.handOff.session !== newer?.handOff.session) this.drop(kept.handOff.session, kept.busy);
      if (kept.onDisk) this.schedule();
      return false;
    }
    kept.timer = this.timerFor(key, left);
    this.kept.set(key, kept);
    if (kept.onDisk) this.schedule();
    return false;
  }

  /**
   * @param {string} key
   * @param {?string} [keepSession]
   */
  flush(key, keepSession = null) {
    const kept = this.kept.get(key);
    if (!kept) return;
    clearTimeout(kept.timer);
    this.kept.delete(key);
    if (kept.handOff.session !== keepSession) {
      this.drop(kept.handOff.session, kept.busy);
    }
    if (kept.onDisk) this.schedule();
  }

  /**
   * Lets go of the buffer kept under `key` when its time is up, by the timer alone: the wall clock can be behind
   * it (a clock being corrected), and a timer that found Date.now() short of `until` left the buffer to the 60 s prune.
   * @param {string} key
   * @param {number} ms
   * @return {ReturnType<typeof setTimeout>}
   */
  timerFor(key, ms) {
    const timer = setTimeout(() => {
      if (this.kept.get(key)?.timer === timer) this.flush(key);
    }, ms);
    return timer;
  }

  /** Lets go of every buffer whose time is up: at the alarm of an event page loaded again, and before one is taken. */
  expire() {
    const now = Date.now();
    for (const [key, kept] of [...this.kept]) {
      if (kept.until <= now) this.flush(key);
    }
  }

  /** @return {number} */
  get size() {
    return this.kept.size;
  }

  /**
   * @param {string} session
   * @return {Promise<boolean>} Whether a buffer kept or lent out has its files there.
   */
  async holds(session) {
    await this.ready;
    return [...this.kept.values(), ...[...this.lent.values()].map((lent) => lent.kept)]
        .some((kept) => kept.handOff.session === session);
  }

  /**
   * @param {?string} session
   * @param {Promise<void>} [after] - A write to it that runs now.
   */
  drop(session, after = Promise.resolve()) {
    if (!session) return;
    after
        .then(() => this.dropSession(session))
        .catch((e) => console.warn('Could not delete a handed-over buffer\'s files', e));
  }

  /** The next deadline of a buffer on the disk, for an event page that is gone by then. */
  schedule() {
    if (!this.disk) return;
    let next = Infinity;
    for (const kept of this.kept.values()) {
      if (kept.onDisk) next = Math.min(next, kept.until);
    }
    this.disk.schedule(Number.isFinite(next) ? next : null);
  }

  /**
   * Room for it among the buffers kept on the disk, the oldest let go of first; one larger than all the room is
   * kept in RAM only.
   * @param {string} key
   * @param {Kept} kept
   * @return {Promise<void>}
   */
  async keepOnDisk(key, kept) {
    const disk = /** @type {KeptDisk} */ (this.disk);
    // The buffers an earlier event page kept count against the room too.
    await this.ready;
    const limit = await disk.limitBytes();
    if (this.kept.get(key) !== kept) return;
    if (kept.bytes > limit) {
      clearTimeout(kept.timer);
      const ms = Math.max(0, kept.since + BufferKeepMs - Date.now());
      kept.until = kept.since + BufferKeepMs;
      kept.timer = this.timerFor(key, ms);
      return;
    }
    // A lent one is on the disk still.
    let total = kept.bytes + [...this.lent.values()].reduce((sum, lent) => sum + (lent.kept.onDisk ? lent.kept.bytes : 0), 0);
    const others = [...this.kept].filter(([, other]) => other.onDisk).sort(([, a], [, b]) => b.since - a.since);
    for (const [otherKey, other] of others) {
      if (total + other.bytes > limit) {
        this.flush(otherKey);
      } else {
        total += other.bytes;
      }
    }
    kept.onDisk = true;
    this.schedule();
    await this.persist(key, kept);
  }

  /**
   * Writes its RAM to its session directory and a record of it next to its files, which a player's prune leaves
   * alone until its time is up. Taken or let go of meanwhile, it stops.
   * @param {string} key
   * @param {Kept} kept
   * @return {Promise<void>}
   */
  async persist(key, kept) {
    const disk = /** @type {KeptDisk} */ (this.disk);
    const handOff = kept.handOff;
    const here = () => this.kept.get(key) === kept;
    /**
     * @param {() => Promise<void>} write
     * @return {Promise<void>}
     */
    const busy = (write) => {
      const running = write();
      kept.busy = running.catch(() => {});
      return running;
    };
    const browser = await disk.browserId();
    if (!here()) return;
    if (!handOff.session) {
      const created = await disk.newSession();
      if (!here()) {
        this.drop(created);
        return;
      }
      handOff.session = created;
    }
    const session = handOff.session;
    const record = () => busy(() => disk.writeRecord(session, {
      browser,
      key,
      until: kept.until,
      since: kept.since,
      url: handOff.url,
      near: kept.near,
      entries: handOff.entries.filter((entry) => typeof entry.file === 'string').map(({blob, ...entry}) => entry),
    }));
    await record();
    let count = 0;
    let unrecorded = 0;
    for (const entry of handOff.entries) {
      if (!here()) return;
      if (!(entry.blob instanceof Blob)) continue;
      const name = 'k' + count++;
      const blob = entry.blob;
      await busy(() => disk.writeFile(session, name, blob));
      if (!here()) return;
      unrecorded += entry.blob.size;
      entry.file = name;
      delete entry.blob;
      if (unrecorded >= RecordEveryBytes) {
        await record();
        unrecorded = 0;
      }
    }
    if (here()) await record();
  }

  /**
   * What the event page kept on the disk before Firefox unloaded it. An earlier Firefox run's, a broken record and
   * one whose time is up are deleted.
   * @return {Promise<void>}
   */
  async restore() {
    const disk = /** @type {KeptDisk} */ (this.disk);
    const browser = await disk.browserId();
    const now = Date.now();
    const found = [];
    for (const {session, record: read} of await disk.listKept()) {
      // Being written now: put() came first.
      if ([...this.kept.values()].some((kept) => kept.handOff.session === session)) continue;
      const record = validRecord(read, browser, now);
      if (record) {
        found.push({session, record, since: Number.isFinite(record.since) ? record.since : 0});
      } else {
        this.drop(session);
      }
    }
    // Of two of one video, the newer: the order the directories are listed in says nothing.
    found.sort((a, b) => b.since - a.since);
    for (const {session, record, since} of found) {
      // A newer one of the same video came first, or was handed over meanwhile.
      if (this.kept.has(record.key)) {
        this.drop(session);
        continue;
      }
      this.kept.set(record.key, {
        handOff: {url: record.url, session, entries: record.entries},
        until: record.until,
        since,
        bytes: sizeOf(record.entries),
        onDisk: true,
        near: typeof record.near === 'string' ? record.near : null,
        timer: this.timerFor(record.key, record.until - now),
        busy: Promise.resolve(),
      });
    }
    this.schedule();
  }
}
