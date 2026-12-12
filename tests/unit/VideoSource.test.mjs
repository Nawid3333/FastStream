import {describe, expect, it} from 'vitest';
import {PlayerModes} from '../../chrome/player/enums/PlayerModes.mjs';
import {VideoSource} from '../../chrome/player/VideoSource.mjs';

// The remembered time of a video goes by VideoSource.identifier.

const CDN = 'https://cdn.example/films';

/**
 * @param {string} url - The file that plays.
 * @param {Array<?string>} [files] - The page's list of qualities.
 * @return {VideoSource}
 */
function source(url, files) {
  const made = new VideoSource(url, {}, PlayerModes.DIRECT);
  if (files) made.setQualities(files.map((file, i) => ({url: file, label: `${i}`, height: 360 * (i + 1)})));
  return made;
}

describe('what a video\'s time is remembered by', () => {
  const list = (sig) => [`${CDN}/7/360.mp4?sig=${sig}`, `${CDN}/7/720.mp4?sig=${sig}`];

  it('a page\'s list of qualities: the same at each visit, whichever of them plays', () => {
    const first = source(list('a')[0], list('a'));
    expect(source(list('b')[1], list('b')).identifier).toBe(first.identifier);
    expect(first.copy().identifier).toBe(first.identifier);
    const turned = source(list('c')[0], list('c').reverse());
    expect(turned.identifier).toBe(first.identifier);
    expect(turned.qualities.map((quality) => quality.url)).toEqual(list('c').reverse());
  });

  it('a list that names another video\'s file beside the page\'s own is not that video', () => {
    const own = `${CDN}/attacker/own.mp4`;
    const victim = list('a')[0];
    const identifier = source(own, [victim, own]).identifier;
    expect(identifier).not.toBe(source(victim).identifier);
    expect(identifier).not.toBe(source(victim, list('a')).identifier);
  });

  it('a menu that knows only the file that plays keeps that file\'s', () => {
    expect(source(list('a')[0], [list('a')[0], null]).identifier).toBe(source(list('b')[0]).identifier);
  });
});
