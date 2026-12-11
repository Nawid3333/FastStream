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

  it('another host, with the same query', () => {
    expect(same('https://n1.cdn.test/v/master.m3u8?t=1', 'https://n7.cdn.test/v/master.m3u8?t=1',
        'https://n1.cdn.test/v/seg-3.ts?t=1', 'https://n7.cdn.test/v/seg-3.ts?t=1')).toBe(true);
    // A part on a third host is none of the stream's.
    expect(same('https://n1.cdn.test/v/master.m3u8', 'https://n7.cdn.test/v/master.m3u8',
        'https://n1.cdn.test/v/seg-3.ts', 'https://img.test/v/seg-3.ts')).toBe(false);
  });

  it('a file whose whole link changed stands for itself; the same place is a host and path match', () => {
    const change = /** @type {*} */ (linkChange('https://a.test/x1/m~1.mp4?e=1', 'https://b.test/y2/zz/m~2.mp4?e=1'));
    expect(looseLink('https://a.test/x1/m~1.mp4?e=1', change, true)).toBe(looseLink('https://b.test/y2/zz/m~2.mp4?e=1', change, false));
    expect(change.samePlace).toBe(false);
    expect(linkChange('https://a.test/v.mp4?t=1', 'https://a.test/v.mp4?t=1')?.samePlace).toBe(true);
    expect(linkChange('blob:https://a.test/1', 'https://a.test/v.mp4')).toBeNull();
  });

  it.each(['?id=2&n=1', '?n=1&id=1', '?id=%31&n=1', ''])('rejects a different source query: %s', (query) => {
    expect(linkChange('https://cdn.test/v.mp4?id=1&n=1', 'https://cdn.test/v.mp4' + query)).toBeNull();
  });

  it('keeps different segment queries separate even across a host change', () => {
    expect(same('https://a.test/v/index.m3u8?id=1', 'https://b.test/v/index.m3u8?id=1',
        'https://a.test/v/seg.ts?id=1', 'https://b.test/v/seg.ts?id=2')).toBe(false);
    expect(same('https://a.test/v/index.m3u8', 'https://b.test/v/index.m3u8',
        'https://a.test/v/seg.ts?', 'https://b.test/v/seg.ts')).toBe(false);
  });
});
