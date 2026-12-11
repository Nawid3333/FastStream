import {afterEach, describe, expect, it, vi} from 'vitest';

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

describe('VPN permission at the page relay', () => {
  it('closes active media requests on revocation and checks the next request on a new port', async () => {
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    const {VpnMirror} = await import('../../chrome/background/background.mjs');
    const url = 'https://cdn.test/media/segment.ts';
    VpnMirror.noteSource({
      url,
      tabId: 1,
      frameId: 2,
      proxyInfo: {type: 'https', host: 'vpn.test', port: 443, proxyAuthorizationHeader: 'Bearer test'},
    });
    const {chrome} = bg;
    const makePort = () => {
      const listeners = [];
      return {
        receive: (msg) => listeners.forEach((fn) => fn(msg)),
        postMessage: vi.fn(),
        disconnect: vi.fn(),
        onMessage: {addListener: (fn) => listeners.push(fn)},
        onDisconnect: {addListener: () => {}},
      };
    };
    const page = makePort();
    chrome.tabs.connect = vi.fn(() => page);
    const connect = (tabId) => {
      const player = {
        ...makePort(),
        name: 'faststream-page-fetch-relay:2',
        sender: {id: chrome.runtime.id, url: PLAYER, tab: {id: tabId}, frameId: 5},
      };
      chrome.runtime.onConnect.listeners.forEach((fn) => fn(player));
      return player;
    };
    const player = connect(1);
    const request = {id: 1, url};
    player.receive(request);
    expect(page.postMessage).toHaveBeenLastCalledWith(request);

    // An older asynchronous permission answer must not undo a later removal.
    let answer;
    chrome.permissions.contains = () => new Promise((resolve) => (answer = resolve));
    const [added] = chrome.permissions.onAdded.listeners;
    const refresh = added({permissions: ['proxy']});
    chrome.permissions.onRemoved.listeners.forEach((fn) => fn({permissions: ['proxy']}));
    expect(page.disconnect).toHaveBeenCalledOnce();
    expect(player.disconnect).toHaveBeenCalledOnce();
    answer(true);
    await refresh;

    page.postMessage.mockClear();
    const next = {...request, id: 2, url: new URL('next.ts', url).href};
    player.receive(next);
    const reopened = connect(1);
    reopened.receive(next);
    expect(page.postMessage).not.toHaveBeenCalled();
    expect(reopened.postMessage).toHaveBeenCalledWith({id: 2, error: 'Firefox VPN permission is off'});

    // Non-VPN pages still work with the permission off.
    const direct = connect(2);
    const other = {id: 3, url: 'https://direct.test/media.ts'};
    direct.receive(other);
    expect(page.postMessage).toHaveBeenCalledExactlyOnceWith(other);
  });
});
