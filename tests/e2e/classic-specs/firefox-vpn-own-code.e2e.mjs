// Firefox's own VPN code, without an account: a test sign-in hands out tokens (then refuses one,
// as at the data limit), and Firefox's server list names this test's server, which is also the
// site and its video host (network.dns.localDomains sends both names to it). The site is
// reachable through the VPN and directly, the video host only through the VPN while `ipBound` (a
// stream bound to the address that asked for it). The video host also serves https (a throwaway
// certificate): through the VPN that is a CONNECT tunnel.
//
// The "proxy" permission is the user's switch. Without it FastStream does not use the VPN: its
// own requests go direct, and a refused one is not asked through the page (page-fetch.js), which
// the VPN carries. A stream bound to the VPN's address stops, and the player offers the permission.
//
// Issue #950, with the permission: Firefox VPN pauses mid-video when its monthly data runs out.
// Once paused, the server refuses the VPN's old token: a tunnel with 401 as Mozilla's proxies
// refuse a token (IPPProxyManager: "Envoy returns a 401"), which Firefox reports as the request's
// error NS_ERROR_PROXY_UNAUTHORIZED; over HTTP the refusal is a 407 response, which
// does not by itself authorize changing the route.

import fs from 'node:fs';
import path from 'node:path';

import {browser, expect} from '@wdio/globals';

import {clickToolbar, inChrome, suspendBackground} from '../classic-helpers.mjs';
import {setOptions} from '../extension-page.mjs';
import {loopedPlaylist} from '../loopedPlaylist.mjs';
import {VpnTestServer, fakeVpn, grantProxy, startVpnSession} from '../ownVpn.mjs';

const PORT = 41812;
const TLS_PORT = 41813;
const SITE_HOST = 'site.faststream.test';
const CDN_HOST = 'cdn.faststream.test';
// A page whose video the site embeds in a frame.
const SERIES_HOST = 'example-series.test';
const SERIES = `http://${SERIES_HOST}:${PORT}`;
const SITE = `http://${SITE_HOST}:${PORT}`;
const STREAM = {
  http: `http://${CDN_HOST}:${PORT}/v/index.m3u8`,
  https: `https://${CDN_HOST}:${TLS_PORT}/v/index.m3u8`,
};
const hlsDir = path.join(import.meta.dirname, '..', 'fixtures', 'hls-ts');

/** The video host serves the stream only through the VPN. */
let ipBound = true;
/** The site's next page gives a link for the address it then sees. */
let newLinkOnLoad = false;

function serve(req, res, {via, url}) {
  const entry = {via, host: url.hostname, path: url.pathname};
  server.log.push(entry);
  if (url.hostname === SERIES_HOST) {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    res.end(`<!doctype html><title>Series</title><iframe style="width: 800px; height: 480px" src="${SITE}/watch?cdn=https&t=embedded"></iframe>`);
    return;
  }
  if (url.hostname === SITE_HOST) {
    if (url.pathname !== '/watch') {
      res.writeHead(404);
      res.end();
      return;
    }
    // A tab's load, not the player asking the page's HTML for a new link.
    if (newLinkOnLoad && /^text\/html/.test(req.headers.accept)) ipBound = false;
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    const stream = STREAM[url.searchParams.get('cdn') === 'https' ? 'https' : 'http'];
    // The page adds its own query to the stream's address, so a test's page (t) has a stream of its own: a page
    // loaded again at one address keeps FastStream's player. Nothing of the request goes into the page.
    res.end(`<!doctype html><title>VPN site</title>
      <video muted style="width: 640px; height: 360px"></video>
      <script>fetch(${JSON.stringify(stream)} + location.search);</script>`);
    return;
  }
  // Any site, without cookies, as video hosts answer.
  const cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*'};
  if (url.hostname !== CDN_HOST || (ipBound && via === 'direct')) {
    entry.status = 403;
    res.writeHead(403, cors);
    res.end();
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }
  if (url.pathname === '/v/index.m3u8') {
    res.writeHead(200, {...cors, 'Content-Type': 'application/vnd.apple.mpegurl'});
    res.end(loopedPlaylist(600, '/v/seg/', {unique: true}));
    return;
  }
  const name = path.basename(url.pathname);
  if (!/^seg-\d{3}\.ts$/.test(name)) {
    res.writeHead(404, cors);
    res.end();
    return;
  }
  // Slowly, so the player is still downloading when the VPN pauses.
  setTimeout(() => {
    res.writeHead(200, {...cors, 'Content-Type': 'video/mp2t'});
    res.end(fs.readFileSync(path.join(hlsDir, name)));
  }, 400);
}

const server = new VpnTestServer({port: PORT, tlsPort: TLS_PORT, tlsNames: [CDN_HOST], serve});

async function enterPlayer() {
  await browser.switchFrame(null);
  const frame = await browser.$('iframe[src*="player/index.html"]');
  await frame.waitForExist({timeout: 30000, timeoutMsg: 'FastStream never opened its player'});
  await browser.switchFrame(frame);
  // The video loaded, not only the interface: play() before that has no player to start.
  await browser.waitUntil(() => browser.execute(() => !!window.fastStream?.source &&
      window.fastStream.player?.getVideo?.()?.readyState >= 1),
  {timeout: 30000, timeoutMsg: 'the player never loaded its video'});
}

const playerState = () => browser.execute(() => {
  const client = window.fastStream;
  const button = document.querySelector('.mainplayer .vpn_button');
  return {
    old: !!window.beforeReload,
    readyState: client?.player?.getVideo?.()?.readyState ?? -1,
    time: client ? client.currentTime : 0,
    button: button ? button.style.display !== 'none' : null,
  };
});

const isSegment = (e) => e.host === CDN_HOST && e.path.endsWith('.ts');
const served = (entries, via) => entries.filter((e) => isSegment(e) && e.via === via && !e.status).length;

/**
 * The site's page, its player playing.
 * @param {'http'|'https'} cdn - The video host's.
 * @param {{via?: 'vpn'|'direct', tag?: string}} [how] - The way the segments must come, and the test's own addresses.
 */
async function openVideo(cdn, {via = 'vpn', tag = ''} = {}) {
  server.log.length = 0;
  await browser.url(`${SITE}/watch?cdn=${cdn}${tag ? `&t=${tag}` : ''}`);
  await enterPlayer();
  await browser.execute(() => window.fastStream.play());
  await browser.waitUntil(() => served(server.log, via) >= 3,
      {timeout: 30000, timeoutMsg: `the player's segments never came ${via === 'vpn' ? 'through the VPN' : 'directly'}`});
}

/**
 * The VPN button and the controls it must not cover. The page only: the player failed.
 * @return {Promise<{shown: ?boolean, text: ?string, message: ?string, failed: boolean, button: ?{top: number, bottom: number}, controls: ?{top: number, bottom: number}}>}
 */
const offerState = () => browser.execute(() => {
  const button = /** @type {?HTMLElement} */ (document.querySelector('.mainplayer .vpn_button'));
  const box = (/** @type {?Element} */ element) => {
    const rect = element?.getBoundingClientRect();
    return rect ? {top: rect.top, bottom: rect.bottom} : null;
  };
  return {
    shown: button ? button.style.display !== 'none' : null,
    text: button ? button.textContent : null,
    message: window.fastStream?.interfaceController?.statusManager.statusMessages.get('error').message || null,
    failed: !!window.fastStream?.interfaceController?.failed,
    button: box(button),
    controls: box(document.querySelector('.mainplayer .fluid_controls_bottom_container')),
  };
});

/**
 * The player failed and offers the permission.
 * @param {{embedded?: boolean}} [where] - The player is in the frame the page embeds.
 * @return {ReturnType<typeof offerState>}
 */
async function offered({embedded = false} = {}) {
  await browser.switchFrame(null);
  if (embedded) await browser.switchFrame(await browser.$('iframe'));
  const frame = await browser.$('iframe[src*="player/index.html"]');
  await frame.waitForExist({timeout: 30000, timeoutMsg: 'FastStream never opened its player'});
  await browser.switchFrame(frame);
  let state;
  await browser.waitUntil(async () => (state = await offerState()).shown && state.failed,
      {timeout: 40000, timeoutMsg: 'the player never offered to follow the VPN'});
  return state;
}

/** FastStream's requests went direct, none through the page. */
function expectOnlyThePageThroughVpn() {
  const playlists = server.log.filter((e) => e.host === CDN_HOST && e.path === '/v/index.m3u8');
  expect(playlists.filter((e) => e.via === 'vpn').length).toBe(1);
  expect(playlists.some((e) => e.via === 'direct')).toBe(true);
  expect(served(server.log, 'vpn')).toBe(0);
}

const downloadLine = () => browser.execute(() =>
  window.fastStream.interfaceController.statusManager.statusMessages.get('download').message || '');

/** The data limit, and the user's "Continue without VPN" in Firefox's dialog. */
async function pauseVpn() {
  expect(await fakeVpn('pause')).toBe('paused');
  server.refuseVpn = true;
  await browser.waitUntil(() => browser.getAlertText().then((text) => /VPN/.test(text), () => false),
      {timeout: 10000, timeoutMsg: 'Firefox showed no "VPN paused" dialog'});
  await browser.acceptAlert();
}

/** Past what the player has: only new requests can play it. */
const seekAhead = () => browser.execute(() => {
  window.fastStream.currentTime = 300;
});

describe('Firefox VPN, its own code with a test sign-in', function() {
  before(async function() {
    await server.listen();
    await startVpnSession(server, [SITE_HOST, CDN_HOST, SERIES_HOST]);
    await setOptions({autoEnableURLs: [SITE + '/']});
    expect(await fakeVpn('start')).toBe('active');
  });

  beforeEach(async function() {
    server.refuseVpn = false;
    expect(await fakeVpn('resume')).toBe('active');
  });

  afterEach(async function() {
    await browser.acceptAlert().catch(() => {});
    // No "Continue without VPN" exception for the site's tab carries over.
    await browser.url('about:blank');
  });

  after(() => server.close());

  describe('without the proxy permission', function() {
    it('stops a stream bound to the VPN\'s address, asks no page for it, and offers the permission in its own place', async function() {
      ipBound = true;
      server.log.length = 0;
      await browser.url(`${SITE}/watch?cdn=https&t=bound`);
      const state = await offered();
      expect(state.text).toBe('Play through Firefox VPN');
      expect(state.message).toBe('Failed to load video! FastStream needs your permission to play it through Firefox VPN: click here to allow it.');
      // Above the control bar, not over its play button.
      expect(state.button.bottom).toBeLessThanOrEqual(state.controls.top);
      expectOnlyThePageThroughVpn();
    });

    it('does the same when Firefox unloaded the background before FastStream was switched on', async function() {
      await setOptions({autoEnableURLs: []});
      ipBound = true;
      server.log.length = 0;
      await browser.url(`${SITE}/watch?cdn=https&t=unloaded`);
      await browser.waitUntil(() => server.log.some((e) => e.host === CDN_HOST && e.path === '/v/index.m3u8'),
          {timeout: 10000, timeoutMsg: 'the page never asked for its stream'});
      await browser.pause(1500);
      await suspendBackground();
      await browser.pause(1000);
      await clickToolbar(await browser.getWindowHandle());
      const state = await offered();
      expect(state.message).toContain('needs your permission');
      expectOnlyThePageThroughVpn();
      await setOptions({autoEnableURLs: [SITE + '/']});
    });

    // Issue #1043: the series page is left out of the VPN, the site it embeds is not.
    it('does the same for a video in a frame of a page the VPN leaves out', async function() {
      const leaveOut = (out) => inChrome((origin, out, done) => {
        const {IPPPermissionRules, IPPPrincipalRules} = ChromeUtils.importESModule('moz-src:///toolkit/components/ipprotection/IPPSiteRuleManager.sys.mjs');
        const principal = Services.scriptSecurityManager.createContentPrincipalFromOrigin(origin);
        IPPPermissionRules.setRule(principal, out ? IPPPrincipalRules.EXCLUDED : IPPPrincipalRules.DEFAULT);
        done(true);
      }, SERIES, out);
      await setOptions({autoEnableURLs: [SERIES + '/']});
      await leaveOut(true);
      try {
        ipBound = true;
        server.log.length = 0;
        await browser.url(`${SERIES}/watch`);
        const state = await offered({embedded: true});
        expect(state.message).toBe('Failed to load video! FastStream needs your permission to play it through Firefox VPN: click here to allow it.');
        expect(server.log.filter((e) => e.host === SERIES_HOST).every((e) => e.via === 'direct')).toBe(true);
        expectOnlyThePageThroughVpn();
      } finally {
        await leaveOut(false);
        await setOptions({autoEnableURLs: [SITE + '/']});
      }
    });

    it('plays a stream not bound to its address directly, and offers nothing', async function() {
      ipBound = false;
      await openVideo('http', {via: 'direct', tag: 'free'});
      expect(served(server.log, 'vpn')).toBe(0);
      await browser.pause(1000);
      expect((await playerState()).button).toBe(false);
      expect(await downloadLine()).toMatch(/Mbit\/s/);
      expect(await downloadLine()).not.toContain('Firefox VPN');
    });
  });

  describe('paused at its data limit (#950), with the permission', function() {
    before(async function() {
      expect(await grantProxy()).toBe(true);
    });

    it('sends FastStream\'s requests direct once the VPN refuses their tunnel, and plays on', async function() {
      ipBound = false;
      await openVideo('https');
      expect(await downloadLine()).toMatch(/Mbit\/s .+ · Firefox VPN$/);
      await pauseVpn();
      const from = server.log.length;
      await seekAhead();
      await browser.waitUntil(async () => {
        const state = await playerState();
        return state.time > 303 && state.readyState >= 3;
      }, {timeout: 40000, timeoutMsg: 'the video did not play on without the VPN'});
      const after = server.log.slice(from);
      expect(served(after, 'direct')).toBeGreaterThanOrEqual(2);
      expect(served(after, 'vpn')).toBe(0);
      // The refused proxy is not asked again while the video plays on.
      const refusals = () => server.log.filter((e) => e.status === 401 || e.status === 407).length;
      const refused = refusals();
      await browser.pause(3000);
      expect(refusals()).toBe(refused);
      expect((await playerState()).button).toBe(false);
      await browser.waitUntil(async () => /Mbit\/s/.test(await downloadLine()) && !(await downloadLine()).includes('Firefox VPN'),
          {timeout: 10000, timeoutMsg: 'the download line still names the VPN that no longer carries it'});
    });

    it('plays on over HTTP too once the page goes on without the VPN: a 407 says nothing by itself', async function() {
      ipBound = false;
      await openVideo('http');
      await pauseVpn();
      const from = server.log.length;
      await seekAhead();
      await browser.waitUntil(async () => (await playerState()).time > 303,
          {timeout: 40000, timeoutMsg: 'the video did not play on without the VPN'});
      expect(served(server.log.slice(from), 'direct')).toBeGreaterThanOrEqual(2);
    });

    it('loads the page again by itself when its stream needs the VPN\'s address, and goes on at the same time', async function() {
      ipBound = true;
      newLinkOnLoad = true;
      await openVideo('https');
      ipBound = true;
      await browser.execute(() => {
        window.beforeReload = true;
      });
      await pauseVpn();
      await seekAhead();
      let now;
      await browser.waitUntil(async () => {
        await enterPlayer().catch(() => {});
        now = await playerState().catch(() => ({old: true}));
        return !now.old && now.time > 301 && now.readyState >= 3;
      }, {timeout: 60000, timeoutMsg: 'the new page\'s video did not play'});
      expect(now.time).toBeLessThan(345);
      expect(now.button).toBe(false);
    });
  });
});
