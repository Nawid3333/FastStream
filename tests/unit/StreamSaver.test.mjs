import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// A streamed save writes into its own OPFS session, which stays until the download has read it.

const state = vi.hoisted(() => ({opfs: true, stores: []}));

vi.mock('../../chrome/player/modules/FSBlob.mjs', () => ({
  FSBlob: class {
    constructor() {
      this.close = vi.fn();
      this.blobs = new Map();
      this.opfsManager = state.opfs ? {
        saveBegin: async () => {},
        saveAppend: async () => {},
        saveEnd: async () => {},
        getSavedFile: async () => new Blob(['video']),
        saveAbort: async () => {},
      } : null;
      state.stores.push(this);
    }
    async ready() {
      return state.opfs;
    }
    createBlob(data) {
      const id = 'blob' + this.blobs.size;
      this.blobs.set(id, new Blob([data]));
      return id;
    }
    getBlob(id) {
      return this.blobs.get(id);
    }
    // nothing to wait for in a store that keeps everything in memory
    async whenStored() {}
    async clear() {
      this.blobs.clear();
    }
  },
}));

const {streamSaver} = await import('../../chrome/player/modules/StreamSaver.mjs');
const {Utils} = await import('../../chrome/player/utils/Utils.mjs');

let listeners;
let items;

beforeEach(() => {
  vi.useFakeTimers();
  state.stores.length = 0;
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(Utils, 'downloadURL').mockResolvedValue(7);
  listeners = new Set();
  items = new Map([[7, {id: 7, state: 'in_progress'}]]);
  globalThis.chrome = {
    downloads: {
      onChanged: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
      search: async ({id}) => items.has(id) ? [items.get(id)] : [],
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete globalThis.chrome;
});

/** Saves one chunk through a stream, and gives back the save's blob store. */
async function save() {
  const writer = streamSaver.createWriteStream('video.mp4').getWriter();
  await writer.write(new Uint8Array([1, 2, 3]));
  await writer.close();
  expect(Utils.downloadURL).toHaveBeenCalledTimes(1);
  return state.stores[0];
}

const finishDownload = () => [...listeners].forEach((fn) => fn({id: 7, state: {current: 'complete'}}));

describe.each([['OPFS', true], ['memory', false]])('a streamed save to the %s sink', (sink, opfs) => {
  beforeEach(() => {
    state.opfs = opfs;
  });

  it('keeps its blob store while the download runs, and closes it once it is over', async () => {
    const store = await save();
    // Ten minutes: a big video to a slow disk.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(store.close).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    finishDownload();
    await vi.advanceTimersByTimeAsync(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(store.close).toHaveBeenCalledTimes(1);
  });

  it('never closes it sooner than two minutes, even after a quick download', async () => {
    const store = await save();
    await vi.advanceTimersByTimeAsync(1000);
    finishDownload();
    await vi.advanceTimersByTimeAsync(118 * 1000);
    expect(store.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.close).toHaveBeenCalledTimes(1);
  });
});

// A chunk the Cache API no longer had was put into the file as the
// word "undefined", behind a "Save complete" - the guard SaveFile has had since that broke
// there (docs/notes/storage.md).
it('fails a save to the memory sink whose chunk the store lost, and downloads nothing', async () => {
  state.opfs = false;
  const writer = streamSaver.createWriteStream('video.mp4').getWriter();
  await writer.write(new Uint8Array([1, 2, 3]));
  await writer.write(new Uint8Array([4, 5]));
  state.stores[0].blobs.delete('blob1');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(writer.close()).rejects.toThrow('A piece of the saved file is gone');
  expect(Utils.downloadURL).not.toHaveBeenCalled();
  expect(state.stores[0].close).toHaveBeenCalledTimes(1);
});

it.each([
  ['refuses', 'a save that fills the memory and discards its chunks', Infinity],
  ['takes', 'one whose chunks went to disk', 0],
])('%s %s', async (verb, what, ram) => {
  state.opfs = false;
  const writer = streamSaver.createWriteStream('video.webm').getWriter();
  const chunk = {byteLength: 1024 * 1024 * 1024};
  await writer.write(chunk);
  const store = state.stores[0];
  store.ramBytes = vi.fn(() => Math.min(ram, store.blobs.size * chunk.byteLength));
  for (let i = 1; i < 4; i++) await writer.write(chunk);
  // Not asked before the save could be over: that adds up every chunk.
  expect(store.ramBytes).not.toHaveBeenCalled();
  if (verb === 'takes') {
    await writer.write(chunk);
    await writer.write(chunk);
    expect(store.blobs.size).toBe(6);
    return;
  }
  await expect(writer.write(chunk)).rejects.toThrow('does not fit in memory');
  expect(store.blobs.size).toBe(0);
  expect(store.close).toHaveBeenCalledTimes(1);
  expect(Utils.downloadURL).not.toHaveBeenCalled();
});

it('waits for the chunks on their way to the disk before it refuses a save', async () => {
  state.opfs = false;
  const writer = streamSaver.createWriteStream('video.webm').getWriter();
  const chunk = {byteLength: 1024 * 1024 * 1024};
  await writer.write(chunk);
  const store = state.stores[0];
  const moves = [];
  store.whenStored = () => new Promise((resolve) => moves.push(resolve));
  store.ramBytes = () => moves.length * chunk.byteLength;
  for (let i = 1; i < 5; i++) await writer.write(chunk);
  // Four wait for the disk: one more is over, until they are there.
  const sixth = writer.write(chunk);
  await vi.advanceTimersByTimeAsync(0);
  moves.splice(0).forEach((resolve) => resolve());
  await sixth;
  expect(store.blobs.size).toBe(6);
});
