import fs from 'node:fs';
import {describe, expect, it} from 'vitest';

// The one colour theme (colors.css): true black.

const read = (file) => fs.readFileSync(new URL(`../../chrome/player/${file}`, import.meta.url), 'utf8');
const colorsCss = read('assets/fluidplayer/css/colors.css');
const playerCss = read('assets/fluidplayer/css/fluidplayer.css');
const optionsCss = read('options/options.css');
const playerHtml = read('index.html');

const colors = new Map([...colorsCss.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

describe('the player\'s colours', () => {
  it('are one set, for no theme by name', () => {
    expect(colorsCss.match(/\{/g)).toHaveLength(1);
    expect(colorsCss + playerCss + optionsCss).not.toContain('data-theme');
  });

  it('have each variable the player\'s CSS reads', () => {
    const own = new Set([...playerCss.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
    const used = new Set([...playerCss.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
    expect([...used].filter((name) => !colors.has(name) && !own.has(name))).toEqual([]);
  });

  it('are true black wherever there is a surface', () => {
    // The owner's request: an OLED screen's pixels stay off behind the video, the bar's end, the menus and the windows.
    for (const name of [
      '--mainplayer-background-color',
      '--menu-background-color',
      '--popwindow-background-color',
      '--seek-preview-background-color',
      '--popbutton-background-color',
      '--input-background-color',
      '--popwindow-dropdown-item-background-color',
      '--initial-play-background-color',
      '--playback-rate-menu-background',
    ]) {
      expect(colors.get(name), name).toBe('#000000');
    }
    expect(colors.get('--controls-background')).toMatch(/#000000 100%\)$/);
  });

  it('leave the page no colour of its own beside them', () => {
    const fixed = [...playerHtml.matchAll(/style="([^"]*)"/g)].map((m) => m[1])
        .filter((style) => /(^|;)\s*(background-)?color\s*:(?!\s*var\()/.test(style));
    expect(fixed).toEqual([]);
  });
});
