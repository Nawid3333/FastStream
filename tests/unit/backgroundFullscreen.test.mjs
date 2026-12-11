import {afterEach, describe, expect, it} from 'vitest';

import {loadBackground} from './backgroundHarness.mjs';

// A fullscreen carried over to the next episode: the page went on
// by itself, Firefox refused the next player's fullscreen (no click), and the episode played
// windowed. The background makes the browser window fullscreen instead and gives it back.

const EP1 = 'https://site.test/watch/1';
const EP2 = 'https://site.test/watch/2';
const PLAYER_IN_PAGE = 'moz-extension://bg-test/player/index.html?opener=page-1';

let bg;

afterEach(() => {
  bg?.unload();
  bg = null;
});

/** A page with its FastStream player in frame 5, the window maximized. */
async function playerInPage(setup = {}) {
  bg = await loadBackground({
    tabs: [{id: 1, url: EP1}],
    onTabMessage: ({message}) => (message.type === 'PLAYLIST_NAVIGATION' ? 'clicked' : undefined),
    ...setup,
  });
  await bg.navigated(1, EP1);
  await bg.frameAdded(1, 0, EP1, 'page-1');
  await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE, parentFrameId: 0}, {tabId: 1, frameId: 5});
  bg.sentToTabs.length = 0;
}

const carry = (force) => bg.message({type: 'REQUEST_WINDOW_FULLSCREEN', force}, {tabId: 1, frameId: 5});
const pageTold = () => bg.sent('CARRIED_FULLSCREEN').filter((m) => m.frameId === 0).map((m) => m.message.active);
const states = () => bg.windowUpdates.map((u) => u.state);

describe('a fullscreen carried over to the next episode', () => {
  it('makes the browser window fullscreen, and gives it back as it was', async () => {
    await playerInPage();
    expect(await carry(true)).toBe('enter');
    expect(states()).toEqual(['fullscreen']);
    // Escape in the page ends it (content.js).
    expect(pageTold()).toEqual([true]);

    expect(await carry(false)).toBe('exit');
    expect(states()).toEqual(['fullscreen', 'maximized']);
    expect(pageTold()).toEqual([true, false]);
  });

  it('leaves a window that was fullscreen already (F11) as it is', async () => {
    await playerInPage();
    bg.windowState = 'fullscreen';
    expect(await carry(true)).toBe('enter');
    expect(await carry(false)).toBe('exit');
    expect(states()).toEqual([]);
  });

  it('ends it through the player that carried it when Escape is pressed in the page', async () => {
    // The player ends it (InterfaceController.exitCarriedFullscreen answers true) and asks
    // for the window back itself.
    await playerInPage({onTabMessage: ({message}) => (message.type === 'EXIT_CARRIED_FULLSCREEN' ? true : undefined)});
    await carry(true);
    await bg.message({type: 'EXIT_CARRIED_FULLSCREEN'}, {tabId: 1, frameId: 0});
    await bg.wait(50);
    expect(bg.sent('EXIT_CARRIED_FULLSCREEN').map((m) => m.frameId)).toEqual([5]);
    expect(states()).toEqual(['fullscreen']);
  });

  it('ends it in the background when the player that carried it is gone or never took it over', async () => {
    // Its frame taken out of the page, or a new player loaded in it,
    // and Escape in the page left the window fullscreen for good.
    for (const answer of [undefined, false]) {
      await playerInPage({onTabMessage: ({message}) => (message.type === 'EXIT_CARRIED_FULLSCREEN' ? answer : undefined)});
      await carry(true);
      await bg.message({type: 'EXIT_CARRIED_FULLSCREEN'}, {tabId: 1, frameId: 0});
      await bg.wait(50);
      expect(states()).toEqual(['fullscreen', 'maximized']);
      expect(pageTold()).toEqual([true, false]);
      bg.unload();
      bg = null;
    }
  });

  it('keeps it into the next episode, and gives the window back on a page the user went to', async () => {
    await playerInPage();
    await carry(true);
    // The player went on to the next episode, fullscreen (FastStreamClient.nextVideo).
    await bg.message({
      type: 'REQUEST_PLAYLIST_NAVIGATION',
      direction: 'next',
      continuationOptions: {fullscreenState: 'fullscreen', autoPlay: true},
    }, {
      tabId: 1,
      frameId: 5,
    });
    await bg.navigated(1, EP2);
    expect(states()).toEqual(['fullscreen']);

    // Elsewhere, by the user's own hand: the window as it was.
    await bg.navigated(1, 'https://site.test/about');
    await bg.wait(50);
    expect(states()).toEqual(['fullscreen', 'maximized']);
  });

  it('ends it from the next page when no player there takes it over, Escape there included', async () => {
    // The next page had no player (an error page), and the window
    // stayed fullscreen with Escape doing nothing.
    await playerInPage();
    await carry(true);
    await bg.message({
      type: 'REQUEST_PLAYLIST_NAVIGATION',
      direction: 'next',
      continuationOptions: {fullscreenState: 'fullscreen', autoPlay: true},
    }, {
      tabId: 1,
      frameId: 5,
    });
    await bg.navigated(1, EP2);
    bg.sentToTabs.length = 0;
    await bg.frameAdded(1, 0, EP2, 'page-2');
    expect(pageTold()).toEqual([true]);
    await bg.message({type: 'EXIT_CARRIED_FULLSCREEN'}, {tabId: 1, frameId: 0});
    await bg.wait(50);
    expect(states()).toEqual(['fullscreen', 'maximized']);
    expect(pageTold()).toEqual([true, false]);
    // No player of the page before was asked: its frame went with it.
    expect(bg.sent('EXIT_CARRIED_FULLSCREEN')).toEqual([]);
  });

  it('hands the next episode\'s instructions to its player, and to no player on a later page', async () => {
    // The next page got no player (a failed hoster), the user went on in
    // the same tab, and the next video opened there, minutes later, was made fullscreen, played
    // by itself and skipped its remembered place: the instructions stayed on the tab until some
    // player took them.
    const sourcesTo = async (frameId, opener) => {
      await bg.message({
        type: 'PLAYER_LOADED',
        url: `moz-extension://bg-test/player/index.html?opener=${opener}`,
        parentFrameId: 0,
      }, {
        tabId: 1,
        frameId,
      });
      bg.sentToTabs.length = 0;
      await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId});
      await bg.wait(1500);
      return bg.sent('SOURCES').filter((m) => m.frameId === frameId).map((m) => m.message.continuationOptions ?? null);
    };
    const next = {type: 'REQUEST_PLAYLIST_NAVIGATION', direction: 'next', continuationOptions: {autoPlay: true}};

    // The next episode's own player gets them.
    await playerInPage();
    await bg.message(next, {tabId: 1, frameId: 5});
    await bg.navigated(1, EP2);
    await bg.frameAdded(1, 0, EP2, 'page-2');
    expect(await sourcesTo(7, 'page-2')).toEqual([{autoPlay: true}]);
    bg.unload();

    // A page after it, where the user went himself, does not.
    await playerInPage();
    await bg.message(next, {tabId: 1, frameId: 5});
    await bg.navigated(1, EP2);
    await bg.frameAdded(1, 0, EP2, 'page-2');
    await bg.navigated(1, 'https://site.test/watch/9');
    await bg.frameAdded(1, 0, 'https://site.test/watch/9', 'page-9');
    expect(await sourcesTo(8, 'page-9')).toEqual([null]);
    bg.unload();

    // The next episode on another site still gets them (the new site's reset dropped them).
    await playerInPage();
    await bg.message(next, {tabId: 1, frameId: 5});
    await bg.navigated(1, 'https://mirror.test/watch/2');
    await bg.frameAdded(1, 0, 'https://mirror.test/watch/2', 'page-2');
    expect(await sourcesTo(7, 'page-2')).toEqual([{autoPlay: true}]);
  });

  it('ends the next episode\'s instructions no player took within 2 minutes, and gives the fullscreen back', async () => {
    // A site that changes its video without a page load keeps one document: the instructions end,
    // not wait for a later video.
    const fullscreenNext = {
      type: 'REQUEST_PLAYLIST_NAVIGATION',
      direction: 'next',
      continuationOptions: {fullscreenState: 'fullscreen', autoPlay: true},
    };
    await playerInPage();
    await carry(true);
    await bg.message(fullscreenNext, {tabId: 1, frameId: 5});
    await bg.navigated(1, EP2);
    await bg.frameAdded(1, 0, EP2, 'page-2');
    await bg.wait(110000);
    expect(states()).toEqual(['fullscreen']);
    await bg.wait(15000);
    expect(states()).toEqual(['fullscreen', 'maximized']);
    // The user's own pick in the same page, later: a player with no instructions.
    await bg.navigated(1, EP2 + '#film-9');
    await bg.message({
      type: 'PLAYER_LOADED',
      url: 'moz-extension://bg-test/player/index.html?opener=page-2',
      parentFrameId: 0,
    }, {
      tabId: 1,
      frameId: 7,
    });
    bg.sentToTabs.length = 0;
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 7});
    await bg.wait(1500);
    expect(bg.sent('SOURCES').map((m) => m.message.continuationOptions ?? null)).toEqual([null]);
  });

  it('keeps the next episode\'s instructions and its fullscreen when that page changes its own address', async () => {
    // A next page that sets its own address with history.replaceState before its player asked names
    // no new document.
    const fullscreenNext = {
      type: 'REQUEST_PLAYLIST_NAVIGATION',
      direction: 'next',
      continuationOptions: {fullscreenState: 'fullscreen', autoPlay: true},
    };
    for (const namedFirst of [false, true]) {
      await playerInPage();
      await carry(true);
      await bg.message(fullscreenNext, {tabId: 1, frameId: 5});
      // The next page's FRAME_ADDED can come before its address does (resetForNewSite).
      if (namedFirst) await bg.frameAdded(1, 0, EP2, 'page-2');
      await bg.navigated(1, EP2);
      if (!namedFirst) await bg.frameAdded(1, 0, EP2, 'page-2');
      await bg.navigated(1, EP2 + '?server=1');
      await bg.wait(50);
      expect(states()).toEqual(['fullscreen']);
      await bg.message({
        type: 'PLAYER_LOADED',
        url: 'moz-extension://bg-test/player/index.html?opener=page-2',
        parentFrameId: 0,
      }, {
        tabId: 1,
        frameId: 7,
      });
      bg.sentToTabs.length = 0;
      await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 7});
      await bg.wait(1500);
      expect(bg.sent('SOURCES').map((m) => m.message.continuationOptions))
          .toEqual([{fullscreenState: 'fullscreen', autoPlay: true}]);
      // Its player takes the fullscreen over.
      expect(await bg.message({type: 'REQUEST_WINDOW_FULLSCREEN', force: true}, {tabId: 1, frameId: 7})).toBe('enter');
      expect(states()).toEqual(['fullscreen']);
      bg.unload();
      bg = null;
    }
  });

  it('drops the next episode\'s instructions on a page after it, and gives the fullscreen back there', async () => {
    const fullscreenNext = {
      type: 'REQUEST_PLAYLIST_NAVIGATION',
      direction: 'next',
      continuationOptions: {fullscreenState: 'fullscreen', autoPlay: true},
    };
    const sourcesTo = async (frameId, opener) => {
      await bg.message({
        type: 'PLAYER_LOADED',
        url: `moz-extension://bg-test/player/index.html?opener=${opener}`,
        parentFrameId: 0,
      }, {
        tabId: 1,
        frameId,
      });
      bg.sentToTabs.length = 0;
      await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId});
      await bg.wait(1500);
      return bg.sent('SOURCES').filter((m) => m.frameId === frameId).map((m) => m.message.continuationOptions ?? null);
    };

    // The next page named itself, and the user went on from it: the page there names itself.
    await playerInPage();
    await carry(true);
    await bg.message(fullscreenNext, {tabId: 1, frameId: 5});
    await bg.navigated(1, EP2);
    await bg.frameAdded(1, 0, EP2, 'page-2');
    await bg.navigated(1, 'https://site.test/watch/9');
    bg.sentToTabs.length = 0;
    await bg.frameAdded(1, 0, 'https://site.test/watch/9', 'page-9');
    await bg.wait(50);
    expect(states()).toEqual(['fullscreen', 'maximized']);
    // No Escape to end a fullscreen there: it is over.
    expect(pageTold()).toEqual([]);
    expect(await sourcesTo(8, 'page-9')).toEqual([null]);
    bg.unload();

    // A next page that never names itself (an error page, a PDF: no content script), and the
    // user's own page after it.
    await playerInPage();
    await bg.message(fullscreenNext, {tabId: 1, frameId: 5});
    await bg.navigated(1, EP2);
    await bg.navigated(1, 'https://site.test/watch/9');
    await bg.frameAdded(1, 0, 'https://site.test/watch/9', 'page-9');
    expect(await sourcesTo(8, 'page-9')).toEqual([null]);
    bg.unload();

    // Back on the page the episode played on (Firefox's back-forward cache gives it back).
    await playerInPage();
    await bg.message(fullscreenNext, {tabId: 1, frameId: 5});
    await bg.navigated(1, EP2);
    await bg.frameAdded(1, 0, EP2, 'page-2');
    await bg.navigated(1, EP1);
    await bg.frameAdded(1, 0, EP1, 'page-1');
    expect(await sourcesTo(8, 'page-1')).toEqual([null]);
  });

  it('gives the fullscreen back on a page after the next episode that never names itself', async () => {
    // The next episode's page named itself, no player took the fullscreen yet, and the user
    // went on to a PDF (no content script): nothing named itself there, and the window
    // stayed fullscreen. The page's leave (FRAME_REMOVED) and the new address come in either
    // order.
    const fullscreenNext = {
      type: 'REQUEST_PLAYLIST_NAVIGATION',
      direction: 'next',
      continuationOptions: {fullscreenState: 'fullscreen', autoPlay: true},
    };
    const PDF = 'https://site.test/files/guide.pdf';
    for (const leaveFirst of [true, false]) {
      await playerInPage();
      await carry(true);
      await bg.message(fullscreenNext, {tabId: 1, frameId: 5});
      await bg.navigated(1, EP2);
      await bg.frameAdded(1, 0, EP2, 'page-2');
      expect(states()).toEqual(['fullscreen']);

      const leave = () => bg.message({type: 'FRAME_REMOVED', document: 'page-2'}, {tabId: 1, frameId: 0, url: EP2});
      if (leaveFirst) await leave();
      await bg.navigated(1, PDF);
      if (!leaveFirst) await leave();
      await bg.wait(50);
      expect(states()).toEqual(['fullscreen', 'maximized']);

      // And a video opened there later takes none of the episode's instructions.
      await bg.navigated(1, 'https://site.test/watch/9');
      await bg.frameAdded(1, 0, 'https://site.test/watch/9', 'page-9');
      await bg.message({
        type: 'PLAYER_LOADED',
        url: 'moz-extension://bg-test/player/index.html?opener=page-9',
        parentFrameId: 0,
      }, {
        tabId: 1,
        frameId: 8,
      });
      bg.sentToTabs.length = 0;
      await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 8});
      await bg.wait(1500);
      expect(bg.sent('SOURCES').map((m) => m.message.continuationOptions ?? null)).toEqual([null]);
      expect(states()).toEqual(['fullscreen', 'maximized']);
      bg.unload();
      bg = null;
    }
  });

  it('lets the next episode\'s player take the keyboard only when the page says nobody types', async () => {
    // The player took the keyboard even from a field the user typed in.
    for (const [typing, may] of [[false, true], [true, false], [undefined, false]]) {
      await playerInPage({
        onTabMessage: ({message, frameId}) => (message.type === 'PAGE_TYPING' && frameId === 0 ? typing : undefined),
      });
      expect(await bg.message({type: 'REQUEST_KEYBOARD'}, {tabId: 1, frameId: 5})).toBe(may);
      bg.unload();
      bg = null;
    }
  });

  it('leaves the keyboard alone while the user types in the embed the player is in, which the page sees as a frame', async () => {
    const EMBED = 'https://hoster.test/e/1';
    // The page answers for itself (its focus on the embed's frame, which holds a player); the embed for its own.
    for (const [inEmbed, may] of [[false, true], [true, false], [undefined, true]]) {
      bg = await loadBackground({
        tabs: [{id: 1, url: EP1}],
        onTabMessage: ({message, frameId}) => (message.type !== 'PAGE_TYPING' ? undefined : frameId === 0 ? false :
          frameId === 3 ? inEmbed : true),
      });
      await bg.navigated(1, EP1);
      await bg.frameAdded(1, 0, EP1, 'page-1');
      bg.requestSent({tabId: 1, frameId: 3, parentFrameId: 0, type: 'sub_frame', url: EMBED});
      await bg.frameAdded(1, 3, EMBED, 'embed-1');
      await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE.replace('page-1', 'embed-1'), parentFrameId: 3},
          {tabId: 1, frameId: 5});
      expect(await bg.message({type: 'REQUEST_KEYBOARD'}, {tabId: 1, frameId: 5})).toBe(may);
      bg.unload();
      bg = null;
    }
  });

  it('does not make the window fullscreen again in the next episode after the user left it (F11)', async () => {
    // F11 or "Exit Full Screen" ends the carried fullscreen for the next episode too.
    await playerInPage();
    await carry(true);
    await bg.message({
      type: 'REQUEST_PLAYLIST_NAVIGATION',
      direction: 'next',
      continuationOptions: {fullscreenState: 'fullscreen', autoPlay: true},
    }, {
      tabId: 1,
      frameId: 5,
    });
    bg.windowState = 'maximized';
    await bg.navigated(1, EP2);
    await bg.frameAdded(1, 0, EP2, 'page-2');
    await bg.message({
      type: 'PLAYER_LOADED',
      url: 'moz-extension://bg-test/player/index.html?opener=page-2',
      parentFrameId: 0,
    }, {
      tabId: 1,
      frameId: 7,
    });
    expect(await bg.message({type: 'REQUEST_WINDOW_FULLSCREEN', force: true}, {tabId: 1, frameId: 7})).toBe('exit');
    expect(states()).toEqual(['fullscreen']);
    expect(pageTold().at(-1)).toBe(false);

    // A fullscreen the user then asks for again carries on as before.
    expect(await bg.message({type: 'REQUEST_WINDOW_FULLSCREEN', force: true}, {tabId: 1, frameId: 7})).toBe('enter');
    expect(states()).toEqual(['fullscreen', 'fullscreen']);
  });

  it('gives the window back when the tab is closed', async () => {
    await playerInPage();
    await carry(true);
    await bg.closed(1);
    await bg.wait(50);
    expect(states()).toEqual(['fullscreen', 'maximized']);
  });
});
