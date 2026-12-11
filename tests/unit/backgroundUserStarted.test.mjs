import {afterEach, describe, expect, it} from 'vitest';

import {loadBackground} from './backgroundHarness.mjs';

// A player that took over a video the user started in the page plays on and takes the keyboard: the background asks
// the player's page (content.js USER_STARTED_PLAYER) and tells the player with its sources (main.mjs).

const PAGE = 'https://site.test/watch/1';
const PLAYER_IN_PAGE = 'moz-extension://bg-test/player/index.html?opener=page-1';

let bg;

afterEach(() => {
  bg?.unload();
  bg = null;
});

/**
 * A page with its FastStream player in frame 5; the page answers USER_STARTED_PLAYER with `started`.
 * @param {*} started
 * @param {boolean} [file] - The page played a file FastStream saw.
 * @return {Promise<Array<Object>>} The USER_STARTED_PLAYER questions, with the frame each went to.
 */
async function playerInPage(started, file = true) {
  const asked = [];
  bg = await loadBackground({
    tabs: [{id: 1, url: PAGE}],
    onTabMessage: ({frameId, message}) => {
      if (message.type !== 'USER_STARTED_PLAYER') return undefined;
      asked.push({frameId, player: message.frameId});
      return started;
    },
  });
  await bg.navigated(1, PAGE);
  await bg.frameAdded(1, 0, PAGE, 'page-1');
  if (file) await bg.request({tabId: 1, url: 'https://cdn.test/v/film.mp4', type: 'media'});
  await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE, parentFrameId: 0}, {tabId: 1, frameId: 5});
  bg.sentToTabs.length = 0;
  return asked;
}

const sources = () => bg.sent('SOURCES').filter((m) => m.frameId === 5).map((m) => m.message.userStarted ?? null);

describe('a player that took over a video the user started', () => {
  it('is told so with its sources, asked of its page', async () => {
    const asked = await playerInPage(true);
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
    await bg.wait(1500);
    expect(asked).toEqual([{frameId: 0, player: 5}]);
    expect(sources()).toEqual([true]);
  });

  it('is told nothing when the page says no, or answers anything else', async () => {
    for (const answer of [false, undefined, 'yes']) {
      await playerInPage(answer);
      await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
      await bg.wait(1500);
      expect(sources()).toEqual([null]);
      bg.unload();
      bg = null;
    }
  });

  it('is not asked about with nothing to send: the page answers once', async () => {
    const asked = await playerInPage(true, false);
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
    await bg.wait(1500);
    expect(asked).toEqual([]);
  });
});
