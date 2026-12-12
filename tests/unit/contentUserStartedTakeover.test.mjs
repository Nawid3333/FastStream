import {describe, expect, it} from 'vitest';
import {loadContentScript} from './contentDom.mjs';

// Whether the user started the video a player takes over (content.js userStartedTakeover), as the page answers the
// background (USER_STARTED_PLAYER): the player then plays on and takes the keyboard (main.mjs). Measured on
// vinovo.to, Video.js calls play() only once its file loaded, after the takeover, so a press in the player counts
// before any play.

const PLAYER_URL = 'moz-extension://test/player/index.html';

/**
 * A page with a 640x360 video in a same-size wrapper (#wrap, the player), a play button in it, and elsewhere a
 * cookie banner's button and a chat field.
 * @return {Object} The page and its elements.
 */
function page() {
  const p = loadContentScript();
  const {document} = p;
  document.documentElement.rect = {x: 0, y: 0, width: 1280, height: 2000};
  document.body.rect = {x: 0, y: 0, width: 1280, height: 2000};
  const wrap = document.createElement('div');
  wrap.rect = {x: 0, y: 0, width: 640, height: 360};
  const video = document.createElement('video');
  video.rect = {x: 0, y: 0, width: 640, height: 360};
  video.paused = true;
  video.played = {length: 0};
  const play = document.createElement('button');
  const field = document.createElement('input');
  wrap.appendChild(video);
  wrap.appendChild(play);
  wrap.appendChild(field);
  const banner = document.createElement('button');
  document.body.appendChild(wrap);
  document.body.appendChild(banner);
  return {p, video, play, field, banner};
}

/**
 * A press where the user makes it, with the path Firefox gives it then: the element and the ones above it.
 * @param {Object} p - The page.
 * @param {Object} target - The element.
 * @param {string} [key] - A key pressed there, else a click.
 */
function press(p, target, key) {
  const path = [];
  for (let node = target; node; node = node.parentNode) path.push(node);
  if (key) p.dispatchWindow('keydown', {key, composedPath: () => path});
  else p.dispatchWindow('pointerdown', {composedPath: () => path});
}

/**
 * The page's video starts playing (its trusted play event).
 * @param {Object} p - The page.
 * @param {Object} video - The video.
 */
function plays(p, video) {
  video.paused = false;
  video.played = {length: 1};
  p.dispatchDocument('play', {target: video});
}

/**
 * Opens a player as the background does, then asks what the background asks while it collects the sources.
 * @param {Object} p - The page.
 * @return {Promise<*>} The page's answer.
 */
async function takeOver(p) {
  expect(await p.send({type: 'OPEN_PLAYER', url: PLAYER_URL, noRedirect: true, frameId: 0, parentFrameId: -1, attempt: 1}))
      .toBe('replace');
  return p.send({type: 'USER_STARTED_PLAYER', frameId: 7});
}

describe('a takeover of a video the user started', () => {
  it('counts a click in the player whose video plays only once its file loaded, and answers once', async () => {
    const {p, play} = page();
    press(p, play);
    p.advance(800);
    expect(await takeOver(p)).toBe(true);
    // The same player loaded again neither starts by itself nor takes the keyboard again.
    expect(await p.send({type: 'USER_STARTED_PLAYER', frameId: 7})).toBe(false);
  });

  it('counts a click on a play button the page took out as it loaded the file', async () => {
    const {p, play} = page();
    press(p, play);
    play.remove();
    p.advance(800);
    expect(await takeOver(p)).toBe(true);
  });

  it('counts a video the user started and still plays, unmuted, whatever the press was on', async () => {
    const {p, video, banner} = page();
    press(p, banner);
    plays(p, video);
    p.advance(60000);
    expect(await takeOver(p)).toBe(true);
  });

  it('counts a muted video the user started in its player, long after', async () => {
    const {p, video, play} = page();
    video.muted = true;
    press(p, play);
    plays(p, video);
    p.advance(10000);
    expect(await takeOver(p)).toBe(true);
  });

  it('does not count a muted preview a press elsewhere let start (a cookie banner)', async () => {
    const {p, video, banner} = page();
    video.muted = true;
    press(p, banner);
    plays(p, video);
    expect(await takeOver(p)).toBe(false);
  });

  it('does not count a video a key typed in a field let start', async () => {
    const {p, video, field} = page();
    press(p, field, 'a');
    plays(p, video);
    expect(await takeOver(p)).toBe(false);
  });

  it('does not count a press older than Firefox\'s activation, nor one outside the player', async () => {
    let {p, play, banner} = page();
    press(p, play);
    p.advance(6000);
    expect(await takeOver(p)).toBe(false);
    ({p, banner} = page());
    press(p, banner);
    expect(await takeOver(p)).toBe(false);
  });

  it('does not count a video that played and was paused since the press', async () => {
    const {p, video, play} = page();
    press(p, play);
    plays(p, video);
    video.paused = true;
    expect(await takeOver(p)).toBe(false);
  });
});
