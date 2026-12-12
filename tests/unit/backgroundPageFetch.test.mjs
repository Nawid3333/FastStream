import {afterEach, describe, expect, it} from 'vitest';

import {loadBackground} from './backgroundHarness.mjs';

// The background's part of loading through the page, through its real listeners: a player
// is told the page it may load through (PageFetch.mjs), and none when it is its tab's page itself.

const PAGE = 'https://site.test/watch/1';
const PLAYER = 'moz-extension://bg-test/player/index.html';
const PLAYER_IN_PAGE = PLAYER + '?opener=page-1';

let bg;

afterEach(() => {
  bg?.unload();
  bg = null;
});

describe('the page a player is told it may load through', () => {
  it('is the page it plays in', async () => {
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const answer = await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE, parentFrameId: 0}, {tabId: 1, frameId: 5});
    expect(answer).toMatchObject({tabId: 1, pageFrameId: 0});
  });

  it('is none for a player that is its tab\'s page itself', async () => {
    // It lists the other tabs' streams too (sendSourcesToMainFramePlayers), whose frames are
    // no frames of its tab.
    bg = await loadBackground({tabs: [{id: 2, url: PLAYER}]});
    await bg.navigated(2, PLAYER);
    const answer = await bg.message({type: 'PLAYER_LOADED', url: PLAYER}, {tabId: 2, frameId: 0});
    expect(answer).toMatchObject({tabId: -1, pageFrameId: -1});
  });
});

describe('the player asking whether Firefox VPN carries its page', () => {
  it('is told so by a background that was unloaded since the page asked for its stream', async () => {
    const page = 'https://site.test/watch/1';
    const url = 'https://cdn.test/hls/master.m3u8';
    const tabs = [{id: 1, url: page}];
    bg = await loadBackground({tabs});
    await bg.navigated(1, page);
    await bg.request({tabId: 1, frameId: 7, parentFrameId: 0, url, proxyInfo: {
      type: 'https',
      host: 'vpn.test',
      port: 2499,
      proxyAuthorizationHeader: 'Bearer token',
      connectionIsolationKey: 'iso',
    }});
    await bg.wait(1000);
    const {session} = bg;
    expect(JSON.stringify(session)).not.toContain('Bearer');
    bg.unload();

    bg = await loadBackground({tabs, session});
    expect(await bg.message({type: 'VPN_STATUS', url}, {tabId: 1, frameId: 8})).toMatchObject({proxied: true, vpn: true, permitted: true});
  });
});
