import fs from 'node:fs';
import {describe, expect, it} from 'vitest';

// The one colour theme (colors.css): true black, with a colour for each of the buttons used most.

const read = (file) => fs.readFileSync(new URL(`../../chrome/player/${file}`, import.meta.url), 'utf8');
const colorsCss = read('assets/fluidplayer/css/colors.css');
const playerCss = read('assets/fluidplayer/css/fluidplayer.css');
const optionsCss = read('options/options.css');
const playerHtml = read('index.html');

const colors = new Map([...colorsCss.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

/**
 * @param {string} name - A variable holding a #rrggbb colour.
 * @return {number[]} Its red, green and blue, 0 to 255.
 */
const rgb = (name) => colors.get(name).match(/^#(..)(..)(..)$/).slice(1).map((part) => parseInt(part, 16));

/**
 * @param {number[]} a
 * @param {number[]} b
 * @return {number} WCAG's contrast ratio.
 */
function contrast(a, b) {
  const luminance = (color) => {
    const [red, green, blue] = color.map((c) => c / 255).map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const BUTTONS = [
  '--linkui-toggle-color',
  '--soundwave-toggle-color',
  '--subtitles-toggle-color',
  '--download-button-color',
  '--download-failed-color',
  '--mpv-button-color',
];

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

  it('leave each coloured button 3:1 on the bar, over a white picture too', () => {
    // The icons start 20 px below the bar's upper edge, and are 85% opaque.
    const dark = Number(colors.get('--controls-background').match(/rgba\(0, 0, 0, ([\d.]+)\) 20px/)[1]);
    for (const picture of [0, 255]) {
      const behind = Array(3).fill(picture * (1 - dark));
      for (const name of BUTTONS) {
        const icon = rgb(name).map((c, i) => c * 0.85 + behind[i] * 0.15);
        expect(contrast(icon, behind), `${name} over ${picture}`).toBeGreaterThan(3);
      }
    }
  });

  it('leave the page no colour of its own beside them', () => {
    const fixed = [...playerHtml.matchAll(/style="([^"]*)"/g)].map((m) => m[1])
        .filter((style) => /(^|;)\s*(background-)?color\s*:(?!\s*var\()/.test(style));
    expect(fixed).toEqual([]);
  });
});
