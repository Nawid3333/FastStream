import fs from 'node:fs';
import {describe, expect, it} from 'vitest';

// The one rule for the size of the player's controls, worked out from fluidplayer.css itself.
// control-bar-width.e2e.mjs measures it in Firefox.

const css = '\n' + fs.readFileSync(new URL('../../chrome/player/assets/fluidplayer/css/fluidplayer.css', import.meta.url), 'utf8')
    .replaceAll('\r\n', '\n');

/**
 * @param {string} selector - Of the first rule with it alone.
 * @param {string} property
 * @param {RegExp} form - What its value looks like.
 * @return {number[]} The numbers `form` picks from it.
 */
function numbersIn(selector, property, form) {
  const rule = css.slice(css.indexOf(`\n${selector} {\n`));
  const value = rule.slice(0, rule.indexOf('\n}')).split('\n').map((line) => line.trim())
      .find((line) => line.startsWith(`${property}: `)).slice(property.length + 2, -1);
  expect(value).toMatch(form);
  return value.match(form).slice(1).map(Number);
}

const SIZE = /^clamp\((\d+)px, calc\(var\(--player-size\) \* ([\d.]+)(?: - (\d+)px)?\), (\d+)px\)$/;
const [ofWidth, ofHeight] = numbersIn('body', '--player-size', /^min\((\d+)vw, ([\d.]+)vh\)$/);
const [icon] = numbersIn('body', '--bar-button', /^(\d+)px$/);
const [padding, paddingGrowth] = numbersIn('.fluid_button', 'padding', /^calc\((\d+)px \+ var\(--bar-growth\) \* ([\d.]+)\)$/);

/**
 * @param {number} width - The player's.
 * @param {number} [height]
 * @param {boolean} [fullscreen]
 * @return {number} What a click on a button hits, in px.
 */
function button(width, height = width * 9 / 16, fullscreen = false) {
  const player = Math.min(width * ofWidth / 100, height * ofHeight / 100);
  const [least, share, less, most] = numbersIn(fullscreen ? 'body:has(.fluid_control_fullscreen.out)' : 'body', '--bar-growth', SIZE);
  const growth = Math.min(Math.max(player * share - (less || 0), least), most);
  return icon + growth + 2 * (padding + growth * paddingGrowth);
}

describe('the size of the controls', () => {
  it('follows the player, from small to 4K', () => {
    const sizes = [480, 640, 960, 1280, 1920, 2560, 3840].map((width) => Number(button(width).toFixed(1)));
    expect(sizes).toEqual([32.6, 34.4, 38, 41.6, 48.8, 56, 70.4]);
  });

  it('is never below 32 px, and in full screen 44 px or more from 1280 px on', () => {
    expect(button(200)).toBe(32);
    expect(button(1280, 720, true)).toBeGreaterThan(44);
    for (const width of [640, 1280, 1920, 2560, 3840]) {
      expect(button(width, undefined, true), width).toBeGreaterThan(button(width) + 4);
    }
  });

  it('goes by the height of a flat or very wide player', () => {
    expect(button(1280, 200)).toBe(32);
    expect(button(3440, 1440)).toBeCloseTo(button(2560), 1);
    // A phone held upright, by its width.
    expect(button(400, 800)).toBe(button(400));
  });
});
