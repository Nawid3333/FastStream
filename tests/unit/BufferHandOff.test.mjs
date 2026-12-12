import {afterEach, describe, expect, it, vi} from 'vitest';
import {DownloadStatus} from '../../chrome/player/enums/DownloadStatus.mjs';
import {MessageTypes} from '../../chrome/player/enums/MessageTypes.mjs';

// The hand-off reaches its download manager only through the host it is given: its downloads, their store, a
// download's identifier, and how one is kept. Here the host is a stand-in; DownloadManagerHandOff.test.mjs runs it
// with the real manager, FastStreamClient.test.mjs with the real client.

vi.mock('../../chrome/player/utils/EnvUtils.mjs', () => ({EnvUtils: {isExtension: () => true}}));
const {BufferHandOff, handOffBuffer, takeBackBuffer} = await import('../../chrome/player/network/BufferHandOff.mjs');

const OLD = 'https://cdn.test/hls/x/master.m3u8?t=AAA&s=1';
const NEW = 'https://cdn.test/hls/x/master.m3u8?t=BBB&s=2';
const seg = (n, sig = 't=AAA&s=1') => `https://cdn.test/hls/x/seg-${n}.ts?${sig}`;

/**
 * @param {Object} store - The FSBlob stand-in.
 * @return {{host: import('../../chrome/player/network/BufferHandOff.mjs').HandOffHost, downloads: Map<string, *>}}
 */
function hostOf(store) {
  const downloads = new Map();
  const host = {
    downloads: () => downloads,
    store: () => store,
    identify: (details) => `${details.url}::${details.rangeStart}-${details.rangeEnd}::${details.responseType}`,
    add: vi.fn((entry) => downloads.set(host.identify(entry), entry)),
    keepUnder: vi.fn((entry, identifier) => downloads.set(identifier, entry)),
  };
  return {host, downloads};
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BufferHandOff', () => {
  it('takes RAM files back through its host, and a request under the new signature finds them under its own key',
      async () => {
        const store = {ownBlob: vi.fn(async () => true), deleteBlob: vi.fn()};
        const {host, downloads} = hostOf(store);
        const buffer = new BufferHandOff(host);
        const proof = new Uint8Array(BufferHandOff.ProofBytes).buffer;
        const {taken, bytes, checked} = buffer.adopt({
          url: OLD,
          session: null,
          entries: [
            {url: seg(0), responseType: 'arraybuffer', dataSize: proof.byteLength, blob: new Blob([proof])},
            {url: seg(1), responseType: 'arraybuffer', dataSize: 3, blob: new Blob(['one'])},
          ],
        }, NEW);
        expect([taken, bytes]).toEqual([2, proof.byteLength + 3]);
        expect(host.add).toHaveBeenCalledTimes(2);
        // One part downloaded anew under the new link is the same: the rest is this video's.
        const fresh = /** @type {*} */ ({
          dataSize: proof.byteLength,
          getDataFromBlob: async () => proof,
          setTransferFunction: (transfer) => transfer(fresh),
        });
        expect(buffer.find({url: seg(0, 't=BBB&s=2'), responseType: 'arraybuffer'}, 'fresh')).toBeUndefined();
        buffer.watch('fresh', fresh);
        expect(await checked).toBe(true);

        const details = {url: seg(1, 't=BBB&s=2'), responseType: 'arraybuffer'};
        const key = host.identify(details);
        const found = buffer.find(details, key);
        const oldKey = host.identify({url: seg(1), responseType: 'arraybuffer'});
        expect(found).toMatchObject({url: details.url, blobId: oldKey, status: DownloadStatus.DOWNLOAD_COMPLETE});
        expect(host.keepUnder).toHaveBeenCalledWith(found, key);
        expect([...downloads.keys()]).toEqual([key]);
        expect(buffer.find({url: seg(2, 't=BBB&s=2'), responseType: 'arraybuffer'}, 'other')).toBeUndefined();
        // Copied into this page, as Firefox's main process holds a Blob handed over.
        await vi.waitFor(() => expect(store.ownBlob).toHaveBeenCalledWith(oldKey));
      });

  it('hands over its host\'s finished files: RAM ones in the order asked for up to the cap, then the disk\'s', () => {
    const ram = new Map([['a', new Blob(['aa'])], ['b', new Blob(['bb'])]]);
    const store = {
      blobStore: new Map([...ram, ['c', new Blob(['on disk'])]]),
      isInRam: (id) => ram.has(id),
      opfsManager: {sessionName: 'fsblob-1-1', fileName: (id) => (id === 'c' ? 'f0' : null)},
    };
    const {host, downloads} = hostOf(store);
    const done = (url, responseType = 'arraybuffer') => ({
      url,
      responseType,
      status: DownloadStatus.DOWNLOAD_COMPLETE,
      dataSize: 2,
      data: () => {},
    });
    downloads.set('a', done('https://cdn.test/a.ts'));
    downloads.set('b', done('https://cdn.test/b.ts'));
    downloads.set('c', done('https://cdn.test/c.ts'));
    downloads.set('d', done('https://cdn.test/index.m3u8', 'text'));
    const buffer = new BufferHandOff(host);
    const order = [host.identify(downloads.get('b')), host.identify(downloads.get('a'))];

    const {session, entries} = buffer.handOff({ramOrder: order, ramLimit: 2});
    expect(session).toBe('fsblob-1-1');
    expect(entries.map((e) => e.url)).toEqual(['https://cdn.test/b.ts', 'https://cdn.test/c.ts']);
    expect(entries[0].blob).toBe(ram.get('b'));
    expect(entries[1].file).toBe('f0');
  });

  it('lets go of a buffer still waiting for its check when its downloads go (clear)', async () => {
    const {host} = hostOf({ownBlob: vi.fn()});
    const buffer = new BufferHandOff(host);
    const {checked, check} = buffer.adopt({
      url: 'https://a.test/x/master.m3u8',
      session: null,
      entries: [{url: 'https://a.test/x/seg-1.ts', responseType: 'arraybuffer', dataSize: BufferHandOff.ProofBytes, blob: new Blob(['one'])}],
    },
    'https://b.test/x/master.m3u8');
    const details = {url: 'https://b.test/x/seg-1.ts', responseType: 'arraybuffer'};
    // Not used before its check: downloaded anew, and compared then.
    expect(buffer.find(details, host.identify(details))).toBeUndefined();
    expect(check.candidates.size).toBe(1);

    buffer.clear();
    expect(await checked).toBe(false);
    expect(check.state).toBe('other');
    expect(buffer.find(details, host.identify(details))).toBeUndefined();
  });
});

describe('handOffBuffer and takeBackBuffer', () => {
  /** @return {*} A client with a stand-in download manager. */
  function clientOf() {
    const bufferHandOff = {
      handOff: vi.fn(() => ({session: 'fsblob-1-1', entries: [{url: seg(1), file: 'f0'}]})),
      looseIdentifier: vi.fn((context) => context.url),
      adopt: vi.fn(() => ({taken: 1, bytes: 5, onDisk: Promise.resolve(2), checked: Promise.resolve(true), check: 'its check'})),
      confirmLent: vi.fn((check, taken) => taken),
    };
    return {
      source: {identifier: OLD, url: OLD},
      bufferPage: {page: 'https://site.test/watch', near: 'https://site.test/', identifier: OLD},
      options: {bufferKeep: 20},
      fragmentsStore: {},
      state: {currentTime: 0},
      getCurrentVideoLevelID: () => null,
      getCurrentAudioLevelID: () => null,
      downloadManager: {bufferHandOff, keepStorageOnce: vi.fn()},
      interfaceController: {showBufferKept: vi.fn()},
      downloadAgain: vi.fn(),
    };
  }

  it('hands the buffer to the stash and keeps its files from the reset; none when kept for no time', () => {
    const sendMessage = vi.fn(async () => {});
    vi.stubGlobal('chrome', {runtime: {sendMessage}});
    const client = clientOf();
    handOffBuffer(client);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      type: MessageTypes.BUFFER_STASH,
      page: 'https://site.test/watch',
      near: 'https://site.test/',
      identifier: OLD,
      url: OLD,
      session: 'fsblob-1-1',
      entries: [{url: seg(1), file: 'f0'}],
    });
    expect(client.downloadManager.keepStorageOnce).toHaveBeenCalledTimes(1);

    const off = clientOf();
    off.options.bufferKeep = 0;
    handOffBuffer(off);
    expect(off.downloadManager.bufferHandOff.handOff).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('takes back a lent buffer, tells the stash the check\'s word, and says what it reused', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const handOff = {url: OLD, session: null, entries: [{url: seg(1)}, {url: seg(2)}]};
    const sendMessage = vi.fn(async (message) => (message.type === MessageTypes.BUFFER_LENT ? true :
      {page: 'https://site.test/watch', near: 'https://site.test/', lent: 7, handOff}));
    vi.stubGlobal('chrome', {runtime: {sendMessage}});
    const client = clientOf();
    await takeBackBuffer(client, client.source);

    expect(client.bufferPage).toEqual({page: 'https://site.test/watch', near: 'https://site.test/', identifier: OLD});
    expect(client.downloadManager.bufferHandOff.adopt).toHaveBeenCalledWith(handOff, OLD, {lent: true});
    await vi.waitFor(() => expect(client.bufferTakenBack).toEqual({taken: 3, of: 2, checked: true}));
    expect(sendMessage).toHaveBeenCalledWith({type: MessageTypes.BUFFER_LENT, lent: 7, same: true});
    expect(client.downloadManager.bufferHandOff.confirmLent).toHaveBeenCalledWith('its check', true);
    expect(client.interfaceController.showBufferKept).toHaveBeenCalledWith(5, expect.any(Function));
  });
});
