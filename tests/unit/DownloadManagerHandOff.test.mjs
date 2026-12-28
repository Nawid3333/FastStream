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
        readSessionFile: vi.fn(async (session, name) => new Blob([`from ${session}/${name}`])),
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
const {BufferHandOff, handOffBuffer, tellSessionGone} = await import('../../chrome/player/network/BufferHandOff.mjs');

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

  /**
   * The new player downloads a part: its data comes, and the store keeps it (DownloadEntry's success).
   * @param {DownloadManager} manager
   * @param {string} url
   * @param {string} text
   */
  const download = async (manager, url, text) => {
    const {stored, entry} = ask(manager, url);
    expect(stored).toBe(false);
    entry.status = DownloadStatus.DOWNLOAD_COMPLETE;
    entry.data = new Blob([text]);
    entry.dataSize = text.length;
    entry.transferFile?.(entry);
  };

  // Enough to tell one video from another (ProofBytes).
  const PROOF = 'zero'.repeat(BufferHandOff.ProofBytes / 4);

  /**
   * Takes the hand-off back under the new link, and downloads the part anew that proves it is this video's.
   * @param {DownloadManager} manager
   * @param {*} [from]
   * @return {Promise<{onDisk: Promise<number>}>}
   */
  const takeBackProven = async (manager, from = handOff) => {
    const proof = {url: seg(0), responseType: 'arraybuffer', dataSize: PROOF.length, blob: new Blob([PROOF])};
    const {checked, onDisk} = manager.bufferHandOff.adopt({...from, entries: [proof, ...from.entries]}, NEW);
    await download(manager, seg(0, NEW_SIG), PROOF);
    expect(await checked).toBe(true);
    return {onDisk};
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

  it('deletes the old session only once the last of its files is moved', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    /** @type {Array<() => void>} */
    const moves = [];
    manager.blobStore.adoptStoredFile.mockImplementation(() => new Promise((resolve) => moves.push(() => resolve(true))));
    const file = (n) => ({url: seg(n), responseType: 'arraybuffer', dataSize: 1, file: `f${n}`});
    // More than are moved at once.
    const entries = Array.from({length: 10}, (_, i) => file(i + 1));
    const {onDisk} = manager.bufferHandOff.adopt({...handOff, entries}, OLD);
    let moved = 0;
    while (moved < entries.length) {
      expect(moves.length).toBeGreaterThan(moved);
      expect(manager.blobStore.dropSession).not.toHaveBeenCalled();
      moves[moved++]();
      await new Promise((resolve) => setTimeout(resolve));
    }
    expect(await onDisk).toBe(entries.length);
    expect(manager.blobStore.dropSession).toHaveBeenCalledExactlyOnceWith(handOff.session);
  });

  it('hands over in its turn what it took back, a second reload in a row: its own session and names', async () => {
    const taker = new DownloadManager(null);
    taker.downloaders = [];
    await (await takeBackProven(taker)).onDisk;
    // One under the new link already (the player asked for it), the others as taken back.
    ask(taker, seg(1, NEW_SIG));
    const again = taker.bufferHandOff.handOff();
    expect(again.session).toBe(taker.blobStore.opfsManager.sessionName);
    expect(again.entries.map((e) => [e.url, e.blob ? 'ram' : e.file])).toEqual([
      [seg(2), 'ram'],
      [seg(0, NEW_SIG), 'ram'],
      [seg(1, NEW_SIG), 'ram'],
      [seg(3), taker.blobStore.names.get(taker.getIdentifier({url: seg(3), responseType: 'arraybuffer'}))],
    ]);
    // In RAM once each: the budget counts what it holds, no more.
    expect(taker.blobStore.inRam.size).toBe(3);
  });

  it('finds a file under the new link, its signature left out, and keeps it under the new address', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    await (await takeBackProven(manager)).onDisk;
    const {stored, entry} = ask(manager, seg(1, NEW_SIG));
    expect(stored).toBe(true);
    expect(entry.url).toBe(seg(1, NEW_SIG));
    // Under the new address alone, its data where the store has it.
    expect(manager.getEntry({url: seg(1), responseType: 'arraybuffer'})).toBeUndefined();
    expect(manager.getEntry({url: seg(1, NEW_SIG), responseType: 'arraybuffer'})).toBe(entry);
    manager.removeFile({url: seg(1, NEW_SIG), responseType: 'arraybuffer'});
    expect(manager.blobStore.deleteBlob).toHaveBeenCalledWith(manager.getIdentifier({url: seg(1), responseType: 'arraybuffer'}));
  });

  it('counts a file found under the new link in its RAM, and spills it from there', async () => {
    // Its data stays under the old link's key (blobId): looked up under the new one, the RAM
    // budget saw none of it and could neither spill nor free it.
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    await (await takeBackProven(manager)).onDisk;
    expect(ask(manager, seg(1, NEW_SIG)).stored).toBe(true);
    const details = {url: seg(1, NEW_SIG), responseType: 'arraybuffer'};
    expect(manager.ramBytesOf(details)).toBe(3);
    expect(manager.isInRam(details)).toBe(true);
    expect(await manager.spill(details)).toBe(true);
    expect(manager.blobStore.spill).toHaveBeenCalledWith(manager.getIdentifier({url: seg(1), responseType: 'arraybuffer'}));
    expect(manager.isInRam(details)).toBe(false);
  });

  it('takes no other file for one: another segment, another range', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    await (await takeBackProven(manager)).onDisk;
    expect(ask(manager, seg(9, NEW_SIG)).stored).toBe(false);
    expect(manager.getFile({url: seg(2, NEW_SIG), rangeStart: 0, rangeEnd: 10, responseType: 'arraybuffer'},
        {}, 0).entry.status).not.toBe(DownloadStatus.DOWNLOAD_COMPLETE);
  });

  it('takes one file under two issues of the link once', async () => {
    // A FreshLink renewal downloaded segment 1 again under its new link; both were handed over.
    const twin = {
      url: seg(1, 't=CCC&s=150&e=43200'),
      rangeStart: undefined,
      rangeEnd: undefined,
      responseType: 'arraybuffer',
      dataSize: 3,
      blob: new Blob(['one']),
    };
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    await (await takeBackProven(manager, {...handOff, entries: [...handOff.entries, twin]})).onDisk;
    // Segments 1 and 2, and the one that proved them.
    expect(manager.blobStore.inRam.size).toBe(3);
  });

  it('takes nothing for a link that is no web address', async () => {
    const manager = new DownloadManager(null);
    const {taken, checked} = manager.bufferHandOff.adopt(handOff, 'blob:https://cdn.test/1');
    expect(taken).toBe(0);
    expect(await checked).toBe(false);
  });

  it('uses the very same link\'s at once', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    expect(await manager.bufferHandOff.adopt(handOff, OLD).checked).toBe(true);
    expect(ask(manager, seg(1)).stored).toBe(true);
  });

  it('uses none of another video\'s the query names (?id=), and none on the word of an init segment both have', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = (name, id) => `https://cdn.test/v/${name}?id=${id}`;
    const kept = (name, text) => ({url: file(name, 1), responseType: 'arraybuffer', dataSize: text.length, blob: new Blob([text])});
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    const {checked} = manager.bufferHandOff.adopt({
      url: file('master.m3u8', 1),
      session: null,
      entries: [kept('init.mp4', 'init'), kept('seg-1.m4s', PROOF), kept('seg-2.m4s', PROOF)],
    }, file('master.m3u8', 2));
    await download(manager, file('init.mp4', 2), 'init');
    await new Promise((resolve) => setTimeout(resolve));
    await download(manager, file('seg-1.m4s', 2), PROOF.replace('z', 'Z'));
    expect(await checked).toBe(false);
    expect(ask(manager, file('seg-2.m4s', 2)).stored).toBe(false);
  });

  describe('a signed playlist with plain segments, their addresses the same under any link', () => {
    const part = (name, text) => ({
      url: `https://cdn.test/hls/x/${name}`,
      responseType: 'arraybuffer',
      dataSize: text.length,
      blob: new Blob([text]),
    });
    const plain = {url: OLD, session: null, entries: [part('seg-1.ts', PROOF), part('seg-2.ts', PROOF)]};
    const urls = (manager) => manager.bufferHandOff.handOff().entries.map((entry) => entry.url.split('/').pop());

    it('used at once, and handed on by a second reload', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      expect(await manager.bufferHandOff.adopt(plain, NEW).checked).toBe(true);
      expect(ask(manager, plain.entries[0].url).stored).toBe(true);
      expect(urls(manager)).toEqual(['seg-1.ts', 'seg-2.ts']);
    });

    it('a signed init segment, too small to prove anything: downloaded anew, the segments used all the same', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const init = part('init.mp4?t=AAA&s=100&e=43200', 'init');
      expect(await manager.bufferHandOff.adopt({...plain, entries: [init, ...plain.entries]}, NEW).checked).toBe(true);
      expect(ask(manager, 'https://cdn.test/hls/x/init.mp4?' + NEW_SIG).stored).toBe(false);
      expect(urls(manager)).toEqual(['seg-1.ts', 'seg-2.ts']);
    });

    it('gone with the rest once a signed part shows that the buffer is another video\'s', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked} = manager.bufferHandOff.adopt(
          {...plain, entries: [...plain.entries, part('alt-1.ts?t=AAA&s=100&e=43200', PROOF)]}, NEW);
      await download(manager, 'https://cdn.test/hls/x/alt-1.ts?' + NEW_SIG, PROOF.replace('z', 'Z'));
      expect(await checked).toBe(false);
      expect(urls(manager)).toEqual(['alt-1.ts?' + NEW_SIG]);
    });

    it('kept through a fresh link while signed parts still wait for their check', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked} = manager.bufferHandOff.adopt(
          {...plain, entries: [...plain.entries, part('alt-1.ts?t=AAA&s=100&e=43200', PROOF)]}, NEW);
      manager.relink(NEW, NEW.replace('BBB', 'CCC'));
      expect(await checked).toBe(false);
      expect(urls(manager)).toEqual(['seg-1.ts', 'seg-2.ts']);
    });

    it('copied into this page without waiting for the signed parts\' check', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      manager.bufferHandOff.adopt({...plain, entries: [part('alt-1.ts?t=AAA&s=100&e=43200', PROOF), ...plain.entries]}, NEW);
      await new Promise((resolve) => setTimeout(resolve));
      expect(manager.blobStore.ownBlob.mock.calls.map(([id]) => id))
          .toEqual(plain.entries.map((entry) => manager.getIdentifier(entry)));
    });
  });

  describe('under another link: none of it until a part downloaded anew is the same', () => {
    const {ProofBytes} = BufferHandOff;
    beforeEach(() => {
      BufferHandOff.ProofBytes = 1;
    });
    afterEach(() => {
      BufferHandOff.ProofBytes = ProofBytes;
    });

    /**
     * The hand-off as a hoster that puts its token in the path, and later loads from another node, issues it.
     * @param {string} from - The old link's place, e.g. 'https://cdn.test/hls/AAA/'.
     * @return {*}
     */
    const issuedAt = (from) => ({
      ...handOff,
      url: `${from}master.m3u8`,
      entries: handOff.entries.map((entry) => ({
        ...entry,
        url: entry.url.replace('https://cdn.test/hls/x/', from).split('?')[0],
      })),
    });

    it('a token in the path: the same bytes, and the rest is used', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {taken, checked, onDisk} = manager.bufferHandOff.adopt(issuedAt('https://cdn.test/hls/AAA/'), 'https://cdn.test/hls/BBB/master.m3u8');
      expect(taken).toBe(2);
      await download(manager, 'https://cdn.test/hls/BBB/seg-1.ts', 'one');
      expect(await checked).toBe(true);
      await onDisk;
      expect(ask(manager, 'https://cdn.test/hls/BBB/seg-2.ts').stored).toBe(true);
      expect(ask(manager, 'https://cdn.test/hls/BBB/seg-3.ts').stored).toBe(true);
      // Another segment is none of them.
      expect(ask(manager, 'https://cdn.test/hls/BBB/seg-9.ts').stored).toBe(false);
    });

    it('another host', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked} = manager.bufferHandOff.adopt(issuedAt('https://node1.cdn.test/hls/x/'), 'https://node7.cdn.test/hls/x/master.m3u8');
      await download(manager, 'https://node7.cdn.test/hls/x/seg-2.ts', 'two');
      expect(await checked).toBe(true);
      expect(ask(manager, 'https://node7.cdn.test/hls/x/seg-1.ts').stored).toBe(true);
    });

    it('a part on the disk is compared where it is: a store still starting up holds nothing up', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      /** @type {() => void} */
      let start = () => {};
      const started = new Promise((resolve) => {
        start = () => resolve(true);
      });
      const adoptStoredFile = manager.blobStore.adoptStoredFile;
      manager.blobStore.adoptStoredFile = vi.fn((...args) => started.then(() => adoptStoredFile(...args)));
      const {checked, onDisk} = manager.bufferHandOff.adopt(handOff, NEW);
      await download(manager, seg(3, NEW_SIG), `from ${handOff.session}/f7`);
      expect(await Promise.race([checked, new Promise((resolve) => setTimeout(resolve, 500, 'still waits'))])).toBe(true);
      expect(ask(manager, seg(2, NEW_SIG)).stored).toBe(true);
      expect(manager.blobStore.dropSession).not.toHaveBeenCalled();
      start();
      await onDisk;
      expect(manager.blobStore.dropSession).toHaveBeenCalledWith(handOff.session);
    });

    it('the disk files wait for the check only so long: then they are moved, and it goes on with them here', async () => {
      vi.useFakeTimers();
      try {
        const manager = new DownloadManager(null);
        manager.downloaders = [];
        const {checked, onDisk} = manager.bufferHandOff.adopt(handOff, NEW);
        await vi.advanceTimersByTimeAsync(2900);
        expect(manager.blobStore.adoptStoredFile).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        expect(manager.blobStore.adoptStoredFile).toHaveBeenCalledWith(expect.any(String), handOff.session, 'f7');
        expect(manager.blobStore.dropSession).toHaveBeenCalledWith(handOff.session);
        expect(await onDisk).toBe(1);
        // Not used unchecked all the same, and read from here: its old session is gone.
        manager.blobStore.opfsManager.readSessionFile.mockRejectedValue(new DOMException('gone', 'NotFoundError'));
        await download(manager, seg(3, NEW_SIG), `from ${handOff.session}/f7`);
        expect(await checked).toBe(true);
        expect(ask(manager, seg(2, NEW_SIG)).stored).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('an old session whose disk files need no check goes without waiting for the others\' check', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const entries = handOff.entries.map((entry) => entry.file ? {...entry, url: entry.url.split('?')[0]} : entry);
      const {onDisk} = manager.bufferHandOff.adopt({...handOff, entries}, NEW);
      expect(await onDisk).toBe(1);
      expect(manager.blobStore.dropSession).toHaveBeenCalledWith(handOff.session);
    });

    it('a part whose file is moved while the check reads it is read again where it went', async () => {
      const gone = () => new DOMException('gone', 'NotFoundError');
      // Its lookup in the old session, and the read of a file found there.
      for (const slow of ['lookup', 'read']) {
        vi.useFakeTimers();
        try {
          const manager = new DownloadManager(null);
          manager.downloaders = [];
          /** @type {() => void} */
          let fail = () => {};
          const late = new Promise((_, reject) => {
            fail = () => reject(gone());
          });
          late.catch(() => {});
          const file = Object.assign(new Blob(['x']), {arrayBuffer: () => late});
          manager.blobStore.opfsManager.readSessionFile.mockImplementation(async () => slow === 'lookup' ? late : file);
          const {checked, onDisk} = manager.bufferHandOff.adopt(handOff, NEW);
          await download(manager, seg(3, NEW_SIG), `from ${handOff.session}/f7`);
          await vi.advanceTimersByTimeAsync(BufferHandOff.MoveAnywayMs + 100);
          expect(await onDisk).toBe(1);
          fail();
          vi.useRealTimers();
          expect(await Promise.race([checked, new Promise((resolve) => setTimeout(resolve, 300, `still waits (${slow})`))])).toBe(true);
          expect(ask(manager, seg(2, NEW_SIG)).stored).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      }
    });

    it('a part the check could not read is let go of, and its file not moved here later', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.useFakeTimers();
      try {
        const manager = new DownloadManager(null);
        manager.downloaders = [];
        manager.blobStore.opfsManager.readSessionFile.mockRejectedValue(new DOMException('busy', 'NoModificationAllowedError'));
        const {onDisk} = manager.bufferHandOff.adopt(handOff, NEW);
        await download(manager, seg(3, NEW_SIG), `from ${handOff.session}/f7`);
        await vi.advanceTimersByTimeAsync(BufferHandOff.MoveAnywayMs + 100);
        expect(await onDisk).toBe(0);
        expect(manager.blobStore.adoptStoredFile).not.toHaveBeenCalled();
        expect(manager.blobStore.dropSession).toHaveBeenCalledWith(handOff.session);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a lent buffer\'s disk files are not moved by time, only on the stash\'s word', async () => {
      vi.useFakeTimers();
      try {
        const manager = new DownloadManager(null);
        manager.downloaders = [];
        manager.bufferHandOff.adopt(handOff, NEW, {lent: true});
        await vi.advanceTimersByTimeAsync(10000);
        expect(manager.blobStore.adoptStoredFile).not.toHaveBeenCalled();
        expect(manager.blobStore.dropSession).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('the disk files are moved after the check, another video\'s deleted with their session', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (const [text, same] of [['one', true], ['uno', false]]) {
        const manager = new DownloadManager(null);
        manager.downloaders = [];
        const {checked, onDisk} = manager.bufferHandOff.adopt(handOff, NEW);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(manager.blobStore.adoptStoredFile).not.toHaveBeenCalled();
        await download(manager, seg(1, NEW_SIG), String(text));
        expect(await checked).toBe(same);
        expect(await onDisk).toBe(same ? 1 : 0);
        expect(manager.blobStore.adoptStoredFile).toHaveBeenCalledTimes(same ? 1 : 0);
        expect(manager.blobStore.dropSession).toHaveBeenCalledWith(handOff.session);
        expect(ask(manager, seg(3, NEW_SIG)).stored).toBe(same);
      }
    });

    it('other bytes: another video\'s, all of it let go of, none used', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked} = manager.bufferHandOff.adopt(issuedAt('https://cdn.test/hls/AAA/'), 'https://cdn.test/hls/BBB/master.m3u8');
      await download(manager, 'https://cdn.test/hls/BBB/seg-1.ts', 'uno');
      expect(await checked).toBe(false);
      expect(ask(manager, 'https://cdn.test/hls/BBB/seg-2.ts').stored).toBe(false);
      expect(manager.blobStore.deleteBlob).toHaveBeenCalledWith(
          manager.getIdentifier({url: 'https://cdn.test/hls/AAA/seg-2.ts', responseType: 'arraybuffer'}));
      expect(manager.bufferHandOff.adopted).toBe(null);
    });

    it('a file whose whole link changed: its ranges under the new one', async () => {
      const OLD_FILE = 'https://n1.files.test/a8f3k2/movie~x1.mp4?token=1';
      const NEW_FILE = 'https://n4.files.test/q09zz1/movie~y7.mp4?token=2';
      const part = (url, start, end, text) => ({
        url,
        rangeStart: start,
        rangeEnd: end,
        responseType: 'arraybuffer',
        dataSize: text.length,
        blob: new Blob([text]),
      });
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked} = manager.bufferHandOff.adopt({
        url: OLD_FILE,
        session: null,
        entries: [part(OLD_FILE, 0, 99, 'head'), part(OLD_FILE, 100, 199, 'rest')],
      }, NEW_FILE);
      const first = manager.getFile({url: NEW_FILE, rangeStart: 0, rangeEnd: 99, responseType: 'arraybuffer'}, {}, 0).entry;
      expect(first.status).not.toBe(DownloadStatus.DOWNLOAD_COMPLETE);
      first.status = DownloadStatus.DOWNLOAD_COMPLETE;
      first.data = new Blob(['head']);
      first.dataSize = 4;
      first.transferFile?.(first);
      expect(await checked).toBe(true);
      let stored = false;
      manager.getFile({url: NEW_FILE, rangeStart: 100, rangeEnd: 199, responseType: 'arraybuffer'}, {onSuccess: () => {
        stored = true;
      }}, 0);
      expect(stored).toBe(true);
    });

    it('lent by the stash: checked, and used once the stash let it go', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked, onDisk, check} = manager.bufferHandOff.adopt(handOff, NEW, {lent: true});
      await download(manager, seg(1, NEW_SIG), 'one');
      expect(await checked).toBe(true);
      // Not before the stash's word, and nothing of it moved.
      expect(ask(manager, seg(2, NEW_SIG)).stored).toBe(false);
      expect(manager.blobStore.adoptStoredFile).not.toHaveBeenCalled();
      expect(manager.bufferHandOff.confirmLent(check, true)).toBe(true);
      expect(await onDisk).toBe(1);
      expect(manager.blobStore.adoptStoredFile).toHaveBeenCalledWith(expect.any(String), handOff.session, 'f7');
      expect(manager.blobStore.dropSession).toHaveBeenCalledWith(handOff.session);
      expect(ask(manager, seg(3, NEW_SIG)).stored).toBe(true);
    });

    it('lent: a part on the disk is compared where it is', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked} = manager.bufferHandOff.adopt(handOff, NEW, {lent: true});
      await download(manager, seg(3, NEW_SIG), `from ${handOff.session}/f7`);
      expect(await checked).toBe(true);
      expect(manager.blobStore.opfsManager.readSessionFile).toHaveBeenCalledWith(handOff.session, 'f7');
      expect(manager.blobStore.adoptStoredFile).not.toHaveBeenCalled();
    });

    it('lent, another video\'s: nothing of it moved or deleted, its files stay the stash\'s', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked, onDisk} = manager.bufferHandOff.adopt(handOff, NEW, {lent: true});
      await download(manager, seg(1, NEW_SIG), 'uno');
      expect(await checked).toBe(false);
      expect(await onDisk).toBe(0);
      expect(manager.blobStore.adoptStoredFile).not.toHaveBeenCalled();
      expect(manager.blobStore.dropSession).not.toHaveBeenCalled();
      expect(ask(manager, seg(2, NEW_SIG)).stored).toBe(false);
      // Nothing of it goes on to the next player.
      expect(manager.bufferHandOff.handOff().entries.map((e) => e.url)).toEqual([seg(1, NEW_SIG)]);
    });

    it('lent, the stash no longer has it (its time up): not used', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked, onDisk, check} = manager.bufferHandOff.adopt(handOff, NEW, {lent: true});
      await download(manager, seg(1, NEW_SIG), 'one');
      expect(await checked).toBe(true);
      expect(manager.bufferHandOff.confirmLent(check, false)).toBe(false);
      expect(await onDisk).toBe(0);
      expect(ask(manager, seg(2, NEW_SIG)).stored).toBe(false);
    });

    it('lent, the stash\'s yes after a new source: not used, its files deleted (nobody else has them)', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked, check} = manager.bufferHandOff.adopt(handOff, NEW, {lent: true});
      await download(manager, seg(1, NEW_SIG), 'one');
      expect(await checked).toBe(true);
      await manager.clearStorage();
      expect(manager.bufferHandOff.confirmLent(check, true)).toBe(false);
      expect(manager.blobStore.dropSession).toHaveBeenCalledWith(handOff.session);
      expect(manager.blobStore.adoptStoredFile).not.toHaveBeenCalled();
    });

    it('lent, no part of it ever compared: the check gives up before the stash has it back', async () => {
      vi.useFakeTimers();
      try {
        const manager = new DownloadManager(null);
        manager.downloaders = [];
        const {checked, onDisk} = manager.bufferHandOff.adopt(handOff, NEW, {lent: true});
        vi.advanceTimersByTime(BufferHandOff.LentCheckMs);
        expect(await checked).toBe(false);
        expect(await onDisk).toBe(0);
        expect(manager.blobStore.dropSession).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a check ended before its verdict (a new link): nothing it held stays, nor goes on to the next player', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked} = manager.bufferHandOff.adopt(issuedAt('https://cdn.test/hls/AAA/'), 'https://cdn.test/hls/BBB/master.m3u8?s=1');
      manager.relink('https://cdn.test/hls/BBB/master.m3u8?s=1', 'https://cdn.test/hls/BBB/master.m3u8?s=2');
      expect(await checked).toBe(false);
      expect(manager.blobStore.deleteBlob).toHaveBeenCalledWith(
          manager.getIdentifier({url: 'https://cdn.test/hls/AAA/seg-2.ts', responseType: 'arraybuffer'}));
      expect(manager.bufferHandOff.handOff().entries).toEqual([]);
    });

    it('a new source before the check: the check ends, nothing used', async () => {
      const manager = new DownloadManager(null);
      manager.downloaders = [];
      const {checked} = manager.bufferHandOff.adopt(issuedAt('https://cdn.test/hls/AAA/'), 'https://cdn.test/hls/BBB/master.m3u8');
      await manager.clearStorage();
      expect(await checked).toBe(false);
    });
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

  it('answers it under the new link as well', async () => {
    const manager = new DownloadManager(null);
    manager.downloaders = [];
    const {onDisk} = await takeBackProven(manager);
    const {stored, entry} = ask(manager, seg(3, NEW_SIG));
    expect(stored).toBe(true);
    expect(entry.url).toBe(seg(3, NEW_SIG));
    expect(await read(entry)).toBe(`from ${handOff.session}/f7`);
    expect(await onDisk).toBe(1);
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
    await (await takeBackProven(manager)).onDisk;
    await manager.clearStorage();
    expect(ask(manager, seg(1, NEW_SIG)).stored).toBe(false);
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
