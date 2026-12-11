// @ts-check
import {DownloadStatus} from '../enums/DownloadStatus.mjs';
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {DownloadEntry} from './DownloadEntry.mjs';
import {handOffOrder} from './HandOffOrder.mjs';
import {linkChange, looseLink} from './LinkSignature.mjs';

const AdoptAtOnce = 8;

/** @typedef {import('./DownloadEntry.mjs').DownloadRequest} DownloadRequest */
/** @typedef {import('../../background/BufferStash.mjs').HandedEntry} HandedEntry */
/** @typedef {import('../FastStreamClient.mjs').FastStreamClient} FastStreamClient */
/** @typedef {import('../VideoSource.mjs').VideoSource} VideoSource */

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
 * A download manager's buffer handed over as its player goes and taken back by the next player of the video
 * (docs/notes/storage.md, "A reload keeps the buffer"), and the downloads it keeps for a new link (relink).
 */
export class BufferHandOff {
  /** The most of its RAM a going player hands over (handOff): what is in RAM beyond it is downloaded again. */
  static HandOffRamBytes = 500e6;

  /** @param {HandOffHost} host */
  constructor(host) {
    this.host = host;
    // Downloads from this player available under a refreshed link (relink).
    /** @type {?Map<string, DownloadEntry>} */
    this.adopted = null;
    /** @type {?import('./LinkSignature.mjs').LinkChange} */
    this.adoptedLink = null;
    // Downloads handed over by an earlier player are tied to the exact source URL.
    this.retained = new WeakSet();
    // Counts clear(): a handed-over file moved after its downloads went is not kept.
    this.storageGeneration = 0;
  }

  /**
   * A download a request under the link's new signature finds, kept under this one from now on.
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
    this.adopted = new Map();
    const adopted = /** @type {Map<string, DownloadEntry>} */ (this.adopted);
    this.host.downloads().forEach((entry, identifier) => {
      if (this.retained.has(entry)) {
        // A refreshed URL cannot inherit downloads from an earlier player through an exact key or an alias.
        this.host.downloads().delete(identifier);
        this.host.store()?.deleteBlob(entry.blobId ?? identifier);
        entry.status = DownloadStatus.DOWNLOAD_FAILED;
        return;
      }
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
    this.host.downloads()?.forEach((entry, identifier) => {
      if (entry.status !== DownloadStatus.DOWNLOAD_COMPLETE || entry.storeRaw || entry.responseType !== 'arraybuffer' ||
          typeof entry.data !== 'function') {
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
    // One still under the link before a new one (relink) is named as that link's.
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
   * @return {{taken: number, bytes: number, onDisk: Promise<number>}}
   */
  adopt(handOff, url) {
    // A matching part cannot establish the identity of any other part. Changed links download again.
    if (handOff.url !== url || !/^https?:\/\//i.test(url) || !this.host.store()) {
      return {taken: 0, bytes: 0, onDisk: Promise.resolve(0)};
    }
    let taken = 0;
    let bytes = 0;
    /** @type {AdoptedFile[]} */
    const disk = [];
    /** @type {string[]} */
    const inRam = [];
    for (const record of handOff.entries) {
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
      if (this.host.downloads().has(identifier)) continue;
      if (record.blob instanceof Blob) {
        entry.data = record.blob;
        this.retained.add(entry);
        this.host.add(entry);
        inRam.push(identifier);
        taken++;
        bytes += entry.dataSize;
      } else if (typeof record.file === 'string' && handOff.session) {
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
        entry.data = async () => {
          try {
            return await this.#adoptOne(item) ? await this.host.store().getBlob(identifier) : undefined;
          } catch (e) {
            return undefined;
          }
        };
        this.retained.add(entry);
        this.host.add(entry);
        disk.push(item);
        bytes += entry.dataSize;
      }
    }
    const onDisk = this.#adoptDiskFiles(disk, handOff.session);
    this.#ownAdopted(inRam).catch((e) => console.warn('Could not copy a handed-over buffer', e));
    return {taken, bytes, onDisk};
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
      const store = this.host.store();
      let moved = false;
      try {
        moved = !!store && await store.adoptStoredFile(item.identifier, item.session, item.file);
      } catch (e) {
        moved = false;
      }
      // Let go of meanwhile: its file would stay with nothing to read or delete it.
      const kept = !item.entry.aborted && item.entry.status === DownloadStatus.DOWNLOAD_COMPLETE;
      if (moved && kept && this.host.store() === store && this.storageGeneration === item.generation) {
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

  /**
   * The downloads went (a new source): nothing handed over is used, nor moved here later.
   */
  clear() {
    this.storageGeneration++;
    this.adopted = null;
    this.adoptedLink = null;
    this.retained = new WeakSet();
  }

  /**
   * A few at a time while the player starts: each takes a few ms, and a long video has thousands.
   * @param {AdoptedFile[]} disk
   * @param {?string} session
   * @return {Promise<number>}
   */
  async #adoptDiskFiles(disk, session) {
    const store = this.host.store();
    let taken = 0;
    for (let i = 0; i < disk.length && session; i += AdoptAtOnce) {
      const moved = await Promise.all(disk.slice(i, i + AdoptAtOnce).map((item) => this.#adoptOne(item)));
      taken += moved.filter(Boolean).length;
    }
    if (session && this.host.store() === store) {
      store.dropSession(session);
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
  if (answer.handOff.url !== source.url) return;
  // Into this realm: Blobs from another realm are not `instanceof Blob` here; their data is shared, not copied.
  const handOff = structuredClone(answer.handOff);
  const {taken, bytes, onDisk} = client.downloadManager.bufferHandOff.adopt(handOff, source.url);
  const record = client.bufferTakenBack = {taken, of: handOff.entries.length, checked: bytes > 0};
  if (bytes > 0) {
    // A reload to mend a load that went wrong keeps what it downloaded: one click starts over without it.
    client.interfaceController.showBufferKept(bytes, () => client.source === source && client.downloadAgain());
  }
  onDisk.then((fromDisk) => {
    record.taken += fromDisk;
    console.log(`Took back ${record.taken} of the ${record.of} downloads a player of this video had`);
  }).catch((e) => console.warn('Could not take back the handed-over files on the disk', e));
}
