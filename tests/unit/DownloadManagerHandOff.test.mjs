import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {DownloadStatus} from '../../chrome/player/enums/DownloadStatus.mjs';

// A player hands its finished downloads over as its page goes (handOff), and the next player of
// the video takes them back (adopt), also under a new link whose signature changed (vidmoly's
// ?t=&s= at every load of its page). FreshLink keeps them under its new link the same way
// (relink). The store is a stand-in: what is in RAM, what is on the disk, under which names.

vi.mock('../../chrome/player/modules/FSBlob.mjs', () => ({
  FSBlob: class {
    // Each store its own session directory, as each player's worker makes one.
    static sessions = 0;
    constructor({memoryOnly = false} = {}) {
      this.memoryOnly = memoryOnly;
      this.blobStore = new Map();
      this.inRam = new Map();
      this.names = new Map();
      this.opfsManager = {
        sessionName: `fsblob-${++this.constructor.sessions}-me`,
        fileName: (id) => this.names.get(id) ?? null,
      };
      this.adoptStoredFile = vi.fn(async (id, session, name) => {
        if (name === 'broken') return false;
        this.blobStore.set(id, new Blob([`from ${session}/${name}`]));
        this.names.set(id, 'f' + this.names.size);
        return true;
      });
      this.dropSession = vi.fn();
      this.spill = vi.fn(async (id) => this.inRam.delete(id));
      this.ownBlob = vi.fn(async (id) => this.inRam.has(id));
      this.deleteBlob = vi.fn(async (id) => {
        this.blobStore.delete(id);
        this.inRam.delete(id);
      });
    }
    setMemoryOnly(memoryOnly) {
      this.memoryOnly = memoryOnly;
    }
    isInRam(id) {
      return this.inRam.has(id);
    }
    isSpilling() {
      return false;
    }
    async saveBlobAsync(blob, id) {
      this.blobStore.set(id, blob);
      this.inRam.set(id, blob.size);
      return id;
    }
    getBlob(id) {
      return this.blobStore.get(id);
    }
    close() {}
    async clear() {
      this.blobStore.clear();
      this.inRam.clear();
    }
  },
}));
const {DownloadManager} = await import('../../chrome/player/network/DownloadManager.mjs');
const {handOffBuffer, tellSessionGone} = await import('../../chrome/player/network/BufferHandOff.mjs');

const OLD = 'https://cdn.test/hls/x/master.m3u8?t=AAA&s=100&e=43200';
const NEW = 'https://cdn.test/hls/x/master.m3u8?t=BBB&s=200&e=43200';
const seg = (n, sig = 't=AAA&s=100&e=43200') => `https://cdn.test/hls/x/seg-${n}.ts?${sig}`;
const NEW_SIG = 't=BBB&s=200&e=43200';

/**
 * A player with finished downloads: segments 1 and 2 in RAM, segment 3 on the disk, the
 * playlist (text), a key (raw) and segment 4 still downloading.
 * @return {DownloadManager}
 */
function playerWithDownloads() {
  const manager = new DownloadManager(null);
  const finish = (details, data) => {
    const entry = manager.getFile(details, {}, 0).entry;
    entry.status = DownloadStatus.DOWNLOAD_COMPLETE;
    entry.data = data;
    entry.dataSize = data?.size ?? 0;
    manager.archiveEntryData(entry);
    return entry;
  };
  manager.downloaders = [];
  finish({url: seg(1), responseType: 'arraybuffer'}, new Blob(['one']));
  finish({url: seg(2), responseType: 'arraybuffer'}, new Blob(['two']));
  const onDisk = finish({url: seg(3), responseType: 'arraybuffer'}, new Blob(['three']));
  // Written to the disk since: a File there, no longer in RAM.
  const id3 = manager.getIdentifier(onDisk);
  manager.blobStore.inRam.delete(id3);
  manager.blobStore.names.set(id3, 'f7');
  manager.blobStore.blobStore.set(id3, new Blob(['on disk']));
  finish({url: 'https://cdn.test/hls/x/index.m3u8?t=AAA', responseType: 'text'}, 'playlist');
  const key = manager.getFile({url: 'https://cdn.test/key?t=AAA', responseType: 'arraybuffer', storeRaw: true}, {}, 0).entry;
  key.status = DownloadStatus.DOWNLOAD_COMPLETE;
  key.data = new ArrayBuffer(16);
  manager.getFile({url: seg(4), responseType: 'arraybuffer'}, {}, 0);
  return manager;
}

describe('BufferHandOff.handOff', () => {
  it('hands over a video\'s finished files: RAM ones as Blobs, disk ones as their names', async () => {
    const manager = playerWithDownloads();
    await Promise.resolve();
    const {session, entries} = manager.bufferHandOff.handOff();
    expect(session).toBe(manager.blobStore.opfsManager.sessionName);
    expect(entries.map((e) => [e.url, e.blob ? 'ram' : e.file])).toEqual([
      [seg(1), 'ram'],
      [seg(2), 'ram'],
      [seg(3), 'f7'],
    ]);
    // Plain records: nothing of the entry itself (functions do not survive the message).
    expect(Object.keys(entries[0]).sort()).toEqual(['blob', 'dataSize', 'rangeEnd', 'rangeStart', 'responseType', 'url']);
  });

  it('hands over at most ramLimit of its RAM, in ramOrder, and every disk file', async () => {
    const manager = playerWithDownloads();
    await Promise.resolve();
    const id = (n) => manager.getIdentifier({url: seg(n), responseType: 'arraybuffer'});
    // "two" (3 bytes) first, then "one" (3 bytes): only the first fits in 4 bytes.
    const {entries} = manager.bufferHandOff.handOff({ramOrder: [id(2), id(1)], ramLimit: 4});
    expect(entries.map((e) => [e.url, e.blob ? 'ram' : e.file])).toEqual([[seg(2), 'ram'], [seg(3), 'f7']]);
    // Not in the order: after those in it, as they were.
    expect(manager.bufferHandOff.handOff({ramOrder: [id(2)]}).entries.map((e) => e.url)).toEqual([seg(2), seg(1), seg(3)]);
    expect(manager.bufferHandOff.handOff({ramLimit: 0}).entries.map((e) => e.url)).toEqual([seg(3)]);
  });

  it('ranks a RAM file still under the link before a new one by its place without the signature', async () => {
    const manager = playerWithDownloads();
    await Promise.resolve();
    manager.relink(OLD, NEW);
    // The fragments ask under the new link now; the files are kept under the old one.
    const loose = (n) => manager.bufferHandOff.looseIdentifier({url: seg(n, NEW_SIG), responseType: 'arraybuffer'}, false);
    const {entries} = manager.bufferHandOff.handOff({ramOrder: [loose(2), loose(1)], ramLimit: 4});
    expect(entries.map((e) => e.url)).toEqual([seg(2), seg(3)]);
  });
});

describe('BufferHandOff.adopt', () => {
  let handOff;
  beforeEach(async () => {
    const old = playerWithDownloads();
    await Promise.resolve();
    handOff = {url: OLD, ...old.bufferHandOff.handOff()};
  });

  /**
   * A new player's request: answered from the store at once, or queued for a download.
   * @param {DownloadManager} manager
   * @param {string} url
   * @return {{stored: boolean, entry: Object}}
   */
  const ask = (manager, url) => {
    let stored = false;
    const {entry} = manager.getFile({url, responseType: 'arraybuffer'}, {onSuccess: () => {
      stored = true;
    }}, 0);
    return {stored, entry};
  };

  it('copies the RAM files it took back into this page, in the order they came', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    manager.bufferHandOff.adopt(handOff, OLD);
    await new Promise((resolve) => setTimeout(resolve));
    const id = (n) => manager.getIdentifier({url: seg(n), responseType: 'arraybuffer'});
    expect(manager.blobStore.ownBlob.mock.calls.map(([identifier]) => identifier)).toEqual([id(1), id(2)]);
  });

  it('answers the same link\'s requests from what it took back', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    const {taken, bytes, onDisk} = manager.bufferHandOff.adopt(handOff, OLD);
    // The RAM's at once, the disk's while the player starts.
    expect(taken).toBe(2);
    // All it took, RAM and disk: the notice of a buffer taken back says how much.
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBe(handOff.entries.reduce((sum, entry) => sum + entry.dataSize, 0));
    expect(await onDisk).toBe(1);
    expect(ask(manager, seg(1)).stored).toBe(true);
    expect(ask(manager, seg(3)).stored).toBe(true);
    // The RAM ones are this player's RAM now, counted in its budget.
    expect(manager.blobStore.inRam.size).toBe(2);
    // The disk one moved into this player's session, the old session deleted.
    expect(manager.blobStore.adoptStoredFile).toHaveBeenCalledWith(expect.any(String), handOff.session, 'f7');
    expect(manager.blobStore.dropSession).toHaveBeenCalledWith(handOff.session);
    expect(handOff.session).not.toBe(manager.blobStore.opfsManager.sessionName);
  });

  it('hands over in its turn what it took back, a second reload in a row: its own session and names', async () => {
    const taker = new DownloadManager(null);
    taker.downloaders = [];
    const {onDisk} = taker.bufferHandOff.adopt(handOff, OLD);
    await onDisk;
    const again = taker.bufferHandOff.handOff();
    expect(again.session).toBe(taker.blobStore.opfsManager.sessionName);
    expect(again.entries.map((e) => [e.url, e.blob ? 'ram' : e.file])).toEqual([
      [seg(1), 'ram'],
      [seg(2), 'ram'],
      [seg(3), taker.blobStore.names.get(taker.getIdentifier({url: seg(3), responseType: 'arraybuffer'}))],
    ]);
    expect(taker.blobStore.inRam.size).toBe(2);
  });

  it('takes no other file for one: another query, segment or range', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    await manager.bufferHandOff.adopt(handOff, OLD).onDisk;
    expect(ask(manager, seg(2, NEW_SIG)).stored).toBe(false);
    expect(ask(manager, seg(9)).stored).toBe(false);
    expect(manager.getFile({url: seg(2), rangeStart: 0, rangeEnd: 10, responseType: 'arraybuffer'},
        {}, 0).entry.status).not.toBe(DownloadStatus.DOWNLOAD_COMPLETE);
  });

  it.each([
    ['query', NEW],
    ['path', OLD.replace('/hls/x/', '/hls/y/')],
    ['origin', OLD.replace('cdn.test', 'next.cdn.test')],
  ])('downloads again when the source changes %s', async (_part, url) => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    const {taken, onDisk} = manager.bufferHandOff.adopt(handOff, url);
    expect(taken).toBe(0);
    expect(await onDisk).toBe(0);
    expect(manager.blobStore.adoptStoredFile).not.toHaveBeenCalled();
    expect(manager.blobStore.dropSession).not.toHaveBeenCalled();
    expect(ask(manager, seg(1)).stored).toBe(false);
    expect(ask(manager, seg(3)).stored).toBe(false);
    expect(manager.bufferHandOff.handOff().entries).toEqual([]);
  });

  it('does not carry retained downloads through a FreshLink renewal', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    await manager.bufferHandOff.adopt(handOff, OLD).onDisk;
    expect(ask(manager, seg(1)).stored).toBe(true);
    manager.relink(OLD, NEW);
    expect(ask(manager, seg(1, NEW_SIG)).stored).toBe(false);
    expect(ask(manager, seg(3)).stored).toBe(false);
    expect(manager.bufferHandOff.handOff().entries).toEqual([]);
  });

  it('leaves out a disk file it could not move, and one for a store that keeps none on disk', async () => {
    const broken = {...handOff, entries: handOff.entries.map((e) => (e.file ? {...e, file: 'broken'} : e))};
    const manager = new DownloadManager(null);
    const {taken, onDisk} = manager.bufferHandOff.adopt(broken, OLD);
    expect(taken).toBe(2);
    expect(await onDisk).toBe(0);
    expect(manager.getEntry({url: seg(3), responseType: 'arraybuffer'})).toBeUndefined();
  });

  /** @param {Object} entry - A DownloadEntry. @return {Promise<string>} Its data, as text. */
  const read = async (entry) => new TextDecoder().decode(await entry.getDataFromBlob('arraybuffer'));

  // A request for a disk file before its turn does not download it again (a reload asks for the
  // start at once).
  it('answers a request for a disk file before its turn from the file, moved then, once', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    const {onDisk} = manager.bufferHandOff.adopt(handOff, OLD);
    const {stored, entry} = ask(manager, seg(3));
    expect(stored).toBe(true);
    expect(await read(entry)).toBe(`from ${handOff.session}/f7`);
    expect(await onDisk).toBe(1);
    expect(manager.blobStore.adoptStoredFile).toHaveBeenCalledTimes(1);
    expect(manager.queue).toEqual([]);
  });

  it('drops one it could not move that was asked for first, so the next request downloads it', async () => {
    const broken = {...handOff, entries: handOff.entries.map((e) => (e.file ? {...e, file: 'broken'} : e))};
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    const {onDisk} = manager.bufferHandOff.adopt(broken, OLD);
    const {stored, entry} = ask(manager, seg(3));
    expect(stored).toBe(true);
    // Lost data, as a stored file that cannot be read: the requester fails it, the player asks again.
    await expect(entry.getDataFromBlob('arraybuffer')).rejects.toBeDefined();
    expect(await onDisk).toBe(0);
    expect(manager.getEntry({url: seg(3), responseType: 'arraybuffer'})).toBeUndefined();
    expect(ask(manager, seg(3)).entry.status).not.toBe(DownloadStatus.DOWNLOAD_COMPLETE);
  });

  it('keeps no file moved for a download let go of before its move', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    const {onDisk} = manager.bufferHandOff.adopt(handOff, OLD);
    manager.removeFile({url: seg(3), responseType: 'arraybuffer'});
    expect(await onDisk).toBe(0);
    const id = manager.getIdentifier({url: seg(3), responseType: 'arraybuffer'});
    expect(manager.blobStore.blobStore.has(id)).toBe(false);
  });

  describe('a part let go of while its file was moved, and downloaded again', () => {
    /**
     * Seg 3 let go of while its file is moved (the move ends when `moveEnds` is called), and downloaded again under
     * the same key.
     * @return {Promise<Object>}
     */
    async function letGoWhileMoved() {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      let moveEnds;
      const moving = new Promise((resolve) => {
        moveEnds = resolve;
      });
      const id = manager.getIdentifier({url: seg(3), responseType: 'arraybuffer'});
      const adoptStoredFile = manager.blobStore.adoptStoredFile;
      manager.blobStore.adoptStoredFile = vi.fn(async (key, ...rest) => {
        if (key === id) await moving;
        return adoptStoredFile(key, ...rest);
      });
      const {onDisk} = manager.bufferHandOff.adopt(handOff, OLD);
      manager.removeFile({url: seg(3), responseType: 'arraybuffer'});
      await manager.blobStore.saveBlobAsync(new Blob(['fresh']), id);
      const deletes = () => manager.blobStore.deleteBlob.mock.calls.filter(([deleted]) => deleted === id).length;
      const before = deletes();
      const end = async () => {
        moveEnds();
        await onDisk;
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      return {manager, id, end, deletedSince: () => deletes() - before};
    }

    it('keeps the new download\'s file under that key', async () => {
      const {manager, id, end, deletedSince} = await letGoWhileMoved();
      const fresh = {status: 'fresh download'};
      manager.storage.set(id, fresh);
      await end();
      expect(manager.storage.get(id)).toBe(fresh);
      expect(manager.blobStore.blobStore.has(id)).toBe(true);
      expect(deletedSince()).toBe(0);
    });

    it('keeps it when the new download went on under a new link, its data under the old key', async () => {
      const {manager, id, end, deletedSince} = await letGoWhileMoved();
      manager.storage.set('under the new link', {status: 'fresh download', blobId: id});
      await end();
      expect(manager.blobStore.blobStore.has(id)).toBe(true);
      expect(deletedSince()).toBe(0);
    });

    it('deletes the moved file when the download under that key keeps its data under another', async () => {
      const {manager, id, end, deletedSince} = await letGoWhileMoved();
      manager.storage.set(id, {status: 'fresh download', blobId: 'its own older key'});
      await end();
      expect(deletedSince()).toBe(1);
    });
  });

  it('moves no file after the next source\'s storage went, and lets the old session go', async () => {
    // Each was moved and then deleted: thousands of disk moves for a long video, while the
    // next source started.
    const onDiskFiles = Array.from({length: 20}, (_, n) => ({
      url: seg(100 + n),
      responseType: 'arraybuffer',
      dataSize: 5,
      file: 'f' + n,
    }));
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    const {onDisk} = manager.bufferHandOff.adopt({...handOff, entries: onDiskFiles}, OLD);
    // The first few are on their way at once.
    const begun = manager.blobStore.adoptStoredFile.mock.calls.length;
    expect(begun).toBeLessThan(onDiskFiles.length);
    await manager.clearStorage();
    expect(await onDisk).toBe(0);
    expect(manager.blobStore.adoptStoredFile).toHaveBeenCalledTimes(begun);
    expect(manager.blobStore.dropSession).toHaveBeenCalledWith(handOff.session);
    const id = manager.getIdentifier({url: seg(100), responseType: 'arraybuffer'});
    expect(manager.blobStore.deleteBlob).toHaveBeenCalledWith(id);
    expect(manager.blobStore.blobStore.has(id)).toBe(false);
  });

  it('is gone with the next source\'s storage', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    await manager.bufferHandOff.adopt(handOff, OLD).onDisk;
    await manager.clearStorage();
    expect(ask(manager, seg(1)).stored).toBe(false);
  });
});

describe('DownloadManager.relink', () => {
  it('finds what was downloaded under the old link under a fresh one (FreshLink)', async () => {
    const manager = playerWithDownloads();
    await Promise.resolve();
    manager.relink(OLD, NEW);
    manager.keepStorageOnce();
    await manager.reset();
    manager.downloaders = [];
    let stored = false;
    manager.getFile({url: seg(2, NEW_SIG), responseType: 'arraybuffer'}, {onSuccess: () => {
      stored = true;
    }}, 0);
    expect(stored).toBe(true);
  });
});

describe('a player going', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * @param {number} bufferKeep - Seconds its buffer is kept for the next player; 0 none.
   * @return {Object} A player with downloads on its page, as it goes.
   */
  function goingPlayer(bufferKeep) {
    const manager = playerWithDownloads();
    return {
      source: {identifier: OLD, url: OLD},
      bufferPage: {page: 'https://site.test/watch', near: 'https://site.test/', identifier: OLD},
      options: {bufferKeep},
      fragmentsStore: {},
      state: {currentTime: 0},
      getCurrentVideoLevelID: () => null,
      getCurrentAudioLevelID: () => null,
      downloadManager: manager,
    };
  }

  it('names the session its reset deletes, for the background to delete if the page goes first', async () => {
    // A closing tab's OPFS worker could end before the reset's delete ran: the files stayed until a later player's start.
    const sendMessage = vi.fn(async () => {});
    vi.stubGlobal('chrome', {extension: {}, runtime: {sendMessage}});
    const client = goingPlayer(0);
    await Promise.resolve();
    handOffBuffer(client);
    tellSessionGone(client);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'SESSION_GONE',
      session: client.downloadManager.blobStore.opfsManager.sessionName,
    });
  });

  it('names none it handed over: those files are the next player\'s', async () => {
    const sendMessage = vi.fn(async () => {});
    vi.stubGlobal('chrome', {extension: {}, runtime: {sendMessage}});
    const client = goingPlayer(20);
    await Promise.resolve();
    handOffBuffer(client);
    tellSessionGone(client);
    expect(sendMessage.mock.calls.map(([message]) => message.type)).toEqual(['BUFFER_STASH']);
  });
});
