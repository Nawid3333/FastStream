import {afterEach, describe, expect, it} from 'vitest';

import {loadBackground} from './backgroundHarness.mjs';

// Firefox unloads the idle background while a player plays. The player's next message wakes a new one, which has to know the
// frames the player is in again: here an embed (frame 3) in the page (frame 0), with the player (frame 5) over its video.

const PAGE = 'https://site.test/film';
const EMBED = 'https://hoster.test/embed/1/';
const FILE = 'https://hoster.test/v/1_360p.mp4';
const PLAYER = 'moz-extension://bg-test/player/index.html?opener=embed-1';
const MP4 = {statusCode: 206, responseHeaders: [{name: 'Content-Type', value: 'video/mp4'}]};
const FROM_PLAYER = {tabId: 1, frameId: 5, url: PLAYER};
/** Each frame's iframe on the way to the player. */
const INSIDE = {0: 3, 3: 5};

let bg;

afterEach(() => {
  bg?.unload();
  bg = null;
});

/**
 * As the page's content scripts answer: each knows the iframes of its own document only.
 * @param {{message: Object, frameId: number}} to
 * @return {*}
 */
function pageAnswers({message, frameId}) {
  switch (message.type) {
    case 'IS_FULL': return message.frameId === 5;
    case 'TOGGLE_FULLSCREEN': if (message.queryPermissions) return frameId === 0;
      // falls through
    case 'TOGGLE_WINDOWED_FULLSCREEN':
    case 'TOGGLE_MINIPLAYER': return INSIDE[frameId] === message.frameId ? 'enter' : 'no_element';
    case 'READ_SUBTITLE': return {data: 'WEBVTT'};
    case 'PAGE_QUALITY_SELECT': return {url: FILE, changed: true};
    case 'PAGE_TYPING': return false;
  }
  return undefined;
}

/** The embed's player plays, the background is unloaded, and the next message wakes one that reads the kept state slowly. */
async function playerThenRestart() {
  const session = {};
  const setup = {options: {autoEnableURLs: ['https://site.test/']}, tabs: [{id: 1, url: PAGE}], session, onTabMessage: pageAnswers};
  bg = await loadBackground(setup);
  await bg.navigated(1, PAGE);
  await bg.frameAdded(1, 0, PAGE, 'page-1');
  await bg.frameAdded(1, 3, EMBED, 'embed-1');
  await bg.request({tabId: 1, frameId: 3, parentFrameId: 0, url: FILE, type: 'media'}, MP4);
  await bg.message({type: 'PLAYER_LOADED', url: PLAYER, parentFrameId: 3}, FROM_PLAYER);
  bg.unload();
  bg = await loadBackground({...setup, beforeImport: (chrome) => {
    const get = chrome.storage.session.get;
    chrome.storage.session.get = (keys) => new Promise((resolve) => setTimeout(() => resolve(get(keys)), keys === null ? 50 : 0));
  }});
}

/**
 * @param {Object} message - What wakes the background.
 * @return {Promise<*>} Its answer.
 */
async function firstAnswer(message) {
  const answer = bg.message(message, FROM_PLAYER);
  await bg.wait(100);
  return answer;
}

describe('a player\'s first message after Firefox unloaded the background', () => {
  it.each([
    ['REQUEST_FULLSCREEN', 'enter'],
    ['REQUEST_WINDOWED_FULLSCREEN', 'enter'],
    ['REQUEST_MINIPLAYER', 'enter'],
  ])('%s goes through every frame the player is in', async (type, expected) => {
    await playerThenRestart();
    expect(await firstAnswer({type, force: true})).toBe(expected);
  });

  it('asks the frame the player is in for another quality', async () => {
    await playerThenRestart();
    expect(await firstAnswer({type: 'PAGE_QUALITY_SELECT', id: 1, index: 2, frameId: 3})).toEqual({url: FILE, changed: true});
    expect(bg.sent('PAGE_QUALITY_SELECT').map((m) => m.frameId)).toEqual([3]);
  });

  it('has the page read a subtitle, whichever of its frames named it, but no player', async () => {
    await playerThenRestart();
    const read = (frameId) => firstAnswer({type: 'READ_SUBTITLE', url: 'https://hoster.test/s/fi.vtt', frameId});
    expect(await read(3)).toEqual({data: 'WEBVTT'});
    expect(await read(9)).toEqual({data: 'WEBVTT'});
    expect(await read(5)).toBeNull();
  });

  it('asks each frame the player is in whether the user types there', async () => {
    await playerThenRestart();
    expect(await firstAnswer({type: 'REQUEST_KEYBOARD'})).toBe(true);
    expect(bg.sent('PAGE_TYPING').map((m) => m.frameId).sort()).toEqual([0, 3]);
  });

  it('sends mpv the qualities of the page\'s menu', async () => {
    await playerThenRestart();
    const qualities = ['360p', '1080p'].map((label, index) =>
      ({url: index ? null : FILE, label, height: parseInt(label), control: {id: 3, index}}));
    bg.message({type: 'MPV_OPEN', url: FILE, headers: [], qualities, pageFrameId: 3}, FROM_PLAYER);
    await bg.wait(500);
    expect(bg.played().at(-1)?.qualities?.map((quality) => quality.label)).toEqual(['360p', '1080p']);
  });
});
