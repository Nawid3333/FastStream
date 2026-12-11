import {describe, expect, it} from 'vitest';

import {linkChange, looseLink} from '../../chrome/player/network/LinkSignature.mjs';

describe('linkChange and looseLink', () => {
  /**
   * @param {string} oldStream
   * @param {string} newStream
   * @param {string} oldPart
   * @param {string} newPart
   * @return {boolean} Whether the part under the old link is the one under the new link.
   */
  const same = (oldStream, newStream, oldPart, newPart) => {
    const change = /** @type {*} */ (linkChange(oldStream, newStream));
    return looseLink(oldPart, change, true) === looseLink(newPart, change, false);
  };

  it('a token in the path, in the stream\'s parts too', () => {
    expect(same('https://cdn.test/hls/AAA/master.m3u8', 'https://cdn.test/hls/BBB/master.m3u8',
        'https://cdn.test/hls/AAA/v1/seg-3.ts', 'https://cdn.test/hls/BBB/v1/seg-3.ts')).toBe(true);
    expect(same('https://cdn.test/hls/AAA/master.m3u8', 'https://cdn.test/hls/BBB/master.m3u8',
        'https://cdn.test/hls/AAA/v1/seg-3.ts', 'https://cdn.test/hls/BBB/v1/seg-4.ts')).toBe(false);
  });

  it('matches a new host only when the segment query stays the same', () => {
    const oldStream = 'https://n1.cdn.test/v/master.m3u8?t=1';
    const newStream = 'https://n7.cdn.test/v/master.m3u8?t=1';
    expect(same(oldStream, newStream, 'https://n1.cdn.test/v/seg.ts?id=1', 'https://n7.cdn.test/v/seg.ts?id=1')).toBe(true);
    expect(same(oldStream, newStream, 'https://n1.cdn.test/v/seg.ts?id=1', 'https://n7.cdn.test/v/seg.ts?id=2')).toBe(false);
    expect(same(oldStream, newStream, 'https://n1.cdn.test/v/seg.ts?id=1', 'https://img.test/v/seg.ts?id=1')).toBe(false);
  });

  it('keeps the raw query even when the stream itself stands for a range request', () => {
    const before = 'https://a.test/x1/m~1.mp4?id=1&id=2';
    const reordered = 'https://b.test/y2/zz/m~2.mp4?id=2&id=1';
    expect(same(before, reordered, before, reordered)).toBe(false);
    const unchanged = 'https://b.test/y2/zz/m~2.mp4?id=1&id=2';
    expect(same(before, unchanged, before, unchanged)).toBe(true);
    expect(linkChange('blob:https://a.test/1', unchanged)).toBeNull();
  });
});
