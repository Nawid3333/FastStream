import {describe, expect, it} from 'vitest';
import {isSamePage} from '../../chrome/background/EpisodePage.mjs';

describe('isSamePage', () => {
  const page = 'https://site.example/watch/5';
  it.each([
    [page, page],
    [page, `${page}/`],
    [page, `${page}#player`],
    [page, `${page}?t=120&lang=de&server=2`],
    [page, 'http://site.example/watch/5'],
    ['https://site.example/%C3%A9pisode-5', 'https://site.example/épisode-5'],
    ['https://site.example/watch?v=a&t=1', 'https://site.example/watch?t=9&v=a'],
  ])('is the same: %s and %s', (a, b) => {
    expect(isSamePage(a, b)).toBe(true);
  });

  it.each([
    [page, 'https://site.example/watch/6'],
    [page, 'https://other.example/watch/5'],
    ['https://site.example/watch?v=a', 'https://site.example/watch?v=b'],
    ['https://site.example/show?ep=5', 'https://site.example/show?ep=6'],
    ['https://site.example/watch?episode_id=5', 'https://site.example/watch?episode_id=6'],
    ['https://site.example:8443/watch/5', page],
    ['https://site.example/#/episode-5', 'https://site.example/#/episode-6'],
    ['https://site.example/watch/aB', 'https://site.example/watch/ab'],
    [page, undefined],
    [undefined, undefined],
    ['', ''],
  ])('is not: %s and %s', (a, b) => {
    expect(isSamePage(a, b)).toBe(false);
  });
});
