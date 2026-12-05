// @ts-check
import {IndexedDBManager} from '../network/IndexedDBManager.mjs';
import {OPFSManager} from '../network/OPFSManager.mjs';

// Offloading backends in preference order. OPFS (via a worker-owned
// FileSystemSyncAccessHandle) beats the Cache API round trip where it works.
//
// Each entry is only a *claim* of support. Every one of these APIs can be
// present and still refuse at runtime, so a backend whose setup() rejects
// hands off to the next one in the chain (see ready()) instead of dropping
// straight to memory. A Firefox private window is exactly that case: it
// exposes navigator.storage.getDirectory and throws SecurityError the moment
// OPFS actually calls it, while the Cache API right behind it works normally.
// Going to memory there would put every buffered fragment in RAM for no
// reason.
const BackendChain = ['opfs', 'cache', 'indexeddb'];

// What blobStore holds for a blob the Cache API has: it is read from there when asked for
// (getBlob), not kept. Reading each one back at once (match().blob()) made a copy in RAM,
// and in a private window always one: Firefox keeps a private Response.blob() in memory
// (dom/fetch/Fetch.cpp, MutableBlobStorage::eOnlyInMemory), so every fragment of the
// 300 s a private window keeps sat in RAM, beside the Cache API's encrypted copy on disk
// (storage/private), for every player tab.
const IN_CACHE = Symbol('in the Cache API');

export class FSBlob {
  /**
   * @param {Object} [options]
   * @param {boolean} [options.memoryOnly] - Never write to disk: a private window's store,
   *   as Firefox keeps a private window's media in RAM (browser.privatebrowsing.
   *   forceMediaMemoryCache). Its blobs stay in RAM, and what does not fit in the RAM budget
   *   is let go of and downloaded again when needed (DownloadScheduler.enforceMemoryBudget).
   */
  constructor({memoryOnly = false} = {}) {
    // Each blob by its identifier: the Blob in RAM, what a backend gave back for it (OPFS a
    // File, IndexedDB a Blob read from disk), or IN_CACHE.
    /** @type {Map<string, Blob|typeof IN_CACHE>} */
    this.blobStore = new Map();
    // Each blob's write to a backend (offloadBlob): true when it got there.
    /** @type {Map<string, Promise<boolean>>} */
    this.blobStorePromises = new Map();
    this.memoryOnly = memoryOnly;
    // The blobs held in RAM, with their sizes: a deferred save keeps its blob here until
    // spill() writes it to disk (the RAM budget, DownloadScheduler.enforceMemoryBudget).
    /** @type {Map<string, number>} */
    this.inRam = new Map();
    // The ones being written to disk now.
    /** @type {Set<string>} */
    this.spilling = new Set();
    // Counts clear()s, so an offload that finishes after one can tell (offloadBlob).
    this.generation = 0;
    this.opfsManager = null;
    this.cache = null;
    this.indexedDBManager = null;
    this.setupPromise = null;
    this.remainingBackends = memoryOnly ? [] : BackendChain.slice();
    // Whether the backend chain was ever started: a store made memory-only starts it when
    // it may write to disk after all (setMemoryOnly).
    this.chainStarted = !memoryOnly;
    // Every disk backend failed: what comes stays in RAM, and the player has to plan for
    // that (DownloadManager.canSpill, DownloadScheduler.updateHasDownloadSpace). Its warning
    // sat in a catch around activateNextBackend() that nothing reached: that absorbs each
    // backend's failure itself.
    this.diskGone = false;
    // A write failed with the backend working: the disk full, or Firefox's quota used up (writeFailed). diskGone with
    // it until the next video (clear).
    this.diskFull = false;

    this.activateNextBackend();

    this.blobIndex = 0;
  }

  /**
   * Starts the most-preferred backend that still claims support, consuming
   * the chain as it goes. Leaves every backend field null - plain in-memory
   * storage - once the chain runs out.
   */
  activateNextBackend() {
    this.opfsManager = null;
    this.cache = null;
    this.indexedDBManager = null;
    this.setupPromise = null;

    while (this.remainingBackends.length) {
      const backend = this.remainingBackends.shift();
      try {
        if (backend === 'opfs') {
          if (!OPFSManager.isSupported()) continue;
          this.opfsManager = new OPFSManager();
          this.setupPromise = this.opfsManager.setup();
          // Best-effort: makes OPFS data less likely to be evicted under
          // storage pressure during a long buffer-heavy session. Never
          // requested anywhere else in the codebase today.
          navigator.storage?.persist?.().catch(() => {});
        } else if (backend === 'cache') {
          if (!window.caches) continue;
          this.cache = true;
          this.setupPromise = this.setupOrphanedCache();
        } else {
          if (!IndexedDBManager.isSupported()) continue;
          this.indexedDBManager = new IndexedDBManager();
          this.setupPromise = this.indexedDBManager.setup();
        }
      } catch (e) {
        // A constructor that throws outright is the same kind of "claimed
        // but unusable" as a setup() that rejects - keep walking the chain.
        console.warn(`FSBlob ${backend} backend could not be started`, e);
        this.opfsManager = null;
        this.cache = null;
        this.indexedDBManager = null;
        this.setupPromise = null;
        continue;
      }
      // ready() is what actually handles a rejected setup. This second,
      // silent .catch() only exists to stop an instance that never gets used
      // (constructed, then the tab/player closes before anything awaits it)
      // from surfacing as an unhandled promise rejection.
      this.setupPromise?.catch?.(() => {});
      return;
    }
  }

  /**
   * Awaits the active backend's setup and, if it failed, moves on to the
   * next backend in the chain before answering.
   *
   * Every async entry point goes through this, and none of them may reject
   * because of it. clear() and deleteBlob() used to await the OPFS manager
   * directly, so a private window's SecurityError travelled up through
   * DownloadManager.reset() into FastStreamClient.setSource(), whose catch
   * abandoned player creation - FastStream came up with no <video> element
   * at all in every Firefox private window.
   *
   * @return {Promise<boolean>} true when an offloading backend is live,
   *     false when storage is now plain memory
   */
  async ready() {
    for (;;) {
      const attempt = this.setupPromise;
      if (!attempt) {
        if (this.chainStarted && !this.memoryOnly && !this.diskGone) {
          this.diskGone = true;
          console.warn('FSBlob: no storage backend works, everything stays in memory');
        }
        return false;
      }
      try {
        await attempt;
        return true;
      } catch (e) {
        // Concurrent callers all wake on the same rejection; only the first
        // one through advances the chain, or they would skip backends.
        if (this.setupPromise === attempt) {
          console.warn('FSBlob backend setup failed, trying the next backend', e);
          this.opfsManager?.close();
          this.blobStorePromises.clear();
          this.activateNextBackend();
        }
      }
    }
  }

  async setupOrphanedCache() {
    const cacheName = 'blob-cache-' + Date.now() + '-' + Math.random();
    const cache = await window.caches.open(cacheName);
    // Orphan it!
    await window.caches.delete(cacheName);
    // Store the cache reference for later use
    this.cache = cache;
  }

  /**
   * @param {string} identifier
   * @param {Blob} blob
   * @param {number} generation - this.generation when the save began (offloadBlob).
   * @return {Promise<boolean>} Whether the blob reached the backend.
   */
  async saveBlobInOPFSAsync(identifier, blob, generation) {
    // Setup is already settled and the backend re-checked by offloadBlob().
    try {
      await /** @type {OPFSManager} */ (this.opfsManager).setFile(identifier, blob);
      const file = await /** @type {OPFSManager} */ (this.opfsManager).getFile(identifier);
      return this.replaceIfStill(identifier, blob, file);
    } catch (e) {
      if (this.opfsManager && !this.opfsManager.worker) {
        // The worker is gone (it crashed, or stopped answering): OPFS is over for this
        // session. Every later fragment stayed in RAM; the next backend takes them now.
        console.warn('The OPFS worker is gone, moving to the next storage backend', e);
        this.opfsManager.close();
        this.activateNextBackend();
        return this.offloadBlob(identifier, blob);
      }
      this.writeFailed(e, generation, identifier, blob);
      return false;
    }
  }

  /**
   * A write failed with its backend still working: the disk is full (Firefox answers "Unknown failure", or writes
   * part of the file), or Firefox's quota is used up. Nothing more is written for this video, or each fragment is let
   * go of, downloaded again and fails again (docs/notes/storage.md, "A full disk"); what is on the disk stays readable.
   * @param {*} e
   * @param {number} generation - this.generation when the write began.
   * @param {string} identifier
   * @param {Blob} blob - What was written: a write that clear() cut short, or whose blob was let go of or saved again
   *   meanwhile (its file deleted under it), says nothing of the disk.
   */
  writeFailed(e, generation, identifier, blob) {
    if (generation !== this.generation || this.blobStore.get(identifier) !== blob) return;
    if (!this.diskGone) console.warn('A write to the disk failed: the rest of this video stays in RAM', e);
    this.diskFull = true;
    this.diskGone = true;
  }

  /**
   * @param {string} identifier
   * @param {Blob} blob
   * @param {number} generation - this.generation when the save began (offloadBlob).
   * @return {Promise<boolean>} Whether the blob reached the backend.
   */
  async saveBlobInIndexedDBAsync(identifier, blob, generation) {
    try {
      // Store file
      await /** @type {IndexedDBManager} */ (this.indexedDBManager).setFile(identifier, blob);
      // Get file
      const file = await /** @type {IndexedDBManager} */ (this.indexedDBManager).getFile(identifier);

      // Delete file to orphan it
      await /** @type {IndexedDBManager} */ (this.indexedDBManager).deleteFile(identifier);

      // The Blob just stored, read back from the database.
      return this.replaceIfStill(identifier, blob, /** @type {Blob} */ (file));
    } catch (e) {
      this.writeFailed(e, generation, identifier, blob);
      return false;
    }
  }

  /**
   * @param {string} identifier
   * @param {Blob} blob
   * @param {number} generation - this.generation when the save began (offloadBlob).
   * @return {Promise<boolean>} Whether the blob reached the backend.
   */
  async saveBlobUsingCache(identifier, blob, generation) {
    const identifierURL = this.getIdentifierURL(identifier);
    // One cache for the put and the check: clear() replaces this.cache meanwhile.
    const cache = /** @type {Cache} */ (this.cache);

    try {
      await cache.put(identifierURL, new Response(blob));

      // Checked, not read: its body stays on disk until getBlob() asks for it. The
      // answer's unread body is let go of at once rather than when it is collected.
      const match = await cache.match(identifierURL);
      match?.body?.cancel().catch(() => {});

      if (!match) {
        // put() resolved but match() came back empty (eviction under quota
        // pressure, or some other Cache API surprise) - leave the original
        // in-memory blob in blobStore alone rather than overwrite it with
        // a marker for nothing and silently lose the data.
        this.writeFailed(new Error('The Cache API kept nothing of a write'), generation, identifier, blob);
        return false;
      }

      return this.replaceIfStill(identifier, blob, IN_CACHE);
    } catch (e) {
      this.writeFailed(e, generation, identifier, blob);
      return false;
    }
  }

  /**
   * Puts what a backend stored in place of the blob held in RAM - only if that blob is still
   * the one held: the same identifier may have been deleted, cleared or saved again while the
   * backend wrote (a fragment let go of and downloaded again), and the old write's answer
   * put the old data back, or took the new one out of the RAM count.
   * @param {string} identifier
   * @param {Blob} blob - What was written.
   * @param {Blob|typeof IN_CACHE} stored - What now stands for it (a File, IN_CACHE).
   * @return {boolean} Whether it took its place.
   */
  replaceIfStill(identifier, blob, stored) {
    if (this.blobStore.get(identifier) !== blob) return false;
    this.blobStore.set(identifier, stored);
    this.inRam.delete(identifier);
    return true;
  }

  /**
   * The Cache API's key of a blob.
   * @param {string} identifier
   * @return {string}
   */
  getIdentifierURL(identifier) {
    return 'https://faststream.online/blob-cache?identifier=' + encodeURIComponent(identifier);
  }

  nextIdentifier() {
    return `blob${this.blobIndex++}`;
  }

  /**
   * Saves a blob, to disk at once unless deferred.
   * @param {Blob} blob
   * @param {string} [identifier]
   * @param {Object} [options]
   * @param {boolean} [options.deferred] - Keep it in RAM until spill() writes it to disk.
   *   Every downloaded fragment was written to disk at once (44 ms for 1.5 MB on OPFS,
   *   measured), and a video that fits in RAM never needed it.
   * @return {Promise<string>} Its identifier.
   */
  async saveBlobAsync(blob, identifier, {deferred = false} = {}) {
    if (!identifier) {
      identifier = this.nextIdentifier();
    }
    this.blobStore.set(identifier, blob);
    this.inRam.set(identifier, blob?.size || 0);
    if (deferred) {
      return identifier;
    }
    const promise = this.offloadBlob(identifier, blob);
    this.blobStorePromises.set(identifier, promise);

    await promise;

    return identifier;
  }

  /**
   * Hands one blob to whichever backend is live once setup has settled,
   * keeping it in memory when none is. The backend is re-read after the
   * await because ready() may have moved the chain along in the meantime.
   * @param {string} identifier
   * @param {Blob} blob
   * @return {Promise<boolean>} true when the blob reached a backend
   */
  async offloadBlob(identifier, blob) {
    const generation = this.generation;
    if (this.diskFull || !await this.ready()) return false;
    let handled = false;
    if (this.opfsManager) {
      handled = await this.saveBlobInOPFSAsync(identifier, blob, generation);
    } else if (this.cache) {
      handled = await this.saveBlobUsingCache(identifier, blob, generation);
    } else if (this.indexedDBManager) {
      handled = await this.saveBlobInIndexedDBAsync(identifier, blob, generation);
    }
    if (generation !== this.generation) {
      // clear() ran meanwhile: what the backend answered was not put back (replaceIfStill),
      // and whatever is under this identifier now is a newer save's.
      return false;
    }
    return handled;
  }

  /**
   * Lets the store write to disk or not, from now on (the option "Keep video on disk when
   * this RAM is full"). Off, nothing more goes to disk; what is there already is read from
   * there until it is deleted. On, a store made memory-only starts its backends.
   * @param {boolean} memoryOnly
   */
  setMemoryOnly(memoryOnly) {
    if (this.memoryOnly === memoryOnly) return;
    this.memoryOnly = memoryOnly;
    if (memoryOnly || this.chainStarted) return;
    this.chainStarted = true;
    this.remainingBackends = BackendChain.slice();
    this.activateNextBackend();
  }

  /**
   * Writes a blob held in RAM to disk, and lets the RAM copy go once it is there. Nothing for
   * a memory-only store, a blob already on disk, or one already on its way: false then means
   * only that this call wrote nothing, and for one on its way (isSpilling) the write still
   * runs. Its caller let go of such a blob as one that could not be stored.
   * @param {string} identifier
   * @return {Promise<boolean>} Whether this call put it on disk.
   */
  async spill(identifier) {
    if (this.memoryOnly || !this.inRam.has(identifier) || this.spilling.has(identifier)) return false;
    // Held in RAM (inRam has it): the Blob itself.
    const blob = /** @type {Blob} */ (this.blobStore.get(identifier));
    this.spilling.add(identifier);
    try {
      const promise = this.offloadBlob(identifier, blob).catch((e) => {
        console.warn('Could not write a blob to disk', e);
        return false;
      });
      this.blobStorePromises.set(identifier, promise);
      return await promise;
    } finally {
      this.spilling.delete(identifier);
    }
  }

  /**
   * Puts a copy made in this page in place of a blob held in RAM. A Blob that came from another page (a buffer
   * handed over, BufferStash) keeps its bytes in Firefox's main process for as long as any page holds it, where the
   * RAM budget does not see them (docs/notes/storage.md, "A reload keeps the buffer"). One a write to disk
   * takes waits for it: written, it is let go of; a write that failed leaves it in RAM, and then it is copied.
   * @param {string} identifier
   * @return {Promise<boolean>} Whether the copy took its place.
   */
  async ownBlob(identifier) {
    if (this.spilling.has(identifier)) await this.blobStorePromises.get(identifier);
    if (!this.inRam.has(identifier) || this.spilling.has(identifier)) return false;
    const blob = /** @type {Blob} */ (this.blobStore.get(identifier));
    const copy = new Blob([await blob.arrayBuffer()], {type: blob.type});
    if (this.spilling.has(identifier)) await this.blobStorePromises.get(identifier);
    if (this.blobStore.get(identifier) !== blob || this.spilling.has(identifier)) return false;
    this.blobStore.set(identifier, copy);
    return true;
  }

  /**
   * Bytes of blobs held in RAM.
   * @return {number}
   */
  ramBytes() {
    let bytes = 0;
    for (const size of this.inRam.values()) bytes += size;
    return bytes;
  }

  /**
   * Bytes of blobs being written to disk now (spill()): RAM that is about to be let go of.
   * @return {number}
   */
  spillingBytes() {
    let bytes = 0;
    for (const identifier of this.spilling) bytes += this.inRam.get(identifier) || 0;
    return bytes;
  }

  /**
   * @param {string} identifier
   * @return {boolean} Whether the blob is being written to disk now (spill()).
   */
  isSpilling(identifier) {
    return this.spilling.has(identifier);
  }

  /**
   * @param {string} identifier
   * @return {boolean} Whether the blob is held in RAM.
   */
  isInRam(identifier) {
    return this.inRam.has(identifier);
  }

  /**
   * Saves a blob without waiting for it (whenStored waits).
   * @param {Blob} blob
   * @return {string} Its identifier.
   */
  saveBlob(blob) {
    const identifier = this.nextIdentifier();
    this.saveBlobAsync(blob, identifier);
    return identifier;
  }

  /**
   * Saves data as a blob, as saveBlob does.
   * @param {Uint8Array} data - A chunk of a file being saved (StreamSaver's memory sink).
   * @return {string} Its identifier.
   */
  createBlob(data) {
    // Over an ArrayBuffer, not shared memory: a saved file's bytes.
    const blob = new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (data)], {type: 'application/octet-stream'});
    return this.saveBlob(blob);
  }

  /**
   * Takes over a download another player stored on the disk (DownloadManager.adopt): its file
   * moved into this store's OPFS session and kept as stored there, not in RAM. Not for a store
   * that keeps nothing on the disk (a private window, "Keep video on disk" off), nor one whose
   * disk is not OPFS.
   * @param {string} identifier - Its identifier here.
   * @param {string} fromSession - The other player's OPFS session directory.
   * @param {string} fromName - The file's name there.
   * @return {Promise<boolean>} Whether it is here now.
   */
  async adoptStoredFile(identifier, fromSession, fromName) {
    if (this.memoryOnly || !await this.ready() || !this.opfsManager) {
      return false;
    }
    try {
      const file = await this.opfsManager.adoptFile(identifier, fromSession, fromName);
      this.blobStore.set(identifier, file);
      this.inRam.delete(identifier);
      return true;
    } catch (e) {
      console.warn('A handed-over download could not be moved here, it will be downloaded again', e);
      return false;
    }
  }

  /**
   * Deletes another player's OPFS session directory: what is left of it once its hand-off was
   * taken (or nothing, without OPFS here: its own prune, 60 s on, takes it).
   * @param {string} session
   */
  dropSession(session) {
    this.opfsManager?.dropSession(session).catch((e) => console.warn('Could not delete an old buffer\'s files', e));
  }

  /**
   * Lets a blob go, from RAM and from the backend.
   * @param {string} identifier
   * @return {Promise<boolean>} true, whether or not the backend could drop its copy.
   */
  async deleteBlob(identifier) {
    this.blobStore.delete(identifier);
    this.inRam.delete(identifier);

    if (this.blobStorePromises.has(identifier)) {
      await this.blobStorePromises.get(identifier);
      // Saved again while this waited (the fragment downloaded anew): the identifier is the
      // new save's now, and so is whatever the backend holds under it. Cleared, the new
      // fragment was lost and downloaded once more.
      if (this.blobStore.has(identifier)) return true;
    }

    this.blobStore.delete(identifier);
    this.blobStorePromises.delete(identifier);
    this.inRam.delete(identifier);

    if (!await this.ready()) return true;

    try {
      if (this.opfsManager) {
        await this.opfsManager.deleteFile(identifier);
      } else if (this.cache) {
        const identifierURL = this.getIdentifierURL(identifier);
        await /** @type {Cache} */ (this.cache).delete(identifierURL);
      } else if (this.indexedDBManager) {
        await this.indexedDBManager.deleteFile(identifier);
      }
    } catch (e) {
      // The blob is already gone from blobStore, so the caller has what it
      // asked for. A backend that can't drop its own copy is not worth
      // rejecting over - see clear() for where that rejection used to land.
      console.warn('FSBlob could not delete this blob from the backend', e);
    }

    return true;
  }

  /**
   * The blob saved under an identifier: the Blob or File itself, or - for one the Cache API
   * holds - a promise of it, read from there now. Every caller awaits what this gives.
   * @param {string} identifier
   * @return {Blob|File|Promise<Blob|undefined>|undefined} undefined once it is gone.
   */
  getBlob(identifier) {
    const blob = this.blobStore.get(identifier);
    if (blob !== IN_CACHE) return blob;
    return this.readFromCache(identifier);
  }

  /**
   * Reads a blob the Cache API holds.
   * @param {string} identifier
   * @return {Promise<Blob|undefined>} undefined when the cache no longer has it.
   */
  async readFromCache(identifier) {
    // A read during clear()'s new setup waits for it: the placeholder (cache === true) is
    // no answer, and "undefined" would have the download manager drop and fetch again
    // what is stored (DownloadEntry.onDataLost).
    await this.ready();
    const cache = this.cache;
    if (!cache || cache === true) return undefined;
    const match = await cache.match(this.getIdentifierURL(identifier));
    return match ? match.blob() : undefined;
  }

  /**
   * Settles once a blob saveBlob() or createBlob() took has reached the backend, or has
   * stayed in memory because it could not. A writer that waits for it keeps no more in RAM
   * than it chooses to (StreamSaver's memory sink).
   * @param {string} identifier
   * @return {Promise<*>}
   */
  whenStored(identifier) {
    return this.blobStorePromises.get(identifier) ?? Promise.resolve();
  }

  async clear() {
    this.blobStore.clear();
    this.blobStorePromises.clear();
    this.inRam.clear();
    // Offloads still running belong to what was cleared (offloadBlob).
    this.generation++;
    await this.clearBackend();
    // The next video tries the disk again: this one's files are gone now, and others may have freed space meanwhile.
    // Only after they are gone, or a write let in before could be deleted under it. ready() says again whether a
    // backend is left at all.
    if (this.diskFull) {
      this.diskFull = false;
      this.diskGone = false;
      await this.ready();
    }
  }

  /** Deletes what the backend holds; never rejects. */
  async clearBackend() {
    if (!await this.ready()) return;

    try {
      if (this.opfsManager) {
        await this.opfsManager.clearStorage();
      } else if (this.cache) {
        // Setup a new cache entirely
        this.cache = true;
        this.setupPromise = this.setupOrphanedCache();
        this.setupPromise.catch(() => {});
        await this.ready();
      } else if (this.indexedDBManager) {
        await this.indexedDBManager.clearStorage();
      }
    } catch (e) {
      // Wiping the backing store is best-effort: the in-memory maps are
      // already empty above, so the caller's invariant holds either way.
      // This must not reject - DownloadManager.reset() awaits it on the
      // FastStreamClient.setSource() path, and a rejection there is caught
      // as "setting the source failed" and leaves the player unbuilt.
      console.warn('FSBlob could not clear the backend', e);
    }
  }

  /**
   * @param {boolean} [removeFiles] - Deletes its OPFS session's files too (OPFSManager.close):
   *   only when nothing will read them again. The other backends keep nothing after a close
   *   (the Cache API's cache is orphaned from the start).
   * @return {Promise<void>|void}
   */
  close(removeFiles = false) {
    return this.opfsManager?.close(removeFiles) ?? this.indexedDBManager?.close();
  }
}
