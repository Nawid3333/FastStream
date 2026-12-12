import {describe, expect, it} from 'vitest';

import {resumesIn} from '../../chrome/player/utils/ReloadedVideo.mjs';

describe('resumesIn, the video a reloaded page goes on with', () => {
  const resume = {url: 'https://s1.example/hls/v.m3u8?ip=1&sig=a', time: 300, duration: 1440};

  it('is the same file under a new signature, or one as long elsewhere', () => {
    expect(resumesIn(resume, {url: 'https://s1.example/hls/v.m3u8?ip=2&sig=b'})).toBe(true);
    expect(resumesIn(resume, {url: 'https://s1.example/hls/v.m3u8?ip=2&sig=b', duration: 1436})).toBe(true);
    expect(resumesIn({...resume, duration: NaN}, {url: 'https://s1.example/hls/v.m3u8?ip=2&sig=b', duration: 1440})).toBe(true);
    expect(resumesIn(resume, {url: 'https://s2.example/other/x.m3u8', duration: 1441.2})).toBe(true);
  });

  it('is no advert, nothing of unknown length, and nothing without a reload', () => {
    expect(resumesIn(resume, {url: 'https://ads.example/a.mp4', duration: 30})).toBe(false);
    expect(resumesIn(resume, {url: 'https://s2.example/x.m3u8', duration: null})).toBe(false);
    // One address for every video of the site.
    expect(resumesIn({url: 'https://s1.example/play?id=film', time: 300, duration: 1440}, {url: 'https://s1.example/play?id=advert', duration: 30})).toBe(false);
    expect(resumesIn(undefined, {url: resume.url, duration: 1440})).toBe(false);
  });
});
