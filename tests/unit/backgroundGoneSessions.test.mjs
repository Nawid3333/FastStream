import {afterEach, describe, expect, it, vi} from 'vitest';

import {loadBackground} from './backgroundHarness.mjs';

// A player clears its session directory as it goes, but a closing tab's OPFS worker can end before that delete runs:
// the files then stayed until a later player's start pruned them (the many-tabs spec found a closed tab's 113 files
// 15 s on). The player names the directory as it goes (SESSION_GONE), and the background deletes it.

const PAGE = 'https://site.test/watch/1';
const PLAYER = 'moz-extension://bg-test/player/index.html?opener=page-1';
const SOURCE = 'https://cdn.test/hls/x/master.m3u8';

/** @type {Awaited<ReturnType<typeof loadBackground>>} */
let bg;

afterEach(() => {
  bg?.unload();
  bg = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * @param {string} text
 * @return {Object} A file of the stand-in OPFS.
 */
function file(text) {
  const handle = {kind: 'file', text, getFile: async () => ({text: async () => handle.text, size: handle.text.length})};
  return handle;
}

/**
 * @param {Object<string, Object>} [children]
 * @return {Object} A directory of the stand-in OPFS.
 */
function directory(children = {}) {
  const items = new Map(Object.entries(children));
  const notFound = (name) => new DOMException(name, 'NotFoundError');
  return {
    kind: 'directory',
    items,
    async getDirectoryHandle(name, {create = false} = {}) {
      if (!items.has(name) && create) items.set(name, directory());
      if (items.get(name)?.kind !== 'directory') throw notFound(name);
      return items.get(name);
    },
    async getFileHandle(name) {
      if (items.get(name)?.kind !== 'file') throw notFound(name);
      return items.get(name);
    },
    async removeEntry(name) {
      if (!items.delete(name)) throw notFound(name);
    },
    async* keys() {
      yield* [...items.keys()];
    },
    async* entries() {
      yield* [...items.entries()];
    },
  };
}

/** @return {Promise<Object>} The players' `fsblob`, with the background loaded on it. */
async function withDisk() {
  const fsblob = directory();
  vi.stubGlobal('navigator', {...globalThis.navigator, storage: {getDirectory: async () => directory({fsblob})}});
  bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
  return fsblob;
}

/**
 * @param {Object} fsblob
 * @return {string} A gone player's session, with its video and heartbeat.
 */
function playerSession(fsblob) {
  const name = `fsblob-${Date.now() - 60000}-123456`;
  fsblob.items.set(name, directory({
    '_meta.json': file(JSON.stringify({updated_time: Date.now()})),
    'f0': file('video'),
    'f1': file('video'),
  }));
  return name;
}

const gone = (session, from = {tabId: 1}) => bg.message({type: 'SESSION_GONE', session}, from);

describe('the files of a player whose page went before its reset deleted them', () => {
  it('are deleted, once the page\'s own delete had its chance', async () => {
    const fsblob = await withDisk();
    const session = playerSession(fsblob);
    await gone(session);
    await bg.wait(1500);
    expect(fsblob.items.has(session)).toBe(true);
    await bg.wait(1000);
    expect(fsblob.items.has(session)).toBe(false);
  });

  it('are deleted once the ending worker lets go of the file it held', async () => {
    const fsblob = await withDisk();
    const session = playerSession(fsblob);
    // Firefox refuses to delete a directory with a file open in it (a sync access handle).
    let refused = 0;
    const remove = fsblob.removeEntry;
    fsblob.removeEntry = async (name, options) => {
      if (refused < 2) {
        refused++;
        throw new DOMException('held', 'NoModificationAllowedError');
      }
      return remove(name, options);
    };
    await gone(session);
    await bg.wait(4500);
    expect(refused).toBe(2);
    expect(fsblob.items.has(session)).toBe(true);
    await bg.wait(4000);
    expect(fsblob.items.has(session)).toBe(false);
  });

  it('are gone already when the page\'s own delete ran: nothing goes wrong', async () => {
    await withDisk();
    const warn = vi.spyOn(console, 'warn');
    await gone(`fsblob-${Date.now()}-1`);
    await bg.wait(20000);
    expect(warn).not.toHaveBeenCalled();
  });

  it('stay while kept for the next player of the video', async () => {
    const fsblob = await withDisk();
    // Kept on the disk past the event page's life: its record is next to its files.
    const onDisk = `fsblob-${Date.now() - 60000}-1`;
    fsblob.items.set(onDisk, directory({'_kept.json': file(JSON.stringify({until: Date.now() + 5 * 60000})), 'k0': file('v')}));
    // Handed over to the stash a moment ago.
    const stashed = playerSession(fsblob);
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const player = {tabId: 1, frameId: 5, url: PLAYER};
    await bg.message({type: 'PLAYER_LOADED', url: PLAYER, parentFrameId: 0}, player);
    await bg.message({type: 'BUFFER_TAKE', identifier: SOURCE}, player);
    await bg.navigated(1, PAGE);
    await bg.message({
      type: 'BUFFER_STASH',
      page: PAGE,
      identifier: SOURCE,
      url: SOURCE,
      session: stashed,
      entries: [{url: SOURCE.replace('master.m3u8', 'seg-1.ts'), responseType: 'arraybuffer', dataSize: 5, file: 'f0'}],
    },
    player);
    await gone(onDisk, player);
    await gone(stashed, player);
    await bg.wait(16000);
    expect(fsblob.items.has(onDisk)).toBe(true);
    expect(fsblob.items.has(stashed)).toBe(true);
  });

  it('are named by FastStream\'s player only, and only a player\'s own session', async () => {
    const fsblob = await withDisk();
    const session = playerSession(fsblob);
    const kept = `fsblob-${Date.now()}-kept1a2b3c4d`;
    fsblob.items.set(kept, directory({'k0': file('v')}));
    await gone(session, {tabId: 1, url: PAGE});
    await gone(session, {tabId: 1, url: 'moz-extension://bg-test/player/options/index.html'});
    for (const name of [kept, 'fsblob', '..', '', null, ['fsblob-1-2']]) await gone(name);
    await bg.wait(20000);
    expect([...fsblob.items.keys()].sort()).toEqual([kept, session].sort());
  });
});
