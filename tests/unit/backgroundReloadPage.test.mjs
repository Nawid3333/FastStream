import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {loadBackground, response} from './backgroundHarness.mjs';

// The background's part when Firefox VPN is switched under a video (LinkRecovery.mjs): it asks the page for its way,
// fetches the page anew that way, and loads it again for the player, which then goes on with the video.

const PAGE = 'https://site.test/watch/1';
const PLAYER = 'moz-extension://bg-test/player/index.html?opener=page-1';
const LINK = 'https://cdn.test/hls/master.m3u8?sig=1';
const FRESH = 'https://cdn.test/hls/master.m3u8?sig=2';
const VPN = {type: 'https', host: 'vpn.test', port: 2499, proxyAuthorizationHeader: 'Bearer token', connectionIsolationKey: 'iso'};
const RESUME = {autoPlay: true, fullscreenState: 'none', resume: {url: LINK, time: 300, duration: 1440}};
const FROM_PLAYER = {tabId: 1, frameId: 5, url: PLAYER};

let bg;
/** The way the page goes now: a proxy, null for none, undefined while Firefox holds its requests. */
let way;

beforeEach(() => {
  way = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  bg?.unload();
  bg = null;
});

/** Its frames load what the way check asks them to. */
function pagesAnswer() {
  bg.chrome.tabs.connect = (tabId, {frameId}) => {
    const port = {
      postMessage: () => {
        const url = 'https://way-check.faststream.invalid/';
        if (way !== undefined) bg.chrome.webRequest.onBeforeRequest.listeners.forEach((listener) => listener({url, tabId, frameId, type: 'image', requestId: 'way', proxyInfo: way}));
      },
      disconnect: vi.fn(),
      onMessage: {addListener: () => {}},
      onDisconnect: {addListener: () => {}},
    };
    return port;
  };
}

/** The page with its stream, and the player in its frame 5. */
async function watching(setup = {}) {
  bg = await loadBackground({tabs: [{id: 1, url: PAGE}], ...setup});
  pagesAnswer();
  await bg.navigated(1, PAGE);
  await bg.frameAdded(1, 0, PAGE, 'page-1');
  await bg.request({tabId: 1, url: LINK, proxyInfo: way});
  await bg.message({type: 'PLAYER_LOADED', url: PLAYER, parentFrameId: 0}, {tabId: 1, frameId: 5});
}

const status = () => bg.message({type: 'VPN_STATUS', url: LINK}, FROM_PLAYER);
const reload = (extra = {}) => bg.message({type: 'RELOAD_PAGE', byItself: true, continuationOptions: RESUME, ...extra}, FROM_PLAYER);

describe('the player asking how its stream comes', () => {
  it('is told when the VPN went on or off since, by an idle page too', async () => {
    await watching();
    expect(await status()).toMatchObject({proxied: false, moved: false, sure: true});
    way = VPN;
    expect(await status()).toMatchObject({proxied: true, vpn: true, moved: true, sure: true});
    way = null;
    expect(await status()).toMatchObject({proxied: false, moved: false, sure: true});
  });

  it('cancels the page\'s request for its way: it leaves Firefox for nowhere', async () => {
    await watching();
    const answers = bg.chrome.webRequest.onBeforeRequest.listeners.map((listener) => listener({url: 'https://way-check.faststream.invalid/', tabId: 1, frameId: 0, type: 'image', requestId: 'way', proxyInfo: null}));
    expect(answers).toContainEqual({cancel: true});
  });
});

describe('a new link after the switch', () => {
  it('is asked for the way the page goes now', async () => {
    let throughVpn;
    await watching({fetch: async (url) => {
      const {VpnMirror} = await import('../../chrome/background/background.mjs');
      throughVpn = !!VpnMirror.proxyFor({url, tabId: -1, originUrl: 'moz-extension://bg-test/background.html'});
      return url === PAGE ? new Response(`<script>var file = "${FRESH}";</script>`, {status: 200, headers: {'Content-Type': 'text/html'}}) : response('', 404);
    }});
    way = VPN;
    expect(await bg.message({type: 'REQUEST_FRESH_LINK', url: LINK}, FROM_PLAYER)).toBe(FRESH);
    expect(throughVpn).toBe(true);
    way = null;
    expect(await bg.message({type: 'REQUEST_FRESH_LINK', url: LINK}, FROM_PLAYER)).toBe(FRESH);
    expect(throughVpn).toBe(false);
  });
});

describe('loading the page again for the player', () => {
  it('gives the next page\'s player the video\'s place', async () => {
    await watching();
    expect(await reload()).toBe(true);
    expect(bg.reloaded).toEqual([1]);
    const {Tabs} = await import('../../chrome/background/background.mjs');
    expect(Tabs.getTabOrCreate(1).continuationOptions).toEqual(RESUME);
  });

  it('does it by itself once in a while only, and for a click always', async () => {
    await watching();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000_000_000);
    expect(await reload()).toBe(true);
    now.mockReturnValue(1_000_000_000_000 + 5000);
    expect(await reload()).toBe(false);
    expect(bg.reloaded).toEqual([1]);
    expect(await reload({byItself: false})).toBe(true);
    now.mockReturnValue(1_000_000_000_000 + 16000);
    expect(await reload()).toBe(true);
    expect(bg.reloaded).toEqual([1, 1, 1]);
  });

  it('leaves it to a click with another player in the tab, which may play or save its video', async () => {
    await watching();
    await bg.frameAdded(1, 7, 'https://embed.test/e/2', 'page-2');
    await bg.message({type: 'PLAYER_LOADED', url: 'moz-extension://bg-test/player/index.html?opener=page-2', parentFrameId: 7}, {tabId: 1, frameId: 8});
    expect(await reload()).toBe(false);
    expect(bg.reloaded).toEqual([]);
    expect(await reload({byItself: false})).toBe(true);
    expect(bg.reloaded).toEqual([1]);
  });

  it('knows the other player after the event page was started again, too', async () => {
    const session = {};
    await watching({session});
    await bg.frameAdded(1, 7, 'https://embed.test/e/2', 'page-2');
    await bg.message({type: 'PLAYER_LOADED', url: 'moz-extension://bg-test/player/index.html?opener=page-2', parentFrameId: 7}, {tabId: 1, frameId: 8});
    bg.unload();
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}], session});
    expect(await reload()).toBe(false);
    expect(bg.reloaded).toEqual([]);
    // The other one closed: this one is alone.
    await bg.message({type: 'FRAME_REMOVED'}, {tabId: 1, frameId: 8, url: PLAYER});
    expect(await reload()).toBe(true);
  });

  /** The event page gone, the next thing that happens wakes one that reads the tabs' kept state slowly. */
  async function wakeSlowly(session) {
    bg.unload();
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}], session, beforeImport: (chrome) => {
      const get = chrome.storage.session.get;
      chrome.storage.session.get = (keys) => new Promise((resolve) => setTimeout(() => resolve(get(keys)), keys === null ? 50 : 0));
    }});
    pagesAnswer();
  }

  it.each([
    ['says so itself', {type: 'FRAME_REMOVED'}, {tabId: 1, frameId: 8, url: PLAYER}],
    ['is taken out by its page', {type: 'FRAME_REMOVED', frameId: 8}, {tabId: 1, frameId: 7, url: 'https://embed.test/e/2'}],
  ])('forgets the other player whose end woke the event page: it %s', async (_, message, sender) => {
    const session = {};
    await watching({session});
    await bg.frameAdded(1, 7, 'https://embed.test/e/2', 'page-2');
    await bg.message({type: 'PLAYER_LOADED', url: 'moz-extension://bg-test/player/index.html?opener=page-2', parentFrameId: 7}, {tabId: 1, frameId: 8});
    await wakeSlowly(session);
    await bg.message(message, sender);
    await bg.wait(100);
    expect(await reload()).toBe(true);
  });

  it('tells a player how its stream comes only once it knows the tab\'s players: it may ask for the reload next', async () => {
    const session = {};
    await watching({session});
    await wakeSlowly(session);
    const {Tabs} = await import('../../chrome/background/background.mjs');
    let players;
    const answer = bg.message({type: 'VPN_STATUS', url: LINK}, {...FROM_PLAYER, onAnswer: () => {
      players = Object.keys(Tabs.getTabOrCreate(1).playerPageFrames);
    }});
    await bg.wait(100);
    await answer;
    expect(players).toEqual(['5']);
  });

  it('leaves the user\'s next page alone: the one that asked went while the event page woke', async () => {
    const session = {};
    await watching({session});
    await wakeSlowly(session);
    const answer = reload();
    await bg.message({type: 'FRAME_REMOVED'}, FROM_PLAYER);
    await bg.wait(100);
    expect(await answer).toBe(false);
    expect(bg.reloaded).toEqual([]);
    const {Tabs} = await import('../../chrome/background/background.mjs');
    expect(Tabs.getTabOrCreate(1).continuationOptions).toBeNull();
  });

  it('takes the request from its own pages only', async () => {
    await watching();
    await bg.message({type: 'RELOAD_PAGE'}, {tabId: 1, frameId: 0, url: PAGE});
    expect(bg.reloaded).toEqual([]);
  });

  it('works for a click long after, which wakes the event page', async () => {
    const session = {};
    await watching({session});
    await wakeSlowly(session);
    const answer = reload({byItself: false});
    // At once: nothing comes between the click and the reload.
    expect(bg.reloaded).toEqual([1]);
    await bg.wait(100);
    expect(await answer).toBe(true);
    const {Tabs} = await import('../../chrome/background/background.mjs');
    expect(Tabs.getTabOrCreate(1).continuationOptions).toEqual(RESUME);
  });
});
