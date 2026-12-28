// @ts-check
import {DownloadStatus} from '../enums/DownloadStatus.mjs';
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {DownloadEntry} from './DownloadEntry.mjs';
import {handOffOrder} from './HandOffOrder.mjs';
import {changesWithLink, linkChange, looseLink} from './LinkSignature.mjs';

const AdoptAtOnce = 8;

/** @typedef {import('./DownloadEntry.mjs').DownloadRequest} DownloadRequest */
/** @typedef {import('../../background/BufferStash.mjs').HandedEntry} HandedEntry */
/** @typedef {import('../FastStreamClient.mjs').FastStreamClient} FastStreamClient */
/** @typedef {import('../VideoSource.mjs').VideoSource} VideoSource */

/**
 * @typedef {{state: 'pending'|'confirming'|'same'|'other', candidates: Map<string, DownloadEntry>,
 *   plain: DownloadEntry[], settle: (same: boolean) => void, lent: boolean, confirm: (taken: boolean) => void,
 *   session: ?string}} AdoptCheck - candidates: the kept twin of each part downloaded anew meanwhile, by the new
 *   part's key. plain: the parts that keep their address, used unchecked, but gone with another video's. lent: the
 *   stash keeps it until its verdict (confirmLent), so nothing of it is moved or deleted before; session: its files'
 *   there.
 */

/**
 * @typedef {{entry: DownloadEntry, identifier: string, session: string, file: string, generation: number,
 *   moved: ?Promise<boolean>}} AdoptedFile
 */

/**
 * What the download manager lends its hand-off: its downloads and their store, both gone once it is destroyed.
 * @typedef {Object} HandOffHost
 * @property {() => Map<string, *>} downloads - By identifier; untyped, as DownloadManager.storage is.
 * @property {() => import('../modules/FSBlob.mjs').FSBlob} store
 * @property {(details: DownloadRequest) => string} identify - A download's identifier.
 * @property {(entry: DownloadEntry) => void} add - Kept under its identifier, archived once done.
 * @property {(entry: DownloadEntry, identifier: string) => void} keepUnder - Kept under that identifier.
 */

/**
 * @param {ArrayBuffer} a
 * @param {ArrayBuffer} b
 * @return {boolean}
 */
function sameBytes(a, b) {
  if (!(a instanceof ArrayBuffer) || !(b instanceof ArrayBuffer) || a.byteLength !== b.byteLength || !a.byteLength) {
    return false;
  }
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) {
    if (x[i] !== y[i]) return false;
  }
  return true;
}

/**
 * A download manager's buffer handed over as its player goes and taken back by the next player of the video
 * (docs/notes/storage.md, "A reload keeps the buffer"), and the downloads it keeps for a new link (relink).
 */
export class BufferHandOff {
  /** A part smaller than this proves nothing: two videos of one encoder can have the same init segment. */
  static ProofBytes = 8192;
  /**
   * Disk files wait for the check this long where they are, then they are moved all the same: their old session has no
   * heartbeat, so another player's prune would take it after 60 s. The store has started by then.
   */
  static MoveAnywayMs = 3000;
  /** A lent buffer's check gives up after this: before the stash has it back (BufferStash's LendMs, 60 s). */
  static LentCheckMs = 50000;
  /** The most of its RAM a going player hands over (handOff): what is in RAM beyond it is downloaded again. */
  static HandOffRamBytes = 500e6;

  /** @param {HandOffHost} host */
  constructor(host) {
    this.host = host;
    // Handed over by an earlier player (adopt), by address without what the link issued anew (looseLink).
    /** @type {?Map<string, DownloadEntry>} */
    this.adopted = null;
    /** @type {?import('./LinkSignature.mjs').LinkChange} */
    this.adoptedLink = null;
    // Taken under another link than its own (?id= may name another video): no part whose address changes with the
    // link is used until one downloaded anew is the same, byte for byte (checkAdopted).
    /** @type {?AdoptCheck} */
    this.adoptCheck = null;
    // Counts clear(): a handed-over file moved after its downloads went is not kept.
    this.storageGeneration = 0;
  }

  /**
   * A handed-over download a request under the link's new signature finds, kept under this one from now on.
   * @param {DownloadRequest} details
   * @param {string} key - The request's identifier, under which none is kept.
   * @return {DownloadEntry|undefined}
   */
  find(details, key) {
    if (!this.adopted?.size) {
      return undefined;
    }
    const loose = this.looseIdentifier(details, false);
    const adopted = this.adopted.get(loose);
    if (!adopted || this.host.downloads().get(this.host.identify(adopted)) !== adopted) {
      return undefined;
    }
    if (this.adoptCheck && this.adoptCheck.state !== 'same') {
      // Downloaded anew, and compared once done (watch).
      if (this.adoptCheck.state === 'pending') this.adoptCheck.candidates.set(key, adopted);
      return undefined;
    }
    this.adopted.delete(loose);
    // Under the new address now; its data stays where the store has it (blobId).
    const oldKey = this.host.identify(adopted);
    adopted.blobId ??= oldKey;
    this.host.downloads().delete(oldKey);
    adopted.url = details.url;
    this.host.keepUnder(adopted, key);
    return adopted;
  }

  /**
   * @param {{url: string, rangeStart?: number, rangeEnd?: number, responseType?: string}} details
   * @param {boolean} old - A download of the old link's (handed over, or before a new link).
   * @return {string}
   */
  looseIdentifier(details, old) {
    const change = this.adoptedLink;
    return this.host.identify({...details, url: change ? looseLink(details.url, change, old) : details.url});
  }

  /**
   * Keeps the downloads for a new link to the source (FreshLink): found without the signature.
   * @param {string} oldUrl
   * @param {string} newUrl
   */
  relink(oldUrl, newUrl) {
    const change = linkChange(oldUrl, newUrl);
    if (!change?.samePlace || !change.params.size || !this.host.downloads()) {
      return;
    }
    this.adoptedLink = change;
    this.#endAdoptCheck(false);
    this.adopted = new Map();
    const adopted = /** @type {Map<string, DownloadEntry>} */ (this.adopted);
    this.host.downloads().forEach((entry) => {
      const loose = this.looseIdentifier(entry, true);
      // The first of twins (one file under two issues of the link) stands for both.
      if (entry.status === DownloadStatus.DOWNLOAD_COMPLETE && !entry.storeRaw && entry.responseType === 'arraybuffer' &&
          !adopted.has(loose)) {
        adopted.set(loose, entry);
      }
    });
  }

  /**
   * The finished downloads as plain records for the next player after a reload (BufferStash).
   * Only a video's files: all of this session's OPFS ones, and of those in RAM at most HandOffRamBytes, in
   * ramOrder. A Blob handed over keeps its bytes in Firefox's main process until the next player owns it
   * (FSBlob.ownBlob): 2.6 GB in RAM held 5.2 GB there (docs/notes/storage.md, "A reload keeps the buffer").
   * @param {Object} [options]
   * @param {string[]} [options.ramOrder] - The next player's first need first (handOffOrder), as looseIdentifier
   *   names them for the link now; RAM files not in it come after those in it.
   * @param {number} [options.ramLimit] - Bytes.
   * @return {{session: ?string, entries: HandedEntry[]}}
   */
  handOff({ramOrder = [], ramLimit = BufferHandOff.HandOffRamBytes} = {}) {
    /** @type {HandedEntry[]} */
    const entries = [];
    /** @type {Array<{entry: DownloadEntry, record: HandedEntry}>} */
    const inRam = [];
    const store = this.host.store();
    const opfs = store?.opfsManager;
    // A buffer still checked is another player's: the stash has it back (a lent one) or it goes.
    const unchecked = this.adoptCheck && this.adoptCheck.state !== 'same' ? new Set(this.adopted?.values()) : null;
    this.host.downloads()?.forEach((entry, identifier) => {
      if (entry.status !== DownloadStatus.DOWNLOAD_COMPLETE || entry.storeRaw || entry.responseType !== 'arraybuffer' ||
          typeof entry.data !== 'function' || unchecked?.has(entry)) {
        return;
      }
      const blobId = entry.blobId ?? identifier;
      const record = {
        url: entry.url,
        rangeStart: entry.rangeStart,
        rangeEnd: entry.rangeEnd,
        responseType: entry.responseType,
        dataSize: entry.dataSize,
      };
      const data = store.blobStore.get(blobId);
      if (store.isInRam(blobId) && data instanceof Blob) {
        inRam.push({entry, record: {...record, blob: data}});
        return;
      }
      const file = opfs?.fileName(blobId);
      if (file) {
        entries.push({...record, file});
      }
    });
    const rank = new Map(ramOrder.map((identifier, i) => [identifier, i]));
    // One still under the link before a new one (adopt, relink) is named as that link's.
    const rankOf = (/** @type {DownloadEntry} */ entry) =>
      rank.get(this.looseIdentifier(entry, false)) ?? rank.get(this.looseIdentifier(entry, true)) ?? ramOrder.length;
    inRam.sort((a, b) => rankOf(a.entry) - rankOf(b.entry));
    let bytes = 0;
    const handed = [];
    for (const {record} of inRam) {
      bytes += /** @type {Blob} */ (record.blob).size;
      if (bytes > ramLimit) break;
      handed.push(record);
    }
    return {session: opfs?.sessionName ?? null, entries: [...handed, ...entries]};
  }

  /**
   * Takes back what an earlier player of this video handed over; its disk files are moved meanwhile.
   * @param {{url: string, session: ?string, entries: HandedEntry[]}} handOff
   * @param {string} url
   * @param {{lent?: boolean}} [how] - lent: found by the tab's page alone (BufferStash.lendNear), so checked whatever
   *   its link, and still the stash's until confirmLent: its disk files are moved only then.
   * @return {{taken: number, bytes: number, onDisk: Promise<number>, checked: Promise<boolean>, check: ?AdoptCheck}}
   *   Taken at once (RAM), the size of all taken (RAM and disk), how many of the disk's once moved, whether it is used:
   *   at once under the same link, else once a part downloaded anew is the same (checkAdopted); and its check, for
   *   confirmLent.
   */
  adopt(handOff, url, {lent = false} = {}) {
    const change = linkChange(handOff.url, url);
    if (change === null || !this.host.store()) {
      return {taken: 0, bytes: 0, onDisk: Promise.resolve(0), checked: Promise.resolve(false), check: null};
    }
    this.#endAdoptCheck(false);
    this.adoptedLink = change;
    // A part that keeps its address is asked for under it, so it is the same file. The others need one of them large
    // enough to prove them all.
    const named = new Set(lent ? handOff.entries : handOff.entries.filter((record) =>
      typeof record?.url === 'string' && changesWithLink(record.url, change)));
    const verify = lent || [...named].some((record) => (record.dataSize || 0) >= BufferHandOff.ProofBytes);
    const entries = verify ? handOff.entries : handOff.entries.filter((record) => !named.has(record));
    /** @type {(same: boolean) => void} */
    let settle = () => {};
    const checked = verify ? new Promise((resolve) => {
      settle = resolve;
    }) : Promise.resolve(true);
    /** @type {(taken: boolean) => void} */
    let confirm = () => {};
    /** @type {Promise<boolean>} */
    const confirmed = lent ? new Promise((resolve) => {
      confirm = resolve;
    }) : Promise.resolve(true);
    /** @type {?AdoptCheck} */
    const check = this.adoptCheck = verify ?
      {state: 'pending', candidates: new Map(), plain: [], settle, lent, confirm, session: handOff.session} : null;
    if (check && lent) {
      // No part of it asked for, or none readable (its files gone with the stash's time): none of it is used.
      setTimeout(() => {
        if (this.adoptCheck !== check || check.state !== 'pending') return;
        this.#dropAdopted(check);
        check.settle(false);
      }, BufferHandOff.LentCheckMs);
    }
    this.adopted = new Map();
    let taken = 0;
    let bytes = 0;
    /** @type {AdoptedFile[]} */
    const disk = [];
    /** @type {AdoptedFile[]} Moved only after the check, which reads one where it is: a move waits for the store to start. */
    const unproven = [];
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {string[]} */
    const inRam = [];
    /** @type {string[]} Used without the check. */
    const plainInRam = [];
    for (const record of entries) {
      if (typeof record?.url !== 'string' || record.responseType !== 'arraybuffer') continue;
      const entry = new DownloadEntry({
        url: record.url,
        rangeStart: record.rangeStart,
        rangeEnd: record.rangeEnd,
        responseType: record.responseType,
        headers: {},
      });
      const identifier = this.host.identify(entry);
      entry.status = DownloadStatus.DOWNLOAD_COMPLETE;
      entry.dataSize = record.dataSize || 0;
      entry.blobId = identifier;
      // One file under two issues of the link: taken once.
      const loose = this.looseIdentifier(entry, true);
      if (seen.has(loose)) continue;
      seen.add(loose);
      if (record.blob instanceof Blob) {
        if (this.host.downloads().has(identifier)) continue;
        entry.data = record.blob;
        this.#keepAdopted(entry);
        (named.has(record) ? inRam : plainInRam).push(identifier);
        taken++;
        bytes += entry.dataSize;
      } else if (typeof record.file === 'string' && handOff.session) {
        if (this.host.downloads().has(identifier)) continue;
        // Here at once, read once its file is moved: in its turn, or at once for a read that comes first.
        /** @type {AdoptedFile} */
        const item = {
          entry,
          identifier,
          session: handOff.session,
          file: record.file,
          generation: this.storageGeneration,
          moved: null,
        };
        const waits = !!check && named.has(record);
        entry.data = async () => {
          try {
            if (waits && !item.moved && check.state !== 'same') {
              try {
                const file = await this.host.store()?.opfsManager?.readSessionFile(item.session, item.file);
                // Read here: moved before its reader has the bytes, the File is gone.
                return file && new Blob([await file.arrayBuffer()]);
              } catch (e) {
                // Moved meanwhile: read again where it went. Else it is lost.
                if (!item.moved) return undefined;
              }
            }
            return await this.#adoptOne(item) ? await this.host.store().getBlob(identifier) : undefined;
          } catch (e) {
            return undefined;
          }
        };
        this.#keepAdopted(entry);
        (waits ? unproven : disk).push(item);
        bytes += entry.dataSize;
      }
    }
    const session = handOff.session;
    const verdict = Promise.all([checked, confirmed]).then(([same, kept]) => ({move: same && kept, ours: !lent || kept}));
    // Nothing of a lent one is moved by time: it is the stash's until its word.
    const wait = lent ? verdict : Promise.race([
      verdict,
      new Promise((resolve) => setTimeout(resolve, unproven.length ? BufferHandOff.MoveAnywayMs : 0, {move: true, ours: true})),
    ]);
    const onDisk = this.#adoptDiskFiles(disk, unproven, session, wait);
    this.#ownAdopted(plainInRam)
        .then(() => Promise.all([checked, confirmed]))
        .then(([used, kept]) => used && kept && this.#ownAdopted(inRam))
        .catch((e) => console.warn('Could not copy a handed-over buffer', e));
    return {taken, bytes, onDisk, checked, check};
  }

  /**
   * Copies the RAM part of a buffer taken back into this page, one file at a time in the order it was handed over
   * in (the playhead's first): until then Firefox's main process holds it as well (FSBlob.ownBlob).
   * @param {string[]} identifiers
   * @return {Promise<void>}
   */
  async #ownAdopted(identifiers) {
    const store = this.host.store();
    for (const identifier of identifiers) {
      if (this.host.store() !== store) return;
      try {
        await store.ownBlob(identifier);
      } catch (e) {
        console.warn('Could not copy a handed-over download', e);
      }
    }
  }

  /**
   * Moves one handed-over file into this session once, whoever asks first.
   * One that cannot be moved, or whose downloads went meanwhile, is dropped.
   * @param {AdoptedFile} item
   * @return {Promise<boolean>} Whether it is here.
   */
  #adoptOne(item) {
    item.moved ??= (async () => {
      // Its downloads went meanwhile (a new source): the old session's files go with it (dropSession).
      if (this.storageGeneration !== item.generation) return false;
      // Let go of meanwhile: its file would stay with nothing to read or delete it.
      if (!this.#held(item.entry)) return false;
      const store = this.host.store();
      let moved = false;
      try {
        moved = !!store && await store.adoptStoredFile(item.identifier, item.session, item.file);
      } catch (e) {
        moved = false;
      }
      if (moved && this.#held(item.entry) && this.host.store() === store && this.storageGeneration === item.generation) {
        return true;
      }
      // The same part downloaded again meanwhile is saved under the same key, and keeps it under a new link
      // (blobId): that file is the new download's now.
      if (moved && !(this.host.store() === store && this.#keepsDataUnder(item.identifier, item.entry))) {
        store.deleteBlob(item.identifier);
      }
      if (this.storageGeneration === item.generation) {
        item.entry.onDataLost?.(new Error('A handed-over download could not be moved here'));
      }
      return false;
    })();
    return item.moved;
  }

  /**
   * @param {DownloadEntry} entry
   * @return {boolean} Whether it is a download here still, under whatever address.
   */
  #held(entry) {
    const downloads = this.host.downloads();
    if (!downloads) return false;
    return downloads.get(/** @type {string} */ (entry.blobId)) === entry || [...downloads.values()].includes(entry);
  }

  /**
   * Whether a download other than this one keeps its data under the store's key: its own key, or the one it had
   * before a new link (blobId).
   * @param {string} key
   * @param {DownloadEntry} except
   * @return {boolean}
   */
  #keepsDataUnder(key, except) {
    for (const [id, entry] of this.host.downloads() ?? []) {
      if (entry !== except && (entry.blobId ?? id) === key) return true;
    }
    return false;
  }

  /** @param {DownloadEntry} entry */
  #keepAdopted(entry) {
    this.host.add(entry);
    const change = this.adoptedLink;
    if (change && (this.adoptCheck?.lent || changesWithLink(entry.url, change))) {
      /** @type {Map<string, DownloadEntry>} */ (this.adopted).set(this.looseIdentifier(entry, true), entry);
    } else {
      this.adoptCheck?.plain.push(entry);
    }
  }

  /**
   * A part downloaded anew while the handed-over buffer waits for its check: compared with the kept one once done.
   * @param {string} key
   * @param {DownloadEntry} entry
   */
  watch(key, entry) {
    const check = this.adoptCheck;
    const kept = check?.state === 'pending' ? check.candidates.get(key) : null;
    if (!check || !kept) return;
    const transfer = entry.transferFile;
    entry.setTransferFunction((done) => {
      Promise.resolve(transfer?.(done)).then(() => this.#checkAdopted(check, key, done, kept))
          .catch((e) => console.warn('Could not compare a handed-over download', e));
    });
  }

  /**
   * The same bytes: the handed-over buffer is this video's, and plays. Others: it is another video's, and goes.
   * @param {AdoptCheck} check
   * @param {string} key
   * @param {DownloadEntry} fresh
   * @param {DownloadEntry} kept
   * @return {Promise<void>}
   */
  async #checkAdopted(check, key, fresh, kept) {
    if (check.state !== 'pending') return;
    check.candidates.delete(key);
    let same = null;
    try {
      const [a, b] = await Promise.all([fresh.getDataFromBlob('arraybuffer'), kept.getDataFromBlob('arraybuffer')]);
      same = sameBytes(/** @type {ArrayBuffer} */ (a), /** @type {ArrayBuffer} */ (b));
    } catch (e) {
      // Not readable: the next part decides.
    }
    if (this.adoptCheck !== check || check.state !== 'pending' || same === null) return;
    if (same && fresh.dataSize < BufferHandOff.ProofBytes) {
      this.#forgetAdopted(kept);
      return;
    }
    if (same) {
      // The parts downloaded anew meanwhile have their kept twins.
      this.#forgetAdopted(kept);
      check.candidates.forEach((twin) => this.#forgetAdopted(twin));
      check.candidates.clear();
      // A lent one plays once the stash let it go (confirmLent).
      check.state = check.lent ? 'confirming' : 'same';
    } else {
      console.warn('A handed-over buffer was another video\'s: it is not used');
      check.plain.forEach((entry) => this.#forgetAdopted(entry));
      this.#dropAdopted(check);
    }
    check.settle(same);
  }

  /**
   * The stash's answer for a lent buffer found to be this video's: let go of to this player (it plays, its disk files
   * are moved), or no longer there (its time up, the background restarted): not used.
   * @param {?AdoptCheck} check - adopt's: an answer for a check that ended meanwhile (a new source) changes nothing.
   * @param {boolean} taken
   * @return {boolean} Whether it is used.
   */
  confirmLent(check, taken) {
    if (!check?.lent) return false;
    if (this.adoptCheck !== check || check.state !== 'confirming') {
      // Let go of to this player, which no longer uses it: its files would stay with nobody to delete them.
      if (taken && check.session) this.host.store()?.dropSession(check.session);
      return false;
    }
    if (!taken) {
      this.#dropAdopted(check);
      return false;
    }
    check.state = 'same';
    check.confirm(true);
    return true;
  }

  /**
   * None of a handed-over buffer is used: what this player holds of it goes. A lent one's files stay the stash's.
   * @param {AdoptCheck} check
   */
  #dropAdopted(check) {
    this.adopted?.forEach((entry) => this.#forgetAdopted(entry));
    this.adopted = null;
    check.state = 'other';
    check.confirm(false);
  }

  /**
   * Lets go of a handed-over download: its data, and its disk file once moved (adoptOne keeps none that failed).
   * @param {DownloadEntry} entry
   */
  #forgetAdopted(entry) {
    this.adopted?.delete(this.looseIdentifier(entry, true));
    const identifier = this.host.identify(entry);
    const downloads = this.host.downloads();
    if (downloads?.get(identifier) === entry) {
      downloads.delete(identifier);
      this.host.store()?.deleteBlob(entry.blobId ?? identifier);
    }
    entry.status = DownloadStatus.DOWNLOAD_FAILED;
  }

  /**
   * @param {boolean} same - What a check still waiting is told.
   */
  #endAdoptCheck(same) {
    const check = this.adoptCheck;
    if (check?.state === 'pending' || check?.state === 'confirming') {
      // Unchecked, it is no download of this video's: a new link (relink) would take it for one.
      this.#dropAdopted(check);
      check.settle(same);
    }
    this.adoptCheck = null;
  }

  /**
   * The downloads went (a new source): nothing handed over is used, nor moved here later.
   */
  clear() {
    this.storageGeneration++;
    this.adopted = null;
    this.adoptedLink = null;
    this.#endAdoptCheck(false);
  }

  /**
   * Moves the handed-over files here, then deletes what is left of their session.
   * @param {AdoptedFile[]} disk
   * @param {AdoptedFile[]} unproven - Moved after the verdict, unless they are another video's.
   * @param {?string} session
   * @param {Promise<{move: boolean, ours: boolean}>} verdict - ours: not the stash's any more.
   * @return {Promise<number>}
   */
  async #adoptDiskFiles(disk, unproven, session, verdict) {
    if (!session) return 0;
    const store = this.host.store();
    let taken = await this.#adoptFiles(disk);
    const {move, ours} = await verdict;
    if (move) taken += await this.#adoptFiles(unproven);
    if (ours && this.host.store() === store) {
      store.dropSession(session);
    }
    return taken;
  }

  /**
   * A few at a time while the player starts: each takes a few ms, and a long video has thousands.
   * @param {AdoptedFile[]} files
   * @return {Promise<number>}
   */
  async #adoptFiles(files) {
    let taken = 0;
    for (let i = 0; i < files.length; i += AdoptAtOnce) {
      const moved = await Promise.all(files.slice(i, i + AdoptAtOnce).map((item) => this.#adoptOne(item)));
      taken += moved.filter(Boolean).length;
    }
    return taken;
  }
}

/**
 * Hands the buffer over as the player goes (beforeunload), for the next player of this video on this page
 * (BufferStash): a reload keeps what was downloaded.
 * @param {FastStreamClient} client
 */
export function handOffBuffer(client) {
  const source = client.source;
  // For the page takeBackBuffer was told (bufferPage): no page, no hand-off. Kept for no time ("Off"): none
  // either, and the reset deletes the files at once.
  if (!source || !client.bufferPage || source.identifier !== client.bufferPage.identifier || !client.downloadManager ||
      client.options.bufferKeep === 0) {
    return;
  }
  const buffer = client.downloadManager.bufferHandOff;
  const {session, entries} = buffer.handOff({
    ramOrder: handOffOrder(client.fragmentsStore, client.state.currentTime,
        [client.getCurrentVideoLevelID(), client.getCurrentAudioLevelID()], (context) => buffer.looseIdentifier(context, false)),
  });
  if (entries.length === 0) {
    return;
  }
  // At once: the page is going. Sent in 1 ms (256 MB), but Firefox keeps the Blobs' bytes in its main process until
  // the next player copies them (BufferHandOff.handOff).
  chrome.runtime.sendMessage({
    type: MessageTypes.BUFFER_STASH,
    page: client.bufferPage.page,
    near: client.bufferPage.near,
    identifier: source.identifier,
    url: source.url,
    session,
    entries,
  })
      .catch((e) => console.warn('Could not hand the buffer over', e));
  // Its disk files are the stash's now: this player's reset must not delete them.
  client.downloadManager.keepStorageOnce();
}

/**
 * Names the session directory the player's reset deletes as it goes: a closing tab's OPFS worker can end before that
 * delete runs, and the background deletes it then (GoneSessions). Called before the reset, after handOffBuffer.
 * @param {FastStreamClient} client
 */
export function tellSessionGone(client) {
  const session = client.downloadManager?.sessionToClear();
  if (!session || !EnvUtils.isExtension()) return;
  chrome.runtime.sendMessage({type: MessageTypes.SESSION_GONE, session})
      .catch((e) => console.warn('Could not name the player\'s files to delete', e));
}

/**
 * Takes back the buffer an earlier player of this video on this page handed over (handOffBuffer).
 * @param {FastStreamClient} client
 * @param {VideoSource} source
 * @return {Promise<void>}
 */
export async function takeBackBuffer(client, source) {
  client.bufferPage = null;
  if (!EnvUtils.isExtension() || source.loadedFromArchive || !/^https?:/i.test(source.url)) {
    return;
  }
  /** @type {*} */
  let answer = null;
  try {
    answer = await chrome.runtime.sendMessage({
      type: MessageTypes.BUFFER_TAKE,
      identifier: source.identifier,
      url: source.url,
    });
  } catch (e) {
    console.warn('Could not ask for a handed-over buffer', e);
    return;
  }
  if (client.source !== source) {
    return;
  }
  // The page this player is on, which its own hand-off names (handOffBuffer).
  client.bufferPage = typeof answer?.page === 'string' ?
    {page: answer.page, near: typeof answer.near === 'string' ? answer.near : '', identifier: source.identifier} : null;
  if (!Array.isArray(answer?.handOff?.entries) || answer.handOff.entries.length === 0) {
    return;
  }
  // Into this realm: Blobs from another realm are not `instanceof Blob` here; their data is shared, not copied.
  const handOff = structuredClone(answer.handOff);
  // The RAM's at once; the disk's while the player starts.
  // Under another link than its own, its data is checked before it plays; one found by the tab's page alone is lent,
  // and told the check's verdict.
  const lent = typeof answer.lent === 'number' ? answer.lent : null;
  const {taken, bytes, onDisk, checked, check} = client.downloadManager.bufferHandOff.adopt(handOff, source.url,
      {lent: lent !== null});
  /** @type {{taken: number, of: number, checked?: boolean}} */
  const record = client.bufferTakenBack = {taken, of: handOff.entries.length};
  checked.then(async (same) => {
    if (lent !== null) {
      // Another source meanwhile: the stash has it back.
      same = same && client.source === source;
      const kept = await chrome.runtime.sendMessage({type: MessageTypes.BUFFER_LENT, lent, same}).catch(() => false);
      same = client.downloadManager.bufferHandOff.confirmLent(check, same && kept === true);
    }
    record.checked = same;
    if (!same || !(bytes > 0) || client.source !== source) return;
    // A reload to mend a load that went wrong keeps what it downloaded: one click starts over without it.
    client.interfaceController.showBufferKept(bytes, () => client.source === source && client.downloadAgain());
  }).catch((e) => console.warn('Could not check a handed-over buffer', e));
  onDisk.then((fromDisk) => {
    record.taken += fromDisk;
    console.log(`Took back ${record.taken} of the ${record.of} downloads a player of this video had`);
  }).catch((e) => console.warn('Could not take back the handed-over files on the disk', e));
}
