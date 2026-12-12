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
    bg.unload();

    // The same for what is asked through the page, without the permission: the port is what woke the background.
    bg = await loadBackground({tabs, session, beforeImport: (chrome) => {
      chrome.permissions.contains = async () => false;
    }});
    const asked = [];
    const listeners = [];
    const port = (takes) => ({
      name: 'faststream-page-fetch-relay:7',
      sender: {id: bg.chrome.runtime.id, url: PLAYER, tab: {id: 1}, frameId: 8},
      postMessage: takes,
      disconnect: () => {},
      onMessage: {addListener: (listener) => listeners.push(listener)},
      onDisconnect: {addListener: () => {}},
    });
    bg.chrome.tabs.connect = () => ({...port((msg) => asked.push(msg)), onMessage: {addListener: () => {}}});
    const answers = [];
    const player = port((msg) => answers.push(msg));
    bg.chrome.runtime.onConnect.listeners.forEach((listener) => listener(player));
    listeners.forEach((listener) => listener({id: 1, url}));
    await bg.wait(0);
    expect(answers).toEqual([{id: 1, error: 'Firefox VPN permission is off'}]);
    expect(asked).toEqual([]);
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
    await bg.wait(0);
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
    await bg.wait(0);
    expect(page.postMessage).not.toHaveBeenCalled();
    expect(reopened.postMessage).toHaveBeenCalledWith({id: 2, error: 'Firefox VPN permission is off'});

    // Non-VPN pages still work with the permission off.
    const direct = connect(2);
    const other = {id: 3, url: 'https://direct.test/media.ts'};
    direct.receive(other);
    await bg.wait(0);
    expect(page.postMessage).toHaveBeenCalledExactlyOnceWith(other);
  });
});
