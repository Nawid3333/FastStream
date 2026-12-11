import {describe, expect, it} from 'vitest';

import {readBoxes} from './helpers/mp4boxes.mjs';

// A file with a padding box (free/skip) before its media and its moov at the end: mp4box sends
// MP4Player past the padding box (nextParsePosition), so its bytes are never loaded. mp4box used to
// parse that box again from its start on the next range, wait for bytes that never came, and MP4Player
// read the media from the start, a range at a time, never reaching the moov of a large file.

const {createFile} = await import('../../chrome/player/modules/mp4box/mp4box.all.mjs');
const {default: MP4Player} = await import('../../chrome/player/players/mp4/MP4Player.mjs');

// MP4Player's range size (FRAGMENT_SIZE).
const RANGE = 1000000;
const currentFragment = /** @type {() => {sn: number}} */ (
  Object.getOwnPropertyDescriptor(MP4Player.prototype, 'currentFragment')?.get);

/**
 * @param {string} type
 * @param {number} size
 * @return {Uint8Array} A box of that type and size, zeros inside.
 */
function emptyBox(type, size) {
  const box = new Uint8Array(size);
  new DataView(box.buffer).setUint32(0, size);
  box.set([...type].map((c) => c.charCodeAt(0)), 4);
  return box;
}

/**
 * A small MP4 laid out as ftyp, a padding box, mdat, moov (no +faststart).
 * @param {string} paddingType
 * @param {number} paddingSize
 * @return {Uint8Array}
 */
function fileWithPaddingBeforeMedia(paddingType, paddingSize) {
  const out = createFile();
  const video = out.addTrack({type: 'avc1', timescale: 1000, width: 64, height: 64});
  for (let i = 0; i < 5; i++) {
    out.addSample(video, new Uint8Array(40000), {duration: 1000, dts: i * 1000, cts: i * 1000, is_sync: true});
  }
  const stream = out.getBuffer();
  const written = new Uint8Array(stream.buffer, 0, stream.byteLength);
  const boxes = readBoxes(written);
  const part = (/** @type {string} */ type) => {
    const box = /** @type {{start: number, size: number}} */ (boxes.find((b) => b.type === type));
    return written.subarray(box.start, box.start + box.size);
  };
  const parts = [part('ftyp'), emptyBox(paddingType, paddingSize), part('mdat'), part('moov')];
  const file = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    file.set(p, at);
    at += p.byteLength;
  }
  return file;
}

/**
 * Reads the file as MP4Player does before its moov is in: the range at mp4box's next parse position.
 * @param {Uint8Array} file
 * @return {{indexed: boolean, read: number[]}} Whether the moov was parsed, and the ranges read.
 */
function readUntilIndexed(file) {
  const mp4box = createFile(false);
  let indexed = false;
  mp4box.onReady = () => {
    indexed = true;
  };
  const player = {
    metaData: null,
    mp4box,
    videoTracks: [],
    audioTracks: [],
    startOffset: MP4Player.prototype.startOffset,
    getCurrentVideoLevelID: () => 'v',
    client: {getFragment: (/** @type {string} */ level, /** @type {number} */ sn) => ({sn})},
  };
  const read = [];
  while (!indexed && read.length < 20) {
    const {sn} = currentFragment.call(player);
    // The same range again: mp4box asks for what it has, and nothing moves on.
    if (read.includes(sn)) break;
    read.push(sn);
    const range = /** @type {ArrayBuffer & {fileStart: number}} */ (
      file.buffer.slice(sn * RANGE, Math.min((sn + 1) * RANGE, file.byteLength)));
    range.fileStart = sn * RANGE;
    mp4box.appendBuffer(range);
  }
  return {indexed, read};
}

describe('MP4 with a padding box before its media and its moov at the end', () => {
  for (const type of ['free', 'skip']) {
    it(`reaches the moov past a ${type} box without loading it`, () => {
      const {indexed, read} = readUntilIndexed(fileWithPaddingBeforeMedia(type, 6577840));
      expect(indexed).toBe(true);
      // The first range, then the one the media starts in: nothing of the padding in between.
      expect(read).toEqual([0, 6]);
    });
  }

  it('still reads a padding box that fits in the first range', () => {
    const {indexed, read} = readUntilIndexed(fileWithPaddingBeforeMedia('free', 4096));
    expect(indexed).toBe(true);
    expect(read).toEqual([0]);
  });
});
