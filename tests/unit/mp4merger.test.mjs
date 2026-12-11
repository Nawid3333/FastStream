import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ISOFile} from '../../chrome/player/modules/mp4box/mp4box.all.mjs';
import {fragment, initSegment, videoTrack} from './helpers/fmp4.mjs';
import {find, readDuration, readMp4} from './helpers/mp4boxes.mjs';

// MP4Merger joins a DASH or fMP4 HLS stream's fragments into one MP4 (patched mp4box), read back
// box by box.

// Every blob store made, to see which were closed.
const stores = [];

vi.mock('../../chrome/player/modules/FSBlob.mjs', () => ({
  FSBlob: class {
    constructor() {
      stores.push(this);
      this.blobs = new Map();
      this.next = 0;
      this.closed = false;
      // Without OPFS finalize() builds the file as a Blob.
      this.opfsManager = globalThis.mergerOpfs ?? null;
    }
    saveBlob(blob) {
      const id = `blob${this.next++}`;
      this.blobs.set(id, blob);
      return id;
    }
    getBlob(id) {
      return this.blobs.get(id);
    }
    close(removeFiles) {
      this.closed = true;
      this.removedFiles = !!removeFiles;
    }
  },
}));

vi.mock('../../chrome/player/utils/BlobManager.mjs', () => ({
  BlobManager: {
    getDataFromBlob: async (blob) => blob.arrayBuffer(),
  },
}));

const {MP4Merger} = await import('../../chrome/player/modules/dash2mp4/mp4merger.mjs');

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete globalThis.mergerOpfs;
});

/**
 * Merges a video-only stream and reads the file back.
 * @param {Object} track from videoTrack()
 * @param {Blob[]} fragments
 * @param {number} duration in seconds
 * @return {Promise<Object>} readMp4() of the file
 */
async function merge(track, fragments, duration) {
  const zipped = fragments.map((data) => ({track: 0, getEntry: async () => ({getData: async () => data, getDataFromBlob: async () => data.arrayBuffer()})}));
  const blob = await new MP4Merger().convert(duration, initSegment(track), 0, null, zipped);
  return readMp4(new Uint8Array(await blob.arrayBuffer()));
}

describe('MP4Merger: what it writes', () => {
  it('writes negative composition offsets into a signed (version 1) ctts', async () => {
    // CMAF with B pictures: trun version 1, so the ctts is version 1 too (signed offsets).
    const track = videoTrack({timescale: 90000});
    const samples = [
      {duration: 3000, cts: 0, key: true},
      {duration: 3000, cts: 3000},
      {duration: 3000, cts: -3000},
      {duration: 3000, cts: 3000},
      {duration: 3000, cts: -3000},
    ];
    const {tracks} = await merge(track, [fragment(track, 1, 0, samples)], 15000 / 90000);

    expect(tracks.vide.ctts.version).toBe(1);
    expect(tracks.vide.ctts.offsets).toEqual(samples.map((sample) => sample.cts));
  });

  it('keeps a version 0 ctts when no offset is negative', async () => {
    const track = videoTrack({timescale: 90000});
    const samples = [
      {duration: 3000, cts: 3000, key: true},
      {duration: 3000, cts: 6000},
      {duration: 3000, cts: 0},
    ];
    const {tracks} = await merge(track, [fragment(track, 1, 0, samples)], 9000 / 90000);

    expect(tracks.vide.ctts.version).toBe(0);
    expect(tracks.vide.ctts.offsets).toEqual([3000, 6000, 0]);
  });

  it('writes an edit longer than 2^32 ticks of the movie timescale in full', async () => {
    // A 10 MHz timescale passes 2^32 after 7 min 9 s: the edit is 64-bit.
    const timescale = 10000000;
    const track = videoTrack({timescale});
    const minute = 60 * timescale;
    const samples = Array.from({length: 8}, (_, i) => ({duration: minute, cts: 0, key: i === 0}));
    const {tracks} = await merge(track, [fragment(track, 1, 0, samples)], 8 * 60);

    expect(tracks.vide.elst.version).toBe(1);
    expect(tracks.vide.editEnd).toBe(8 * 60);
    expect(tracks.vide.mediaEnd).toBe(8 * 60);
  });

  it('keeps a version 0 edit list when it fits', async () => {
    const track = videoTrack({timescale: 90000});
    const samples = [{duration: 3000, cts: 0, key: true}, {duration: 3000, cts: 0}];
    const {tracks} = await merge(track, [fragment(track, 1, 0, samples)], 6000 / 90000);

    expect(tracks.vide.elst.version).toBe(0);
    expect(tracks.vide.editEnd).toBeCloseTo(6000 / 90000, 6);
  });
});

describe('MP4Merger: sample validation', () => {
  const track = videoTrack({timescale: 90000});
  const samples = [{duration: 3000, cts: 0, key: true}, {duration: 3000, cts: 0}];

  it('rejects an incomplete media payload before expanding samples and releases the store', async () => {
    const valid = fragment(track, 1, 0, samples);
    // A complete mdat box whose payload is one byte shorter than the sum of sample sizes.
    const data = (await valid.arrayBuffer()).slice(0, -1);
    new DataView(data).setUint32(data.byteLength - 9, 9);
    const expand = vi.spyOn(ISOFile.prototype, 'getSampleList');
    const merger = new MP4Merger();

    await expect(merger.convert(6000 / 90000, initSegment(track), 0, null, [{
      track: 0,
      getEntry: async () => ({getDataFromBlob: async () => data}),
    }])).rejects.toThrow(/sample count exceeds/);
    expect(expand).not.toHaveBeenCalled();
    expect(stores.at(-1).removedFiles).toBe(true);
  });

  it('counts samples across fragments before materializing the next list', async () => {
    const merger = new MP4Merger();
    merger.setup(12000 / 90000, initSegment(track), 0, null);
    // Start near the limit so this test can use tiny, ordinary fragments.
    merger.sampleCount = 1_999_998;
    const expand = vi.spyOn(ISOFile.prototype, 'getSampleList');
    try {
      const first = await fragment(track, 1, 0, samples).arrayBuffer();
      const second = await fragment(track, 2, 6000, samples).arrayBuffer();
      await merger.pushFragment(merger.videoTrack, null, first);
      await expect(merger.pushFragment(merger.videoTrack, null, second)).rejects.toThrow(/save budget/);
      expect(expand).toHaveBeenCalledTimes(1);
    } finally {
      await merger.file.abort();
      merger.destroy(true);
    }
  });
});

describe('MP4Merger: cancelling', () => {
  it('stops while it writes the file to OPFS', async () => {
    // With OPFS every fragment's media goes into one file as it is read; a cancel stops that.
    let cancel;
    const opfs = {
      saveBegin: vi.fn(async () => {}),
      saveAppend: vi.fn(async () => {
        // The user cancels while the writes run.
        if (opfs.saveAppend.mock.calls.length === 2) cancel();
      }),
      saveEnd: vi.fn(async () => {}),
      getSavedFile: vi.fn(async () => new Blob(['file'])),
      saveAbort: vi.fn(async () => {}),
    };
    globalThis.mergerOpfs = opfs;
    const track = videoTrack({timescale: 90000});
    const fragments = [0, 1, 2, 3].map((i) => fragment(track, i + 1, i * 6000,
        [{duration: 3000, cts: 0, key: true}, {duration: 3000, cts: 0}]));
    const zipped = fragments.map((data) => ({track: 0, getEntry: async () => ({getData: async () => data, getDataFromBlob: async () => data.arrayBuffer()})}));
    const merger = new MP4Merger((fn) => {
      cancel = fn;
    });

    await expect(merger.convert(24000 / 90000, initSegment(track), 0, null, zipped)).rejects.toThrow('Cancelled');
    expect(opfs.saveAbort).toHaveBeenCalledTimes(1);
    expect(opfs.getSavedFile).not.toHaveBeenCalled();
  });
});

describe('MP4Merger: the blob store of a save', () => {
  it('keeps the store the saved file reads from until release()', async () => {
    // SaveManager releases the OPFS session once nothing will read the file (a closed one is
    // deleted by the next start).
    vi.useFakeTimers();
    const track = videoTrack({timescale: 90000});
    const data = fragment(track, 1, 0, [{duration: 3000, cts: 0, key: true}]);
    const merger = new MP4Merger();
    await merger.convert(3000 / 90000, initSegment(track), 0, null,
        [{track: 0, getEntry: async () => ({getData: async () => data, getDataFromBlob: async () => data.arrayBuffer()})}]);
    const store = stores.at(-1);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(store.closed).toBe(false);
    merger.release();
    expect(store.closed).toBe(true);
    // Its files stay: SaveManager does not know that the download is over.
    expect(store.removedFiles).toBe(false);
  });

  it('deletes its files with the store when released after the download is over', async () => {
    const track = videoTrack({timescale: 90000});
    const data = fragment(track, 1, 0, [{duration: 3000, cts: 0, key: true}]);
    const merger = new MP4Merger();
    await merger.convert(3000 / 90000, initSegment(track), 0, null,
        [{track: 0, getEntry: async () => ({getDataFromBlob: async () => data.arrayBuffer()})}]);
    merger.release(true);
    expect(stores.at(-1).removedFiles).toBe(true);
  });

  it('closes the store at once when the save fails', async () => {
    const merger = new MP4Merger();
    const broken = {track: 0, getEntry: async () => ({getData: async () => new Blob(['not an mp4']), getDataFromBlob: async () => new Blob(['not an mp4']).arrayBuffer()})};
    const track = videoTrack({timescale: 90000});
    await expect(merger.convert(1, initSegment(track), 0, null, [broken])).rejects.toThrow();

    expect(stores.at(-1).closed).toBe(true);
    // Nothing will read them.
    expect(stores.at(-1).removedFiles).toBe(true);
  });
});

// The next fragment is read while this one converts; a failed read still fails the save, in its
// turn.
describe('MP4Merger: reading the next fragment while one converts', () => {
  /**
   * A merger whose reads and conversions are recorded, each held until let go.
   * @param {number} count - Fragments.
   * @param {number} [failing] - The fragment whose read fails.
   * @return {Object}
   */
  function recorded(count, failing = -1) {
    const merger = new MP4Merger();
    const events = [];
    merger.setup = () => {};
    merger.videoTrack = {};
    merger.finalize = async () => 'file';
    merger.readFragment = async (fragData) => {
      events.push(`read ${fragData.n}`);
      await Promise.resolve();
      if (fragData.n === failing) throw new Error(`read ${fragData.n} failed`);
      return {data: fragData.n, blob: null};
    };
    merger.pushFragment = async (track, fragData, read) => {
      events.push(`convert ${read.data}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`converted ${read.data}`);
    };
    const zipped = Array.from({length: count}, (_, n) => ({n, track: 0}));
    return {merger, events, zipped};
  }

  it('starts the next fragment\'s read before the conversion of this one ends, in order', async () => {
    const {merger, events, zipped} = recorded(3);
    expect(await merger.convert(10, null, 0, null, zipped)).toBe('file');
    expect(events.indexOf('read 1')).toBeLessThan(events.indexOf('converted 0'));
    expect(events.indexOf('read 2')).toBeLessThan(events.indexOf('converted 1'));
    expect(events.filter((e) => e.startsWith('convert '))).toEqual(['convert 0', 'convert 1', 'convert 2']);
  });

  it('fails the save with a read that failed while the fragment before converted', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const {merger, events, zipped} = recorded(3, 1);
      await expect(merger.convert(10, null, 0, null, zipped)).rejects.toThrow('read 1 failed');
      expect(events).toContain('converted 0');
      expect(events).not.toContain('convert 1');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

// Each fragment's media goes into the save's own file as it is read: the player may free its own
// copy right after.
describe('MP4Merger: a save written as it goes, holding nothing of the player\'s store', () => {
  const track = videoTrack({timescale: 90000});
  const fragments = () => [0, 1, 2, 3].map((i) => fragment(track, i + 1, i * 6000,
      [{duration: 3000, cts: 0, key: true}, {duration: 3000, cts: 0}]));
  /**
   * A fragment as the player's store hands it over: read while the save pins it, and let go
   * of once read (getEntry). Its stored File reads nothing after that: the player freed it.
   * @param {Blob} data
   * @param {string[]} [log]
   * @return {Object}
   */
  const freedOnceRead = (data, log) => ({track: 0, getEntry: async () => {
    log?.push('read');
    const gone = () => Promise.reject(new DOMException('A requested file or directory could not be found', 'NotFoundError'));
    const file = {size: data.size, slice: () => ({size: data.size, arrayBuffer: gone}), arrayBuffer: gone};
    return {getData: async () => file, getDataFromBlob: async () => data.arrayBuffer()};
  }});
  const alive = (data) => ({track: 0, getEntry: async () => ({getData: async () => data, getDataFromBlob: async () => data.arrayBuffer()})});
  /**
   * An OPFS manager in memory.
   * @param {{failAppend?: number, log?: string[]}} [options] - failAppend: that append (from
   *   1) rejects, as when the disk or the quota is full.
   * @return {Object}
   */
  const fakeOpfs = ({failAppend = 0, log = []} = {}) => {
    const files = new Map();
    let appends = 0;
    return {
      files,
      log,
      saveBegin: async (id) => {
        files.set(id, []);
        log.push('begin');
      },
      saveAppend: async (id, data) => {
        log.push('append');
        if (++appends === failAppend) throw new Error('QuotaExceededError');
        files.get(id).push(new Uint8Array(data));
      },
      saveEnd: async () => {
        log.push('end');
      },
      getSavedFile: async (id) => new Blob(files.get(id)),
      saveAbort: async (id) => {
        files.delete(id);
        log.push('abort');
      },
    };
  };
  const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
  const convert = (zipped) => new MP4Merger().convert(24000 / 90000, initSegment(track), 0, null, zipped);

  it('writes each fragment to disk as it is read, and the file needs none of them later', async () => {
    const expected = await bytesOf(await convert(fragments().map(alive)));
    const log = [];
    globalThis.mergerOpfs = fakeOpfs({log});
    const saved = await bytesOf(await convert(fragments().map((data) => freedOnceRead(data, log))));
    expect(saved).toEqual(expected);
    // the first fragment's media is on its way before the last is read
    expect(log.indexOf('append')).toBeLessThan(log.lastIndexOf('read'));
    expect(log.filter((step) => step === 'append')).toHaveLength(4);
    expect(log.at(-1)).toBe('end');
  });

  it('hands each fragment\'s own buffer to the disk, without copying its media out of it', async () => {
    // the read is the save's own ArrayBuffer: no second copy of its mdat
    const reads = new Set();
    const ownRead = (data) => ({track: 0, getEntry: async () => ({getDataFromBlob: async () => {
      const buffer = await data.arrayBuffer();
      reads.add(buffer);
      return buffer;
    }})});
    const expected = await bytesOf(await convert(fragments().map(alive)));
    const opfs = fakeOpfs();
    const handed = [];
    const append = opfs.saveAppend;
    opfs.saveAppend = async (id, data) => {
      handed.push(data.buffer);
      // Moved as postMessage moves it: the merger's buffer is detached, so a read of it after
      // the hand-over would break the file or throw here.
      return append(id, structuredClone(data, {transfer: [data.buffer]}));
    };
    globalThis.mergerOpfs = opfs;
    const saved = await bytesOf(await convert(fragments().map(ownRead)));
    expect(saved).toEqual(expected);
    expect(handed).toHaveLength(4);
    expect(handed.every((buffer) => reads.has(buffer))).toBe(true);
  });

  it('keeps its own copy of each fragment where there is no OPFS (a private window)', async () => {
    const expected = await bytesOf(await convert(fragments().map(alive)));
    const saved = await bytesOf(await convert(fragments().map((data) => freedOnceRead(data))));
    expect(saved).toEqual(expected);
    expect(stores.at(-1).blobs.size).toBe(4);
  });

  it('fails the save when a piece it kept is gone, rather than handing over a broken file', async () => {
    const merger = new MP4Merger();
    const getBlob = merger.blobManager.getBlob.bind(merger.blobManager);
    merger.blobManager.getBlob = (id) => (id === 'blob2' ? undefined : getBlob(id));
    await expect(merger.convert(24000 / 90000, initSegment(track), 0, null, fragments().map(alive))).rejects.toThrow();
  });

  it('fails the save when the disk refuses a piece, and drops the file', async () => {
    let opfs;
    globalThis.mergerOpfs = opfs = fakeOpfs({failAppend: 2});
    await expect(convert(fragments().map(alive))).rejects.toThrow('QuotaExceededError');
    expect(opfs.log.at(-1)).toBe('abort');
    expect(opfs.files.size).toBe(0);
    expect(stores.at(-1).closed).toBe(true);
  });

  it('drops the file on disk when a fragment fails, as the HLS save does', async () => {
    let opfs;
    globalThis.mergerOpfs = opfs = fakeOpfs();
    const failed = {track: 0, getEntry: async () => {
      throw new Error('Bad status code: 404');
    }};
    await expect(convert([...fragments().map(alive), failed])).rejects.toThrow('Bad status code: 404');
    expect(opfs.log.at(-1)).toBe('abort');
    expect(opfs.files.size).toBe(0);
    expect(stores.at(-1).closed).toBe(true);
  });
});

// A partial save writes its own duration, not the stream's (Firefox reads it from the moov).
describe('MP4Merger: the length a partial save says it has', () => {
  it('is the length of the fragments saved, in mdhd, tkhd and mvhd', async () => {
    const track = videoTrack({timescale: 90000});
    const fragments = [0, 1, 2, 3, 4].map((i) => fragment(track, i + 1, i * 6000,
        [{duration: 3000, cts: 0, key: true}, {duration: 3000, cts: 0}]));
    const zipped = fragments.slice(0, 3).map((data) => ({track: 0, getEntry: async () => ({getDataFromBlob: async () => data.arrayBuffer()})}));
    // The period: all five fragments.
    const blob = await new MP4Merger().convert(5 * 6000 / 90000, initSegment(track), 0, null, zipped);
    const {boxes, tracks} = readMp4(new Uint8Array(await blob.arrayBuffer()));
    const trak = tracks.vide.trak;
    expect(readDuration(find(trak.children, 'mdia/mdhd')) / tracks.vide.timescale).toBeCloseTo(0.2, 6);
    expect(readDuration(find(trak.children, 'tkhd')) / tracks.vide.movieTimescale).toBeCloseTo(0.2, 6);
    expect(readDuration(find(boxes, 'moov/mvhd')) / tracks.vide.movieTimescale).toBeCloseTo(0.2, 6);
  });
});
