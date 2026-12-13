import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {VpnProxyMirror} from '../../chrome/background/VpnProxyMirror.mjs';

// Firefox VPN proxies a page's requests and leaves FastStream's out (VpnProxyMirror.mjs).
// The proxyInfo below has the shape webRequest reported for an https proxy in Firefox 157.

const ORIGIN = 'moz-extension://f45ea7c1-3b2d-4a19-9c6e-8d5b0f2a7e34/';
const PLAYER = ORIGIN + 'player/index.html';
const PAGE = 'https://video.example/watch/1';
const CDN = 'https://cdn.example/hls/master.m3u8?t=abc&i=63.245';

const vpn = (token = 'Bearer one', isolation = 'iso1') => ({
  type: 'https',
  host: 'muc139.m1.fastly-masque.net',
  port: 2499,
  proxyAuthorizationHeader: token,
  connectionIsolationKey: isolation,
  failoverTimeout: 10,
  proxyDNS: false,
  username: '',
});

function setup({permitted = true} = {}) {
  const api = {
    onRequest: {
      addListener: vi.fn(),
      removeListener: vi.fn(),
    },
  };
  const mirror = new VpnProxyMirror({origin: ORIGIN, getProxyApi: () => api});
  mirror.setPermitted(permitted);
  // The listener as last registered, and its filter.
  const current = () => {
    const calls = api.onRequest.addListener.mock.calls;
    const removed = new Set(api.onRequest.removeListener.mock.calls.map((c) => c[0]));
    const live = calls.filter((c) => !removed.has(c[0]));
    return live.length ? {listener: live[live.length - 1][0], urls: live[live.length - 1][1].urls} : null;
  };
  return {api, mirror, current};
}

const pageRequest = (url, proxyInfo, extra = {}) => ({
  url,
  tabId: 3,
  frameId: 0,
  type: 'xmlhttprequest',
  incognito: false,
  originUrl: PAGE,
  documentUrl: PAGE,
  proxyInfo,
  ...extra,
});
const ownRequest = (url, extra = {}) => ({
  url,
  tabId: 3,
  incognito: false,
  originUrl: PLAYER,
  documentUrl: PLAYER,
  ...extra,
});

describe('VpnProxyMirror', () => {
  it('sends FastStream\'s requests to a stream\'s host the way the page\'s went', () => {
    const {mirror, current} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteRequest(pageRequest(CDN, vpn()));
    mirror.noteSource(pageRequest(CDN, vpn()));

    const live = current();
    expect(live.urls).toEqual(['*://cdn.example/*']);
    expect(live.listener(ownRequest(CDN))).toEqual({
      type: 'https',
      host: 'muc139.m1.fastly-masque.net',
      port: 2499,
      proxyAuthorizationHeader: 'Bearer one',
      connectionIsolationKey: 'iso1',
      failoverTimeout: 10,
    });
    // The background's own length reads (no tab) go the same way.
    expect(live.listener(ownRequest(CDN, {tabId: -1, originUrl: ORIGIN + 'background.html'})).host)
        .toBe('muc139.m1.fastly-masque.net');
    // The page's own requests are left to the VPN.
    expect(live.listener(pageRequest(CDN, null))).toBeUndefined();
  });

  it('keeps mirroring the other hosts when Firefox refuses one host\'s pattern', () => {
    // One listener for every host, and a refused pattern made
    // addListener throw for all of them.
    const {api, mirror} = setup();
    api.onRequest.addListener.mockImplementation((listener, {urls}) => {
      if (urls.includes('*://[::1]/*')) throw new Error('Invalid url pattern: *://[::1]/*');
    });
    mirror.noteSource(pageRequest(CDN, vpn()));
    mirror.noteSource(pageRequest('https://[::1]/hls/master.m3u8', vpn()));
    const calls = api.onRequest.addListener.mock.calls;
    const removed = new Set(api.onRequest.removeListener.mock.calls.map((c) => c[0]));
    const live = calls.filter((c) => !removed.has(c[0]) && !c[1].urls.includes('*://[::1]/*'));
    expect(live.map((c) => c[1].urls)).toEqual([['*://cdn.example/*']]);
    expect(live[0][0](ownRequest(CDN))).toMatchObject({host: 'muc139.m1.fastly-masque.net'});
    // Nothing tried again on the next request: the hosts did not change.
    const before = calls.length;
    mirror.noteRequest(pageRequest(CDN, vpn('Bearer two')));
    expect(calls.length).toBe(before);
  });

  it('uses the newest token any page request through that proxy carried', () => {
    const {mirror, current} = setup();
    mirror.noteSource(pageRequest(CDN, vpn('Bearer one', 'iso1')));
    mirror.noteRequest(pageRequest('https://fonts.example/a.woff2', vpn('Bearer two', 'iso2')));
    expect(current().listener(ownRequest(CDN))).toMatchObject({
      proxyAuthorizationHeader: 'Bearer two',
      connectionIsolationKey: 'iso2',
    });
  });

  it('adds only hosts FastStream fetches, not every host the page asks', () => {
    const {api, mirror} = setup();
    for (let i = 0; i < 50; i++) {
      mirror.noteRequest(pageRequest(`https://ads${i}.example/x.js`, vpn()));
    }
    expect(api.onRequest.addListener).not.toHaveBeenCalled();
    mirror.noteSource(pageRequest(CDN, vpn()));
    mirror.noteRequest(pageRequest(CDN, vpn()));
    mirror.noteRequest(pageRequest(CDN, vpn('Bearer two')));
    // One listener, for the one host; the token's change rebuilt nothing.
    expect(api.onRequest.addListener).toHaveBeenCalledTimes(1);
  });

  it('goes direct again once the page, loaded again without the VPN, reaches the host directly', () => {
    const {mirror, current} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN, vpn()));
    expect(current()).not.toBeNull();
    // The VPN turned off (or off for this site), and the page loaded again: its own loads
    // go direct, then its request for the stream.
    mirror.noteRequest(pageRequest('https://video.example/app.js', null, {type: 'script'}));
    expect(mirror.tabs.has(3)).toBe(false);
    mirror.noteRequest(pageRequest(CDN, null));
    expect(current()).toBeNull();
    expect(mirror.proxyFor(ownRequest(CDN))).toBeUndefined();
    expect(mirror.status(CDN, false, 3)).toEqual({proxied: false, vpn: false, copyable: false, permitted: true});
  });

  it('keeps the host for a direct fetch in a page still on the VPN (a content script\'s captions)', () => {
    const {mirror} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN, vpn()));
    mirror.noteRequest(pageRequest('https://cdn.example/subs/en.vtt', null));
    expect(mirror.tabs.has(3)).toBe(true);
    expect(mirror.proxyFor(ownRequest(CDN))).toBeDefined();
  });

  it('keeps the tab on the VPN when a frame of a site left out of it loads its parts directly', () => {
    const {mirror} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteRequest(pageRequest('https://widget.example/w.js', null, {type: 'script', frameId: 12}));
    expect(mirror.tabs.has(3)).toBe(true);
  });

  it('keeps no host from a request outside any tab', () => {
    const {mirror, current} = setup();
    mirror.noteSource(pageRequest(CDN, vpn(), {tabId: -1}));
    expect(mirror.hosts.size).toBe(0);
    expect(current()).toBeNull();
  });

  it('keeps the host when another tab\'s site, left out of the VPN, reaches it directly', () => {
    const {mirror} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN, vpn()));
    const other = {tabId: 7, originUrl: 'https://other.example/', documentUrl: 'https://other.example/'};
    mirror.noteRequest(pageRequest('https://other.example/', null, {...other, type: 'main_frame'}));
    mirror.noteRequest(pageRequest(CDN, null, other));
    expect(mirror.proxyFor(ownRequest(CDN))).toBeDefined();
  });

  it('forgets a closed tab\'s hosts', () => {
    const {mirror, current} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN, vpn()));
    mirror.forgetTab(3);
    expect(current()).toBeNull();
    expect(mirror.status(CDN, false, 3).proxied).toBe(false);
  });

  // The tab's proxy is a guess for a host the page was not seen asking. A proxy of the
  // network settings or a PAC file applies to FastStream's own requests by itself, chosen
  // per host: the page's sent FastStream's request to a host the PAC file routes directly
  // (an intranet CDN) through a proxy that could not reach it. A host the page itself
  // reached through such a proxy still goes that way (the e2e's VPN stand-in has no token).
  it('guesses the tab\'s proxy only for Firefox VPN (a token), and copies a host\'s own either way', () => {
    const {mirror, current} = setup();
    const pac = {type: 'http', host: 'proxy.corp', port: 3128};
    mirror.noteRequest(pageRequest(PAGE, pac, {type: 'main_frame'}));
    const intranet = 'http://intranet.corp/hls/master.m3u8';
    mirror.noteRequest(ownRequest(intranet));
    expect(current()).toBeNull();
    expect(mirror.status(intranet, false, 3).proxied).toBe(false);

    mirror.noteSource(pageRequest(CDN, pac));
    expect(current().urls).toEqual(['*://cdn.example/*']);
    expect(current().listener(ownRequest(CDN)).host).toBe('proxy.corp');
    // Not Firefox VPN: the player's page route stays open without the permission (VpnPrompt).
    expect(mirror.status(CDN, false, 3)).toMatchObject({proxied: true, vpn: false});
  });

  // A host is one entry for all tabs: another tab's page (its site left out of the VPN) reaching
  // it through a PAC file's proxy must not open this tab's page route (DeepSeek's review).
  it('tells a tab Firefox VPN carries it by the tab\'s own way, whatever another tab\'s proxy for the host', () => {
    const {mirror} = setup({permitted: false});
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN, vpn()));
    mirror.noteRequest(pageRequest(CDN, {type: 'http', host: 'proxy.corp', port: 3128}, {tabId: 4}));
    expect(mirror.status(CDN, false, 3)).toMatchObject({proxied: true, vpn: true, permitted: false});
    expect(mirror.status(CDN, false, 4)).toMatchObject({vpn: false});
  });

  it('forgets a tab\'s VPN once its page goes through a proxy without a token', () => {
    const {mirror, current} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteRequest(pageRequest('https://other.example/', {type: 'http', host: 'proxy.corp', port: 3128},
        {type: 'main_frame'}));
    mirror.noteRequest(ownRequest('https://seg.example/seg-1.ts'));
    expect(current()).toBeNull();
  });

  it('follows the tab\'s proxy from the next request to a host the page was not seen asking', () => {
    const {mirror, current} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    const segment = 'https://seg.example/seg-1.ts';
    // The proxy is picked before webRequest hears of the request: this one went direct.
    mirror.noteRequest(ownRequest(segment));
    expect(current().urls).toEqual(['*://seg.example/*']);
    expect(current().listener(ownRequest(segment)).host).toBe('muc139.m1.fastly-masque.net');
    // Not for a request outside any tab, nor in a tab whose page goes direct.
    mirror.noteRequest(ownRequest('https://other.example/x', {tabId: -1}));
    mirror.noteRequest(ownRequest('https://third.example/x', {tabId: 9}));
    expect(current().urls).toEqual(['*://seg.example/*']);
  });

  it('listens only with the permission, and from the moment it is given', () => {
    const {api, mirror, current} = setup({permitted: false});
    mirror.noteSource(pageRequest(CDN, vpn()));
    expect(api.onRequest.addListener).not.toHaveBeenCalled();
    expect(mirror.status(CDN, false, 3)).toEqual({proxied: true, vpn: true, copyable: true, permitted: false});
    mirror.setPermitted(true);
    expect(current().urls).toEqual(['*://cdn.example/*']);
    mirror.setPermitted(false);
    expect(current()).toBeNull();
  });

  it('does not copy a proxy whose settings webRequest does not give in full', () => {
    const {mirror, current} = setup();
    // MASQUE needs its URI template, which webRequest does not report.
    mirror.noteRequest(pageRequest(PAGE, {...vpn(), type: 'masque'}, {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN, {...vpn(), type: 'masque'}));
    expect(mirror.status(CDN, false, 3)).toEqual({proxied: true, vpn: true, copyable: false, permitted: true});
    expect(mirror.proxyFor(ownRequest(CDN))).toBeUndefined();
    // Nor is its host listened for: its requests would wait on the background for nothing.
    expect(current()).toBeNull();
  });

  it('listens for a host once its proxy becomes one it can copy, and not after it stops being one', () => {
    const {mirror, current} = setup();
    mirror.noteSource(pageRequest(CDN, {...vpn(), type: 'masque'}));
    expect(current()).toBeNull();
    mirror.noteRequest(pageRequest(CDN, vpn()));
    expect(current().urls).toEqual(['*://cdn.example/*']);
    mirror.noteRequest(pageRequest(CDN, {...vpn(), type: 'masque'}));
    expect(current()).toBeNull();
    mirror.noteSource(pageRequest(CDN, vpn()));
    expect(current().urls).toEqual(['*://cdn.example/*']);
  });

  it('keeps private windows apart', () => {
    const {mirror} = setup();
    mirror.noteSource(pageRequest(CDN, vpn(), {incognito: true}));
    expect(mirror.proxyFor(ownRequest(CDN, {incognito: true}))).toBeDefined();
    expect(mirror.proxyFor(ownRequest(CDN, {incognito: false, tabId: 4}))).toBeUndefined();
  });

  it('tells a stream that came through Firefox VPN (a bearer token) from one through another proxy', () => {
    const {mirror} = setup();
    mirror.noteSource(pageRequest(CDN, vpn()));
    expect(mirror.throughBrowserVpn(CDN)).toBe(true);
    // A proxy set in Firefox's network settings carries no token: mpv may use one too.
    mirror.noteSource(pageRequest('https://other.example/a.m3u8', {type: 'http', host: 'proxy.lan', port: 3128}));
    expect(mirror.throughBrowserVpn('https://other.example/a.m3u8')).toBe(false);
    expect(mirror.throughBrowserVpn('https://direct.example/a.m3u8')).toBe(false);
    // Firefox VPN may carry private windows only: a host seen through it there does not
    // count for a normal window's stream; a tab that is gone, either does.
    mirror.noteSource(pageRequest('https://private.example/a.m3u8', vpn(), {incognito: true}));
    expect(mirror.throughBrowserVpn('https://private.example/a.m3u8', true)).toBe(true);
    expect(mirror.throughBrowserVpn('https://private.example/a.m3u8', false)).toBe(false);
    expect(mirror.throughBrowserVpn('https://private.example/a.m3u8')).toBe(true);
  });

  it('goes by the tab\'s own frame for a host another tab reached through Firefox VPN', () => {
    const {mirror} = setup();
    mirror.noteSource(pageRequest(CDN, vpn()));
    mirror.noteSource(pageRequest(CDN, null, {tabId: 4}));
    expect(mirror.throughBrowserVpn(CDN, false, 4)).toBe(false);
    expect(mirror.throughBrowserVpn(CDN, false, 3)).toBe(true);
  });

  it('marks the tab only from its top frame\'s requests', () => {
    const {mirror} = setup();
    mirror.noteRequest(pageRequest('https://embed.example/player', vpn(), {type: 'sub_frame', frameId: 5}));
    expect(mirror.tabs.has(3)).toBe(false);
    // The top frame's own requests mark it, not only its load.
    mirror.noteRequest(pageRequest('https://video.example/api', vpn(), {type: 'xmlhttprequest', frameId: 0}));
    expect(mirror.tabs.has(3)).toBe(true);
  });

  it('lets the hosts behind a proxy it cannot copy go first when the list is full', () => {
    const {mirror} = setup();
    mirror.noteSource(pageRequest('https://keep.example/a.m3u8', vpn()));
    for (let i = 0; i < 199; i++) {
      mirror.noteSource(pageRequest(`https://m${i}.example/a.m3u8`, {...vpn(), type: 'masque'}));
    }
    mirror.noteSource(pageRequest('https://new.example/a.m3u8', vpn()));
    expect(mirror.hosts.size).toBe(200);
    expect(mirror.proxyFor(ownRequest('https://keep.example/a.m3u8'))).toBeDefined();
    expect(mirror.proxyFor(ownRequest('https://new.example/a.m3u8'))).toBeDefined();
  });

  it('remembers a bounded number of hosts', () => {
    const {mirror} = setup();
    for (let i = 0; i < 250; i++) {
      mirror.noteSource(pageRequest(`https://cdn${i}.example/a.m3u8`, vpn()));
    }
    expect(mirror.hosts.size).toBe(200);
    // The background's own requests, of no tab, know a host only by this list.
    const ofBackground = (url) => ownRequest(url, {tabId: -1, originUrl: ORIGIN + 'background.html'});
    expect(mirror.proxyFor(ofBackground('https://cdn0.example/a.m3u8'))).toBeUndefined();
    expect(mirror.proxyFor(ofBackground('https://cdn249.example/a.m3u8'))).toBeDefined();
  });

  it('adds a source\'s host for the player that asks about it in a tab that goes through the VPN', () => {
    const {mirror, current} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    expect(mirror.status(CDN, false, 3)).toEqual({proxied: true, vpn: true, copyable: true, permitted: true});
    expect(current().urls).toEqual(['*://cdn.example/*']);
  });
});

// Firefox 161's site rules: a frame's own loads go the way its site's rule says, its document
// load the way its embedder's does (IPPChannelFilter: the loading principal decides).
describe('VpnProxyMirror, a video in a frame whose site goes another way than the page', () => {
  const EMBED = 'https://embed.example/e/123';
  const inFrame = (url, proxyInfo, extra = {}) =>
    pageRequest(url, proxyInfo, {frameId: 5, originUrl: EMBED, documentUrl: EMBED, ...extra});
  const fromPlayer = (url) => ownRequest(url, {frameId: 9, parentFrameId: 5});
  const SEGMENT = 'https://seg.example/seg-1.ts';

  it('goes direct as the frame did, though the page uses the VPN (only the page\'s site included)', () => {
    const {mirror, current} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteRequest(pageRequest(EMBED, vpn(), {type: 'sub_frame', frameId: 5}));
    mirror.noteRequest(inFrame('https://embed.example/player.js', null, {type: 'script'}));
    mirror.noteRequest(inFrame(CDN, null));
    mirror.noteSource(inFrame(CDN, null));
    // The frame's document again: the page's load, through the VPN; not the frame's way.
    mirror.noteRequest(pageRequest('https://embed.example/e/123?autoplay=1', vpn(), {type: 'sub_frame', frameId: 5}));

    expect(mirror.status(CDN, false, 3)).toEqual({proxied: false, vpn: false, copyable: false, permitted: true});
    mirror.noteRequest(fromPlayer(CDN));
    mirror.noteRequest(fromPlayer(SEGMENT));
    expect(current()).toBeNull();
    expect(mirror.proxyFor(fromPlayer(CDN))).toBeUndefined();
    expect(mirror.throughBrowserVpn(CDN, false)).toBe(false);
  });

  it('follows the frame through the VPN, though the page goes direct (only the player\'s site included)', () => {
    const {mirror, current} = setup();
    mirror.noteRequest(pageRequest(PAGE, null, {type: 'main_frame'}));
    mirror.noteRequest(pageRequest(EMBED, null, {type: 'sub_frame', frameId: 5}));
    mirror.noteRequest(inFrame('https://embed.example/player.js', vpn(), {type: 'script'}));
    mirror.noteRequest(inFrame(CDN, vpn()));
    mirror.noteSource(inFrame(CDN, vpn()));
    mirror.noteRequest(pageRequest('https://video.example/app.js', null, {type: 'script'}));

    expect(mirror.status(CDN, false, 3)).toEqual({proxied: true, vpn: true, copyable: true, permitted: true});
    // Segments on a host the page's player never reached go the frame's way too.
    mirror.noteRequest(fromPlayer(SEGMENT));
    expect(current().urls).toEqual(['*://cdn.example/*', '*://seg.example/*']);
    expect(mirror.proxyFor(fromPlayer(SEGMENT))?.host).toBe('muc139.m1.fastly-masque.net');
  });

  it('follows the frame\'s own loads from then on, not a direct fetch a content script may have made', () => {
    const {mirror} = setup();
    mirror.noteRequest(pageRequest(PAGE, null, {type: 'main_frame'}));
    mirror.noteSource(inFrame(CDN, vpn()));
    expect(mirror.status(SEGMENT, false, 3).proxied).toBe(true);
    mirror.noteRequest(inFrame('https://subs.example/en.vtt', null));
    mirror.noteRequest(pageRequest('https://embed.example/e/456', null, {type: 'sub_frame', frameId: 5}));
    expect(mirror.status('https://seg2.example/seg-1.ts', false, 3).proxied).toBe(true);
    // The VPN turned off for the frame's site.
    mirror.noteRequest(inFrame('https://embed.example/poster.jpg', null, {type: 'image'}));
    expect(mirror.status('https://seg3.example/seg-1.ts', false, 3).proxied).toBe(false);
    mirror.noteRequest(inFrame('https://embed.example/stats', vpn('Bearer two', 'iso2')));
    expect(mirror.proxyOf('seg4.example', false, 3)?.proxyAuthorizationHeader).toBe('Bearer two');
  });

  it('starts over with the tab\'s next page', () => {
    const {mirror} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteSource(inFrame(CDN, null));
    expect(mirror.status(CDN, false, 3).proxied).toBe(false);
    mirror.noteRequest(pageRequest('https://video.example/watch/2', vpn(), {type: 'main_frame'}));
    expect(mirror.status(SEGMENT, false, 3).proxied).toBe(true);
  });

  it('takes no way from a subtitle file: a content script\'s fetch of it goes direct by itself', () => {
    const {mirror} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN, vpn()));
    mirror.noteSource(pageRequest('https://subs.example/en.vtt', null), {stream: false});
    expect(mirror.status(SEGMENT, false, 3).proxied).toBe(true);
  });

  it('keeps each frame\'s way when a newer stream comes from a frame that goes the other way', () => {
    const {mirror, current} = setup();
    const CDN1 = 'https://cdn1.example/a/master.m3u8';
    const CDN2 = 'https://cdn2.example/b/master.m3u8';
    mirror.noteRequest(pageRequest(PAGE, null, {type: 'main_frame'}));
    mirror.noteSource(inFrame(CDN1, null));
    mirror.noteSource(inFrame(CDN2, vpn(), {frameId: 7}));
    // The first video's player (in frame 5) and its stream stay direct.
    expect(mirror.status(CDN1, false, 3).proxied).toBe(false);
    mirror.noteRequest(ownRequest(CDN1, {frameId: 9, parentFrameId: 5}));
    mirror.noteRequest(ownRequest('https://seg1.example/1.ts', {frameId: 9, parentFrameId: 5}));
    expect(current().urls).toEqual(['*://cdn2.example/*']);
    // The second video's player (in frame 7) follows its frame through the VPN.
    mirror.noteRequest(ownRequest('https://seg2.example/1.ts', {frameId: 11, parentFrameId: 7}));
    expect(current().urls).toEqual(['*://cdn2.example/*', '*://seg2.example/*']);
  });

  it('keeps the video\'s way when an advert\'s frame then loads a video directly', () => {
    const {mirror} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN, vpn()));
    mirror.noteSource(pageRequest('https://ads.example/spot.mp4', null, {frameId: 8, type: 'media'}));
    expect(mirror.status(CDN, false, 3).proxied).toBe(true);
    mirror.noteRequest(ownRequest(SEGMENT, {frameId: 9, parentFrameId: 0}));
    expect(mirror.proxyFor(ownRequest(SEGMENT))?.host).toBe('muc139.m1.fastly-masque.net');
  });

  it('keeps a host the player follows its frame to, when another frame of the page then fetches it directly', () => {
    const {mirror} = setup();
    mirror.noteRequest(pageRequest(PAGE, null, {type: 'main_frame'}));
    mirror.noteSource(inFrame(CDN, vpn()));
    mirror.noteSource(pageRequest('https://ads.example/spot.mp4', null, {frameId: 8, type: 'media'}));
    mirror.noteRequest(ownRequest(SEGMENT, {frameId: 9, parentFrameId: 5}));
    expect(mirror.proxyFor(ownRequest(SEGMENT))?.host).toBe('muc139.m1.fastly-masque.net');
    // A content script's fetch of a segment the player could not load, in the top frame, which no stream came from.
    mirror.noteRequest(pageRequest(SEGMENT, null));
    expect(mirror.proxyFor(ownRequest(SEGMENT))?.host).toBe('muc139.m1.fastly-masque.net');
  });

  it('remembers a bounded number of a page\'s stream frames, the newest always', () => {
    const {mirror} = setup();
    for (let i = 1; i <= 40; i++) mirror.noteSource(inFrame(`https://cdn${i}.example/a.m3u8`, i === 40 ? vpn() : null, {frameId: i}));
    const tab = mirror.sources.get(3);
    expect(tab.ways.size).toBe(32);
    expect(tab.hosts.size).toBe(32);
    expect(mirror.status(SEGMENT, false, 3).proxied).toBe(true);
  });
});

// Every proxy ever seen stayed for the event page's life: a VPN's servers change, and the map
// only grew. Only those no host and no tab names any more go, and never the one just seen.
describe('VpnProxyMirror, the proxies it remembers', () => {
  it('lets go of proxies nothing names, keeping the ones in use and the newest', () => {
    const {mirror, current} = setup();
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteRequest(pageRequest(CDN, vpn()));
    mirror.noteSource(pageRequest(CDN, vpn()));
    // 450 other servers, each seen once by a request of another tab's page that left no host.
    for (let i = 0; i < 450; i++) {
      mirror.noteRequest(pageRequest(`https://other${i}.example/`, {...vpn(), host: `srv${i}.vpn.example`},
          {tabId: 100 + i, type: 'image', frameId: 1}));
    }
    expect(mirror.proxies.size).toBeLessThanOrEqual(450);
    // The stream's host still goes the page's way.
    expect(current().listener(ownRequest(CDN)).host).toBe('muc139.m1.fastly-masque.net');
    // The newest proxy is kept for the call that just saw it.
    expect(mirror.proxies.has(mirror.rememberProxy({...vpn(), host: 'newest.vpn.example'}))).toBe(true);
  });

  it('keeps the proxy a stream\'s frame goes through, though no host names it', () => {
    const {mirror} = setup();
    mirror.noteSource(pageRequest(CDN, null, {tabId: 7, frameId: 5}));
    mirror.noteRequest(pageRequest('https://embed.example/a.js', {...vpn(), host: 'frame.vpn.example'},
        {tabId: 7, frameId: 5, type: 'script'}));
    for (let i = 0; i < 450; i++) {
      mirror.noteRequest(pageRequest(`https://other${i}.example/`, {...vpn(), host: `srv${i}.vpn.example`},
          {tabId: 100 + i, type: 'image', frameId: 1}));
    }
    expect(mirror.proxyOf('seg.example', false, 7)?.host).toBe('frame.vpn.example');
  });
});

describe('VpnProxyMirror, Firefox VPN refusing FastStream (paused at its data limit, #950)', () => {
  const SEGMENT = 'https://cdn.example/hls/seg-1.ts';
  const HTTP_SEGMENT = 'http://cdn.example/hls/seg-1.ts';
  /** A page whose stream came through the VPN, and the player's first request following it. */
  function watching() {
    const parts = setup();
    parts.mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    parts.mirror.noteRequest(pageRequest(CDN, vpn()));
    parts.mirror.noteSource(pageRequest(CDN, vpn()));
    expect(parts.current().listener(ownRequest(SEGMENT))).toMatchObject({proxyAuthorizationHeader: 'Bearer one'});
    return parts;
  }
  const failed = (error = 'NS_ERROR_PROXY_UNAUTHORIZED', extra = {}) => ownRequest(SEGMENT, {proxyInfo: vpn(), error, ...extra});
  const follows = ({current}) => current()?.listener(ownRequest(SEGMENT)) !== undefined;

  it('keeps routes sharing a proxy after an HTTP 407 with the current token', () => {
    const {mirror, current} = watching();
    const other = 'https://other.example/stream.m3u8';
    mirror.noteSource(pageRequest(other, vpn(), {tabId: 4}));

    mirror.noteAnswer(ownRequest(HTTP_SEGMENT, {statusCode: 407, proxyInfo: vpn()}));
    expect(current()?.listener(ownRequest(HTTP_SEGMENT))).toMatchObject({proxyAuthorizationHeader: 'Bearer one'});
    expect(current()?.listener(ownRequest(other, {tabId: 4}))).toMatchObject({proxyAuthorizationHeader: 'Bearer one'});

    // A browser observation of the page using a direct route still updates that page's route.
    mirror.noteRequest(pageRequest(PAGE, null, {type: 'main_frame'}));
    mirror.noteRequest(pageRequest(HTTP_SEGMENT, null, {type: 'media'}));
    expect(current()?.listener(ownRequest(HTTP_SEGMENT))).toBeUndefined();
    expect(current()?.listener(ownRequest(other, {tabId: 4}))).toMatchObject({proxyAuthorizationHeader: 'Bearer one'});
  });

  it('drops it for the proxy\'s own refusals of a tunnel: 401, 403, 407', () => {
    for (const error of ['NS_ERROR_PROXY_UNAUTHORIZED', 'NS_ERROR_PROXY_FORBIDDEN', 'NS_ERROR_PROXY_AUTHENTICATION_FAILED']) {
      const parts = watching();
      parts.mirror.noteAnswer(failed(error));
      expect(follows(parts), error).toBe(false);
    }
  });

  it('keeps it when the proxy works and the site or the network failed', () => {
    const parts = watching();
    const {mirror} = parts;
    // Errors the proxy reports for the site (502, 504) or no answer at all.
    for (const error of [
      'NS_ERROR_PROXY_BAD_GATEWAY',
      'NS_ERROR_PROXY_GATEWAY_TIMEOUT',
      'NS_ERROR_PROXY_CONNECTION_REFUSED',
      'NS_ERROR_UNKNOWN_HOST',
      'NS_ERROR_NET_RESET',
    ]) {
      mirror.noteAnswer(failed(error));
    }
    // The site's refusal through the proxy: the proxy carried it.
    mirror.noteAnswer(ownRequest(SEGMENT, {statusCode: 403, proxyInfo: vpn()}));
    // The page's own refusal: Firefox's to handle.
    mirror.noteAnswer(failed(undefined, {originUrl: PAGE, documentUrl: PAGE}));
    expect(follows(parts)).toBe(true);
  });

  it('leaves a proxy without a token alone: one of the network settings asking to sign in', () => {
    const {mirror, current} = setup();
    const plain = {type: 'http', host: 'proxy.intranet', port: 3128};
    mirror.noteSource(pageRequest(CDN, plain));
    mirror.noteAnswer(ownRequest(SEGMENT, {statusCode: 407, proxyInfo: plain}));
    expect(current().listener(ownRequest(SEGMENT))).toMatchObject({host: 'proxy.intranet'});
  });

  it('keeps the page\'s newer token when a request that left with the older one is refused', () => {
    const parts = watching();
    parts.mirror.noteRequest(pageRequest(CDN, vpn('Bearer two')));
    parts.mirror.noteAnswer(failed());
    expect(parts.current().listener(ownRequest(SEGMENT))).toMatchObject({proxyAuthorizationHeader: 'Bearer two'});
  });

  it('does not take the refused token again while the page still shows it, and takes the next', () => {
    const parts = watching();
    parts.mirror.notePlayer(CDN, 3);
    parts.mirror.noteAnswer(failed());
    const shown = pageRequest('https://way-check.example/', vpn(), {type: 'image'});
    // Firefox tells every listener of it: the page's ordinary requests say the same.
    parts.mirror.noteWay(shown);
    parts.mirror.noteRequest(shown);
    expect(follows(parts)).toBe(false);
    expect(parts.mirror.proxyFor(ownRequest(SEGMENT))).toBeUndefined();
    // Nor is the page of a frame not seen asking taken for a direct one's now.
    const pages = [{url: PAGE, frameId: 0}, {url: 'https://embed.example/e/1', frameId: 5}];
    expect(parts.mirror.proxies.size).toBe(0);
    expect(parts.mirror.followPages(pages, CDN, 3, 0).pages).toEqual([PAGE]);
    parts.mirror.noteWay(pageRequest('https://way-check.example/', vpn('Bearer two'), {type: 'image'}));
    expect(parts.mirror.proxyFor(ownRequest(SEGMENT))).toMatchObject({proxyAuthorizationHeader: 'Bearer two'});
  });
});

// Firefox tells no extension of the switch: the page is asked for its way (VpnWay.mjs, noteWay).
describe('VpnProxyMirror, Firefox VPN switched under a video', () => {
  const SEGMENT = 'https://segments.example/1.ts';
  const way = (proxyInfo, extra = {}) => pageRequest('https://way-check.example/', proxyInfo, {type: 'image', ...extra});
  /** The page's stream, and its player, which names it. */
  function watching(proxyInfo, options) {
    const parts = setup(options);
    parts.mirror.noteRequest(pageRequest(PAGE, proxyInfo, {type: 'main_frame'}));
    parts.mirror.noteSource(pageRequest(CDN, proxyInfo));
    const player = parts.mirror.notePlayer(CDN, 3);
    return {...parts, player, moved: () => parts.mirror.hasMoved(CDN, player)};
  }
  const through = (mirror, url = SEGMENT, extra = {}) => mirror.proxyFor(ownRequest(url, extra)) !== undefined;

  it('follows the page off the VPN and onto it again, and tells that the link was made for the other way', () => {
    const {mirror, moved} = watching(vpn());
    expect(through(mirror, CDN)).toBe(true);
    expect(moved()).toBe(false);
    mirror.noteWay(way(null));
    expect(through(mirror, CDN)).toBe(false);
    expect(through(mirror)).toBe(false);
    expect(moved()).toBe(true);
    // The page asks for the old link again: it stays the one made through the VPN.
    mirror.noteSource(pageRequest(CDN, null));
    expect(moved()).toBe(true);
    mirror.noteWay(way(vpn('Bearer two')));
    expect(mirror.proxyFor(ownRequest(CDN))?.proxyAuthorizationHeader).toBe('Bearer two');
    expect(moved()).toBe(false);
  });

  it('takes a new token of the same VPN server for no switch', () => {
    const {mirror, moved} = watching(vpn());
    mirror.noteWay(way(vpn('Bearer two', 'iso2')));
    expect(mirror.proxyFor(ownRequest(SEGMENT))).toMatchObject({proxyAuthorizationHeader: 'Bearer two', connectionIsolationKey: 'iso2'});
    expect(moved()).toBe(false);
    mirror.noteWay(way({...vpn('Bearer two'), host: 'other.m1.fastly-masque.net'}));
    expect(moved()).toBe(true);
  });

  it('sends the background\'s requests, of no tab, the new way too', () => {
    const {mirror} = watching(null);
    const ofBackground = ownRequest(CDN, {tabId: -1, originUrl: ORIGIN + 'background.html'});
    expect(mirror.proxyFor(ofBackground)).toBeUndefined();
    mirror.noteWay(way(vpn()));
    expect(mirror.proxyFor(ofBackground)).toBeDefined();
    mirror.noteWay(way(null));
    expect(mirror.proxyFor(ofBackground)).toBeUndefined();
  });

  it('never follows without the permission: only a link made through the VPN is then stale', () => {
    const off = watching(null, {permitted: false});
    off.mirror.noteWay(way(vpn()));
    expect(off.api.onRequest.addListener).not.toHaveBeenCalled();
    expect(off.moved()).toBe(false);
    const on = watching(vpn(), {permitted: false});
    expect(on.moved()).toBe(false);
    on.mirror.noteWay(way(null));
    expect(on.moved()).toBe(true);
  });

  it('listens to all of the player\'s requests while its page is on the VPN: the first to a new host goes through it', () => {
    const {api, mirror} = watching(vpn());
    const filters = () => {
      const removed = new Set(api.onRequest.removeListener.mock.calls.map(([listener]) => listener));
      return api.onRequest.addListener.mock.calls.filter(([listener]) => !removed.has(listener)).map(([, filter]) => filter);
    };
    const players = {urls: ['<all_urls>'], tabId: 3, types: ['xmlhttprequest', 'media']};
    expect(filters()).toContainEqual(players);
    expect(through(mirror)).toBe(true);
    mirror.noteWay(way(null));
    expect(filters()).toEqual([]);
    mirror.noteWay(way(vpn()));
    expect(filters()).toContainEqual(players);
    mirror.forgetTab(3);
    expect(filters()).toEqual([]);
  });

  it('goes by the tab\'s own page, not by a host another tab reached through the VPN', () => {
    const {mirror} = watching(null);
    mirror.noteSource(pageRequest(SEGMENT, vpn(), {tabId: 4}));
    expect(through(mirror)).toBe(false);
    expect(mirror.status(SEGMENT, false, 3)).toMatchObject({proxied: false, vpn: false});
    expect(through(mirror, SEGMENT, {tabId: 4})).toBe(true);
    // And the switch of one tab (a site rule) leaves the other alone.
    mirror.noteWay(way(null, {tabId: 4}));
    expect(through(mirror, SEGMENT, {tabId: 4})).toBe(false);
    mirror.noteWay(way(vpn()));
    expect(through(mirror)).toBe(true);
    expect(through(mirror, SEGMENT, {tabId: 4})).toBe(false);
  });

  it('keeps no way of the page before the one loaded now', () => {
    const {mirror} = watching(vpn());
    expect(through(mirror)).toBe(true);
    mirror.noteRequest(pageRequest(PAGE, null, {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN, null));
    expect(through(mirror, CDN)).toBe(false);
    expect(through(mirror)).toBe(false);
  });

  it('knows a player in a tab of its own by its link, and goes its page\'s way', () => {
    const {mirror} = watching(vpn());
    const player = mirror.notePlayer(CDN, 9);
    expect(player).toEqual({home: 3, frameId: 0});
    expect(through(mirror, SEGMENT, {tabId: 9})).toBe(true);
    mirror.noteRequest(ownRequest(CDN, {tabId: 9}));
    mirror.noteWay(way(null));
    expect(mirror.hasMoved(CDN, player)).toBe(true);
    expect(through(mirror, SEGMENT, {tabId: 9})).toBe(false);
    // Nor do the background's own requests keep its host on the VPN.
    expect(through(mirror, CDN, {tabId: -1, originUrl: ORIGIN + 'background.html'})).toBe(false);
    // Its page closed: nothing tells any more.
    mirror.forgetTab(3);
    expect(mirror.hasMoved(CDN, player)).toBe(false);
    expect(mirror.notePlayer(CDN, 9)).toBeNull();
  });

  it('stays with the page a player in a tab of its own was found by, another tab playing the same video', () => {
    const {mirror} = watching(vpn());
    mirror.notePlayer(CDN, 9);
    mirror.noteSource(pageRequest(CDN, null, {tabId: 4}));
    expect(mirror.notePlayer(CDN, 9)).toEqual({home: 3, frameId: 0});
    mirror.forgetTab(3);
    expect(mirror.notePlayer(CDN, 9)).toEqual({home: 4, frameId: 0});
  });

  it('goes by the frame the player is in when two frames of the page have a video from one host', () => {
    const {mirror} = watching(vpn());
    const other = CDN + '&frame=6';
    mirror.noteSource(pageRequest(CDN, vpn(), {frameId: 5}));
    mirror.noteSource(pageRequest(other, null, {frameId: 6}));
    expect(mirror.notePlayer(CDN, 3, 5)).toEqual({home: 3, frameId: 5});
    expect(mirror.notePlayer(other, 3, 6)).toEqual({home: 3, frameId: 6});
    // Not for a player in a tab of its own: its frame is none of the page's.
    expect(mirror.notePlayer(other, 9, 0)).toEqual({home: 3, frameId: 6});
  });

  it('keeps no link itself, only what tells it again', () => {
    const {mirror} = watching(vpn());
    expect(JSON.stringify(mirror.state())).not.toContain('master.m3u8');
    expect(mirror.state().sources[0].links).toEqual([[expect.stringMatching(/^[0-9a-z]{6,11}$/), 'https://muc139.m1.fastly-masque.net:2499']]);
  });

  it('names no page for the user\'s own file, or a link no page has', () => {
    const {mirror} = watching(vpn());
    expect(mirror.notePlayer('blob:https://video.example/1', 3)).toBeNull();
    expect(mirror.notePlayer('https://unknown.example/v.mp4', 9)).toBeNull();
    expect(mirror.notePlayer(CDN, undefined)).toBeNull();
  });

  it('asks the page for a new link the way the stream goes now, and knows which way the new one is for', () => {
    const {mirror} = watching(null);
    const ofBackground = ownRequest(PAGE, {tabId: -1, originUrl: ORIGIN + 'background.html'});
    mirror.noteWay(way(vpn()));
    const {noteFresh} = mirror.followPages([{url: PAGE, frameId: 0}], CDN, 3);
    expect(mirror.proxyFor(ofBackground)).toBeDefined();
    const fresh = CDN + '&new=1';
    noteFresh(fresh);
    expect(mirror.hasMoved(fresh, {home: 3, frameId: 0})).toBe(false);
    mirror.noteWay(way(null));
    expect(mirror.hasMoved(fresh, {home: 3, frameId: 0})).toBe(true);
    mirror.followPages([{url: PAGE, frameId: 0}], CDN, 3);
    expect(mirror.proxyFor(ofBackground)).toBeUndefined();
  });

  it('asks for it directly though another tab of the site reached it through the VPN', () => {
    const {mirror} = watching(null);
    mirror.noteSource(pageRequest(CDN + '&tab=4', vpn(), {tabId: 4}));
    mirror.followPages([{url: PAGE, frameId: 0}], CDN + '&tab=4', 4);
    const ofBackground = ownRequest(PAGE, {tabId: -1, originUrl: ORIGIN + 'background.html'});
    expect(mirror.proxyFor(ofBackground)).toBeDefined();
    mirror.followPages([{url: PAGE, frameId: 0}], CDN, 3);
    expect(mirror.proxyFor(ofBackground)).toBeUndefined();
  });

  it('asks no page of a frame that goes another way: its site would see the address hidden from it', () => {
    const {mirror} = watching(null);
    const FRAME = 'https://embed.example/e/1';
    const pages = [{url: PAGE, frameId: 0}, {url: FRAME, frameId: 5}, {url: 'https://third.example/', frameId: 6}];
    const ofBackground = ownRequest(FRAME, {tabId: -1, originUrl: ORIGIN + 'background.html'});
    mirror.noteSource(pageRequest(CDN + '&frame=5', vpn(), {frameId: 5}));
    mirror.noteOwnRequest({tabId: 3, parentFrameId: 5}, 'embed.example');
    expect(mirror.proxyFor(ofBackground)).toBeDefined();
    // Nor that of a frame never seen asking (its stream told by the page, LOADED_MEDIA), but the player's own.
    expect(mirror.followPages(pages, CDN, 3, 0).pages).toEqual([PAGE]);
    expect(mirror.proxyFor(ofBackground)).toBeDefined();
    expect(mirror.followPages(pages, CDN + '&frame=5', 3, 5).pages).toEqual([FRAME]);
    expect(mirror.followPages(pages, CDN, 3, 6).pages).toContain('https://third.example/');
    // Without the permission nothing goes through the VPN, whatever the pages do.
    mirror.permitted = false;
    expect(mirror.followPages(pages, CDN, 3, 0).pages).toHaveLength(3);
  });

  it('asks every page while no Firefox VPN was seen', () => {
    const {mirror} = watching(null);
    const pages = [{url: PAGE, frameId: 0}, {url: 'https://embed.example/e/1', frameId: 5}];
    expect(mirror.followPages(pages, CDN, 3, 0).pages).toHaveLength(2);
  });

  it('notes a new link that comes after its page went for none of the next one\'s', () => {
    const {mirror} = watching(null);
    const {noteFresh} = mirror.followPages([{url: PAGE, frameId: 0}], CDN, 3);
    mirror.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    mirror.noteSource(pageRequest(CDN + '&next', vpn()));
    noteFresh(CDN + '&new=1');
    expect(mirror.sources.get(3).links.size).toBe(1);
  });

  it('asks for it directly without the permission', () => {
    const {mirror} = watching(vpn(), {permitted: false});
    const {noteFresh} = mirror.followPages([{url: PAGE, frameId: 0}], CDN, 3);
    noteFresh(CDN + '&new=1');
    expect([...mirror.sources.get(3).links.values()].at(-1)).toBe('');
  });

  it('remembers a bounded number of links', () => {
    const {mirror} = watching(vpn());
    for (let i = 0; i < 100; i++) mirror.noteSource(pageRequest(`${CDN}&n=${i}`, vpn()));
    expect(mirror.sources.get(3).links.size).toBe(32);
  });

  it('asks no page for its way without a sign of Firefox VPN', () => {
    expect(watching(null, {permitted: false}).mirror.mayMatter()).toBe(false);
    expect(watching(vpn(), {permitted: false}).mirror.mayMatter()).toBe(true);
    expect(watching(null).mirror.mayMatter()).toBe(true);
  });
});

// Firefox unloads the idle event page, and a page asks for its stream once.
describe('VpnProxyMirror, the background unloaded since', () => {
  const FRAME = {frameId: 7, originUrl: 'https://player.example/e/1', documentUrl: 'https://player.example/e/1'};

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A browser session's store, and the backgrounds that run one after the other in it. */
  function session() {
    const store = {
      state: undefined,
      load: vi.fn(async () => structuredClone(store.state)),
      save: vi.fn(async (state) => {
        store.state = structuredClone(state);
      }),
    };
    const start = () => {
      const listeners = new Set();
      const api = {onRequest: {addListener: (listener) => listeners.add(listener), removeListener: (listener) => listeners.delete(listener)}};
      return {mirror: new VpnProxyMirror({origin: ORIGIN, getProxyApi: () => api, store}), listeners};
    };
    return {store, start};
  }

  /** The reporter's page (#1043): left out of the VPN itself, the video server's frame in it not. */
  async function watched() {
    const {store, start} = session();
    const {mirror} = start();
    await mirror.restore();
    mirror.noteRequest(pageRequest(PAGE, null, {type: 'main_frame'}));
    mirror.noteRequest(pageRequest(CDN, vpn(), FRAME));
    mirror.noteSource(pageRequest(CDN, vpn(), FRAME));
    await vi.advanceTimersByTimeAsync(1000);
    return {store, start};
  }

  it('still knows that a stream came through Firefox VPN, without keeping the token', async () => {
    const {store, start} = await watched();
    expect(JSON.stringify(store.state)).not.toContain('Bearer');
    const {mirror, listeners} = start();
    expect(mirror.status(CDN, false, 3).vpn).toBe(false);
    await mirror.restore();
    expect(mirror.status(CDN, false, 3)).toEqual({proxied: true, vpn: true, copyable: false, permitted: false});
    expect(mirror.vpnSeen).toBe(true);
    // Nothing to copy until the page's next request brings the token.
    mirror.setPermitted(true);
    expect(listeners.size).toBe(0);
    expect(mirror.proxyFor(ownRequest(CDN))).toBeUndefined();
    mirror.noteRequest(pageRequest('https://player.example/next.js', vpn('Bearer two'), {...FRAME, type: 'script'}));
    expect(listeners.size).toBe(1);
    expect(mirror.proxyFor(ownRequest(CDN))?.proxyAuthorizationHeader).toBe('Bearer two');
  });

  it('keeps nothing of a tab that closed or went to another page, even before the old ways are read', async () => {
    for (const gone of [
      (mirror) => mirror.forgetTab(3),
      (mirror) => mirror.noteRequest(pageRequest('https://other.example/', null, {type: 'main_frame'})),
    ]) {
      const {store, start} = await watched();
      const {mirror} = start();
      gone(mirror);
      await mirror.restore();
      expect(mirror.status(CDN, false, 3).proxied).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.state).toEqual({tabs: [], sources: [], proxies: [], vpnSeen: true});
    }
  });

  it('takes what was seen since over what was kept', async () => {
    const {store, start} = session();
    const first = start().mirror;
    await first.restore();
    first.noteRequest(pageRequest(PAGE, vpn(), {type: 'main_frame'}));
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.state.tabs).toEqual([[3, 'https://muc139.m1.fastly-masque.net:2499']]);
    // The VPN off meanwhile: the page's own load says so before the old ways are read.
    const {mirror} = start();
    mirror.noteRequest(pageRequest('https://video.example/a.js', null, {type: 'script'}));
    await mirror.restore();
    expect(mirror.status(CDN, false, 3).proxied).toBe(false);
  });

  it('takes what a stream\'s frame loaded before the old ways were read over its old way', async () => {
    const {store, start} = await watched();
    // The VPN off for the frame's site meanwhile.
    const {mirror} = start();
    mirror.noteRequest(pageRequest('https://player.example/a.js', null, {...FRAME, type: 'script'}));
    // A frame no stream came from says nothing.
    mirror.noteRequest(pageRequest('https://ads.example/a.js', vpn(), {frameId: 9, type: 'script'}));
    await mirror.restore();
    expect(mirror.status(CDN, false, 3).proxied).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.state.sources).toEqual([{
      tabId: 3,
      ways: [[7, '']],
      hosts: [[new URL(CDN).hostname, 7]],
      newest: 7,
      links: [[expect.any(String), 'https://muc139.m1.fastly-masque.net:2499']],
    }]);
  });

  it('keeps a frame\'s old way beside a stream another frame of the tab loaded before the old ways were read', async () => {
    const {start} = await watched();
    const {mirror} = start();
    const other = 'https://direct.example/a.m3u8';
    mirror.noteSource(pageRequest(other, null, {frameId: 9}));
    await mirror.restore();
    expect(mirror.status(CDN, false, 3).vpn).toBe(true);
    expect(mirror.status(other, false, 3).vpn).toBe(false);
  });

  it('writes again what a failed write lost', async () => {
    const {store, start} = session();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {mirror} = start();
    await mirror.restore();
    store.save.mockRejectedValueOnce(new Error('no storage'));
    mirror.noteSource(pageRequest(CDN, vpn(), FRAME));
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.state).toBeUndefined();
    mirror.noteSource(pageRequest(CDN, vpn(), FRAME));
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.state.sources).toHaveLength(1);
    warn.mockRestore();
  });

  it('writes only what changed, and does without a store that fails', async () => {
    const {store, start} = await watched();
    expect(store.save).toHaveBeenCalledTimes(1);
    const {mirror} = start();
    await mirror.restore();
    for (let i = 0; i < 20; i++) mirror.noteRequest(pageRequest(`https://player.example/${i}.js`, vpn(), {...FRAME, type: 'script'}));
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.save).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 20; i++) mirror.noteRequest(pageRequest(`https://player.example/${i}.js`, vpn(), {...FRAME, type: 'script'}));
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.save).toHaveBeenCalledTimes(2);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.load.mockRejectedValueOnce(new Error('no storage'));
    const other = start().mirror;
    await other.restore();
    other.noteSource(pageRequest(CDN, vpn(), FRAME));
    expect(other.status(CDN, false, 3).vpn).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
