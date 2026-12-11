import {M3U8Parser, PlaylistLevelType} from 'hls.js';
import {describe, expect, it} from 'vitest';

function parseSkip(...counts) {
  return M3U8Parser.parseLevelPlaylist([
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:20',
    ...counts.map((count) => `#EXT-X-SKIP:SKIPPED-SEGMENTS=${count}`),
    '#EXTINF:2.0,',
    'segment.ts',
    '',
  ].join('\n'), 'https://media.example/index.m3u8', 0, PlaylistLevelType.MAIN, 0, null);
}

describe('hls.js playlist delta updates', () => {
  it('preserves placeholders and sequence numbers for a supported delta', () => {
    const details = parseSkip('2');
    expect(details.playlistParsingError).toBeNull();
    expect(details.fragments.slice(0, 2)).toEqual([null, null]);
    expect(details.fragments[2].sn).toBe(22);
  });

  it.each(['10001', '1.5'])('reports an invalid skip count without adding placeholders (%s)', (count) => {
    const details = parseSkip(count);
    expect(details.playlistParsingError?.message).toContain('Invalid EXT-X-SKIP');
    expect(details.fragments).toEqual([]);
  });

  it('stops allocating placeholders at a repeated skip directive', () => {
    const details = parseSkip('1', '2');
    expect(details.playlistParsingError?.message).toContain('SKIP');
    expect(details.fragments).toEqual([null]);
  });
});
