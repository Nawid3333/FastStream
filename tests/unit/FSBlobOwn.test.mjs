import {describe, expect, it, vi} from 'vitest';

// Its modules use window as they load; a memory-only store uses none of its backends.
vi.stubGlobal('window', {addEventListener() {}, removeEventListener() {}});
const {FSBlob} = await import('../../chrome/player/modules/FSBlob.mjs');

// FSBlob.ownBlob: a Blob taken back from another page (a buffer handed over) is replaced by a copy made here, so
// Firefox's main process lets go of its bytes.

describe('FSBlob.ownBlob', () => {
  it('puts a copy with the same bytes in its place, and keeps its RAM count', async () => {
    const store = new FSBlob({memoryOnly: true});
    const handed = new Blob(['segment bytes'], {type: 'video/mp2t'});
    await store.saveBlobAsync(handed, 'seg-1', {deferred: true});
    expect(await store.ownBlob('seg-1')).toBe(true);
    const own = store.blobStore.get('seg-1');
    expect(own).not.toBe(handed);
    expect(await own.text()).toBe('segment bytes');
    expect(own.type).toBe('video/mp2t');
    expect(store.ramBytes()).toBe(handed.size);
  });

  it('leaves one being written to disk, one replaced meanwhile, and one not in RAM', async () => {
    const store = new FSBlob({memoryOnly: true});
    const handed = new Blob(['a']);
    await store.saveBlobAsync(handed, 'spilling', {deferred: true});
    store.spilling.add('spilling');
    expect(await store.ownBlob('spilling')).toBe(false);
    expect(store.blobStore.get('spilling')).toBe(handed);

    await store.saveBlobAsync(handed, 'replaced', {deferred: true});
    const owning = store.ownBlob('replaced');
    const fresh = new Blob(['downloaded again']);
    store.blobStore.set('replaced', fresh);
    expect(await owning).toBe(false);
    expect(store.blobStore.get('replaced')).toBe(fresh);

    expect(await store.ownBlob('missing')).toBe(false);
  });

  it('copies one whose write to disk failed, and leaves one whose write took it', async () => {
    const store = new FSBlob({memoryOnly: true});
    const write = (id, stored) => {
      store.spilling.add(id);
      let end;
      store.blobStorePromises.set(id, new Promise((resolve) => {
        end = () => {
          if (stored) store.replaceIfStill(id, store.blobStore.get(id), new Blob(['on disk']));
          store.spilling.delete(id);
          resolve(stored);
        };
      }));
      return end;
    };
    const failed = new Blob(['c']);
    await store.saveBlobAsync(failed, 'failed', {deferred: true});
    const endFailed = write('failed', false);
    const owningFailed = store.ownBlob('failed');
    endFailed();
    expect(await owningFailed).toBe(true);
    expect(store.blobStore.get('failed')).not.toBe(failed);
    expect(await store.blobStore.get('failed').text()).toBe('c');

    await store.saveBlobAsync(new Blob(['d']), 'written', {deferred: true});
    const endWritten = write('written', true);
    const owningWritten = store.ownBlob('written');
    endWritten();
    expect(await owningWritten).toBe(false);
    expect(await store.blobStore.get('written').text()).toBe('on disk');
    expect(store.isInRam('written')).toBe(false);
  });

  it('leaves one whose write to disk started while it was copied', async () => {
    const store = new FSBlob({memoryOnly: true});
    const handed = new Blob(['b']);
    await store.saveBlobAsync(handed, 'seg', {deferred: true});
    const owning = store.ownBlob('seg');
    store.spilling.add('seg');
    expect(await owning).toBe(false);
    expect(store.blobStore.get('seg')).toBe(handed);
  });
});
