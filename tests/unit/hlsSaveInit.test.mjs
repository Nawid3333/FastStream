import {describe, expect, it, vi} from 'vitest';

import {M3U8Parser} from '../../chrome/player/modules/hls.mjs';
import HLSPlayer from '../../chrome/player/players/hls/HLSPlayer.mjs';
import {storeLevel} from '../../chrome/player/players/hls/HLSFragmentStore.mjs';
import {readSaveInit} from '../../chrome/player/players/hls/HLSSaveInit.mjs';
import {initSegment, videoTrack} from './helpers/fmp4.mjs';

// A saved file has one init segment: segments made for another one do not play behind it.

const MAIN = new Uint8Array(initSegment(videoTrack({timescale: 1000})));
const OTHER_CLOCK = new Uint8Array(initSegment(videoTrack({timescale: 90000})));
const OTHER_SIZE = new Uint8Array(initSegment({...videoTrack({timescale: 1000}), width: 128, height: 128}));
// Written at another time (mvhd's creation time), of the same tracks.
const REWRITTEN = MAIN.slice();
REWRITTEN[MAIN.findIndex((_, i) => String.fromCharCode(...MAIN.subarray(i, i + 4)) === 'mvhd') + 11] ^= 1;

/**
 * A level of four segments, stored as the player does.
 * @param {string} secondMap - The init segment's address from the third segment on; '' for none of its own.
 * @param {Object<string, Uint8Array>} files - Each init segment, by its name.
 * @return {{stored: Array, player: Object, read: string[]}} read: the init segments asked for.
 */
function level(secondMap, files) {
  const store = {};
  const client = {
    options: {},
    getFragments: (id) => store[id],
    getFragment: (id, sn) => store[id]?.[sn],
    makeFragment: (id, sn, fragment) => {
      (store[id] ??= [])[sn] = fragment;
    },
    downloadManager: {removeFile: vi.fn(), getEntry: vi.fn()},
  };
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MAP:URI="main.mp4"',
    '#EXTINF:2,',
    '0.m4s',
    '#EXTINF:2,',
    '1.m4s',
    '#EXT-X-DISCONTINUITY',
    secondMap && `#EXT-X-MAP:URI="${secondMap}"`,
    '#EXTINF:2,',
    '2.m4s',
    '#EXTINF:2,',
    '3.m4s',
    '#EXT-X-ENDLIST',
  ];
  storeLevel(client, M3U8Parser.parseLevelPlaylist(lines.filter(Boolean).join('\n'), 'https://cdn.test/v/index.m3u8', 0, 'main', 0, null), () => 'v');
  const read = [];
  const nameOf = (init) => init.getContext().url.split('/').pop();
  const readInitSegment = async (init) => {
    read.push(nameOf(init));
    return files[nameOf(init)];
  };
  return {stored: store.v, player: {client, readInitSegment}, read};
}

describe('readSaveInit', () => {
  it('is the level\'s only init segment, read once', async () => {
    const {stored, player, read} = level('', {'main.mp4': MAIN});
    expect(await readSaveInit(player, stored, [...stored])).toBe(MAIN);
    expect(read).toEqual(['main.mp4']);
  });

  it.each([['the same bytes', MAIN], ['the same tracks written anew', REWRITTEN]])('takes another one of %s', async (_, second) => {
    const {stored, player, read} = level('second.mp4', {'main.mp4': MAIN, 'second.mp4': second});
    expect(await readSaveInit(player, stored, [...stored])).toBe(MAIN);
    expect(read).toEqual(['main.mp4', 'second.mp4']);
    // The store has no place for it.
    expect(player.client.downloadManager.removeFile.mock.calls.map(([{url}]) => url)).toEqual(['https://cdn.test/v/second.mp4']);
  });

  it.each([['fits', MAIN], ['does not fit', OTHER_SIZE]])('keeps one that playback or an archive brought: an archive saved needs it (it %s)', async (_, second) => {
    const {stored, player} = level('second.mp4', {'main.mp4': MAIN, 'second.mp4': second});
    player.client.downloadManager.getEntry.mockImplementation(({url}) => (url.endsWith('/second.mp4') ? {} : undefined));
    await readSaveInit(player, stored, [...stored]).catch(() => {});
    expect(player.client.downloadManager.removeFile).not.toHaveBeenCalled();
  });

  it('takes one that lists the same tracks in another order, but not one whose tracks changed places', async () => {
    const [one, two] = [videoTrack({timescale: 1000}), {...videoTrack({timescale: 90000, id: 2}), width: 128}];
    const first = new Uint8Array(initSegment(one, two));
    const turned = level('second.mp4', {'main.mp4': first, 'second.mp4': new Uint8Array(initSegment(two, one))});
    expect(await readSaveInit(turned.player, turned.stored, [...turned.stored])).toBe(first);
    const swapped = level('second.mp4', {'main.mp4': first, 'second.mp4': new Uint8Array(initSegment({...one, id: 2}, {...two, id: 1}))});
    await expect(readSaveInit(swapped.player, swapped.stored, [...swapped.stored])).rejects.toThrow(/init segment/);
  });

  it.each([['clock', OTHER_CLOCK], ['picture size', OTHER_SIZE]])('fails the save when another one has another %s', async (_, second) => {
    const {stored, player} = level('second.mp4', {'main.mp4': MAIN, 'second.mp4': second});
    await expect(readSaveInit(player, stored, [...stored])).rejects.toThrow(/init segment/);
  });

  it('is the one of the segments saved, when only a later part of the stream is', async () => {
    const {stored, player, read} = level('second.mp4', {'main.mp4': MAIN, 'second.mp4': OTHER_SIZE});
    expect(await readSaveInit(player, stored, stored.slice(2))).toBe(OTHER_SIZE);
    expect(read).toEqual(['second.mp4']);
  });

  it('ends HLSPlayer\'s save before it reads a segment', async () => {
    const {stored, player} = level('second.mp4', {'main.mp4': MAIN, 'second.mp4': OTHER_SIZE});
    const requestFragment = vi.fn(async () => {
      throw new Error('a segment was read');
    });
    const {getEntry} = Object.assign(player.client.downloadManager, {downloaderLimit: () => 3});
    const saving = HLSPlayer.prototype.saveVideo.call({
      ...player,
      client: {...player.client, getFragments: (id) => (id ? stored : undefined)},
      fragmentRequester: {requestFragment},
      getCurrentVideoLevelID: () => 'v',
      getCurrentAudioLevelID: () => null,
      getIndexes: () => ({trackID: 0, levelID: 0}),
      hls: {levels: [{details: {totalduration: 8}}], audioTracks: [], audioTrack: -1},
    }, {partialSave: false, registerCancel: () => {}, onProgress: () => {}});
    await expect(saving).rejects.toThrow(/init segment/);
    expect(requestFragment).not.toHaveBeenCalled();
    expect(getEntry.mock.calls.map(([{url}]) => url).filter((url) => url.endsWith('.m4s'))).toEqual([]);
  });

  it('is null for a transport stream', async () => {
    const {stored, player} = level('', {});
    for (const {hlsFrag} of stored) hlsFrag.initSegment = null;
    delete stored[-1];
    expect(await readSaveInit(player, stored, [...stored])).toBeNull();
  });
});
