// Firefox VPN goes on or off while a video plays (ownVpn.mjs: Firefox's own code, a test sign-in). FastStream's requests
// follow the page's way within seconds, though the page itself asks for nothing meanwhile. A stream tied to the address
// that asked for the page goes on with a new link: from the page's HTML, or where only its scripts make one, from the
// page loaded again, at the same time of the video.

import fs from 'node:fs';
import path from 'node:path';

import {browser, expect} from '@wdio/globals';

import {setOptions} from '../extension-page.mjs';
import {loopedPlaylist} from '../loopedPlaylist.mjs';
import {VpnTestServer, fakeVpn, grantProxy, startVpnSession} from '../ownVpn.mjs';
import {byteRange} from '../serveFile.mjs';

const PORT = 41814;
const TLS_PORT = 41815;
const SITE_HOST = 'site.faststream.test';
const CDN_HOST = 'cdn.faststream.test';
// The segments' own: FastStream's first request to it is the first anyone's.
const SEGMENT_HOST = 'segments.faststream.test';
const SITE = `http://${SITE_HOST}:${PORT}`;
const CDN = `https://${CDN_HOST}:${TLS_PORT}`;
const Fixtures = path.join(import.meta.dirname, '..', 'fixtures');
const Mp4 = path.join(Fixtures, 'long-av.mp4');
const Cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*'};

let links = 0;
/** The video host lets one file through all the same, this long after its first refusal; 0: none. */
let strayAfterMs = 0;
let refusedAt = 0;

/**
 * The site's page. Its link to the video is in the HTML, or put together by its script; it names the address that
 * asked for the page (bound), and the video host refuses it to any other.
 * @param {URLSearchParams} query
 * @param {string} via
 * @return {string}
 */
function page(query, via) {
  const file = query.get('kind') === 'mp4' ? 'video.mp4' : 'index.m3u8';
  const bound = query.get('link') === 'free' ? '' : `?ip=${via}&sig=${++links}`;
  const link = `${CDN}/v/${query.get('t')}/${file}${bound}`;
  const said = query.get('link') === 'script' ? `atob("${Buffer.from(link).toString('base64')}")` : JSON.stringify(link);
  return `<!doctype html><title>VPN site</title><video muted style="width: 640px; height: 360px"></video>
    <script>fetch(${said}, {headers: {Range: 'bytes=0-99'}});</script>`;
}

const server = new VpnTestServer({port: PORT, tlsPort: TLS_PORT, tlsNames: [CDN_HOST, SEGMENT_HOST], serve: (req, res, {via, url}) => {
  const entry = {at: Date.now(), via, host: url.hostname, path: url.pathname, status: 200};
  server.log.push(entry);
  const answer = (status, headers = {}, body) => {
    entry.status = status;
    res.writeHead(status, headers);
    res.end(body);
  };
  if (url.hostname === SITE_HOST) {
    if (url.pathname !== '/watch') return answer(204);
    return answer(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // The page itself may ask nothing but its video host.
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src ${CDN}`,
    }, page(url.searchParams, via));
  }
  if (req.method === 'OPTIONS') return answer(204, Cors);
  const ip = url.searchParams.get('ip');
  if (ip && ip !== via) {
    refusedAt ||= Date.now();
    if (!strayAfterMs || Date.now() - refusedAt < strayAfterMs || !url.pathname.endsWith('.ts')) return answer(403, Cors);
    strayAfterMs = 0;
  }
  if (url.pathname.endsWith('.m3u8')) {
    const list = loopedPlaylist(600, `https://${SEGMENT_HOST}:${TLS_PORT}/seg/`, {unique: true});
    return answer(200, {...Cors, 'Content-Type': 'application/vnd.apple.mpegurl'}, ip ? list.replace(/(\.ts\?i=\d+)/g, `$1&ip=${ip}`) : list);
  }
  if (url.pathname.endsWith('.mp4')) {
    const {size} = fs.statSync(Mp4);
    const range = byteRange(req.headers.range, size) || {start: 0, end: size - 1};
    entry.status = 206;
    res.writeHead(206, {
      ...Cors,
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Access-Control-Expose-Headers': '*',
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': range.end - range.start + 1,
    });
    sendSlowly(res, range);
    return;
  }
  // Slowly, so the player still downloads when the VPN is switched.
  setTimeout(() => answer(200, {...Cors, 'Content-Type': 'video/mp2t'}, fs.readFileSync(path.join(Fixtures, 'hls-ts', path.basename(url.pathname)))), 900);
}});

/**
 * @param {import('node:http').ServerResponse} res
 * @param {{start: number, end: number}} range
 */
async function sendSlowly(res, {start, end}) {
  for await (const part of fs.createReadStream(Mp4, {start, end, highWaterMark: 16384})) {
    if (res.destroyed) return;
    res.write(part);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  res.end();
}

const isVideo = (entry) => /\.(ts|mp4)$/.test(entry.path);
const came = (entries, via) => entries.filter((e) => isVideo(e) && e.via === via && e.status < 300).length;
const pageRequests = (entries) => entries.filter((e) => e.host === SITE_HOST && e.path === '/watch').length;

async function enterPlayer() {
  await browser.switchFrame(null);
  const frame = await browser.$('iframe[src*="player/index.html"]');
  await frame.waitForExist({timeout: 30000, timeoutMsg: 'FastStream never opened its player'});
  await browser.switchFrame(frame);
}

const videoReady = () => browser.execute(() => window.fastStream?.player?.getVideo?.()?.readyState >= 1);

const playerState = () => browser.execute(() => {
  const client = window.fastStream;
  const error = client?.interfaceController?.statusManager?.statusMessages.get('error');
  return {
    // Gone with the page loaded again.
    marked: !!window.markedPlayer,
    time: client?.currentTime ?? 0,
    ready: client?.player?.getVideo?.()?.readyState ?? 0,
    paused: client?.paused ?? true,
    message: error?.message || '',
    offers: document.querySelector('.mainplayer .vpn_button')?.style.display !== 'none',
  };
});

/**
 * The site's page, its player playing.
 * @param {string} tag - The test's own address.
 * @param {'html'|'script'|'free'} link
 * @param {{kind?: 'hls'|'mp4'}} [how]
 */
async function openVideo(tag, link, {kind = 'hls'} = {}) {
  server.log.length = 0;
  await browser.url(`${SITE}/watch?t=${tag}&link=${link}&kind=${kind}`);
  await enterPlayer();
  await browser.waitUntil(videoReady, {timeout: 30000, timeoutMsg: 'the player never loaded its video'});
  await browser.execute(() => {
    window.markedPlayer = true;
    return window.fastStream.play();
  });
  await browser.waitUntil(async () => (await playerState()).time > 1, {timeout: 20000, timeoutMsg: 'the video never played'});
}

/** Past what the player has: only new requests can play it. */
const seekAhead = (time) => browser.execute((time) => {
  window.fastStream.currentTime = time;
}, time);

/**
 * The video plays on past a time, in this player or the reloaded page's.
 * @param {number} from - At most a few seconds before it.
 * @param {{reloaded: boolean}} how
 */
async function playsOnPast(from, {reloaded}) {
  let state;
  const began = Date.now();
  await browser.waitUntil(async () => {
    try {
      state = await playerState();
      if (state.marked === reloaded) await enterPlayer();
    } catch (e) {
      // The page is loading again.
      await enterPlayer().catch(() => {});
      return false;
    }
    return state.marked !== reloaded && state.time > from + 3 && state.ready >= 3 && !state.paused;
  }, {timeout: 60000}).catch((e) => {
    const asked = server.log.filter((entry) => entry.at >= began).map(({at, via, path, status}) => `${((at - began) / 1000).toFixed(1)} ${via} ${path} ${status}`);
    throw new Error(`the video did not play on ${reloaded ? 'in the page loaded again' : 'in its player'}: ${JSON.stringify(state)}; ` +
      `${asked.length} requests (seconds, way, path, status): ${[...asked.slice(0, 12), '...', ...asked.slice(-6)].join(', ')}`, {cause: e});
  });
  expect(state.time).toBeLessThan(from + 45);
  expect(state.message).toBe('');
  expect(state.offers).toBe(false);
}

describe('Firefox VPN switched under a playing video', function() {
  before(async function() {
    await server.listen();
    await startVpnSession(server, [SITE_HOST, CDN_HOST, SEGMENT_HOST]);
    await setOptions({autoEnableURLs: [SITE + '/']});
    expect(await fakeVpn('start')).toBe('active');
  });

  afterEach(async function() {
    // The way checks are cancelled in Firefox: the VPN's server hears of none.
    expect(server.log.filter((e) => e.host.includes('way-check'))).toEqual([]);
    await browser.url('about:blank');
  });

  after(() => server.close());

  describe('without the proxy permission', function() {
    it('plays a stream tied to the VPN\'s address by itself once the VPN is off', async function() {
      server.log.length = 0;
      await browser.url(`${SITE}/watch?t=refused&link=script`);
      await enterPlayer();
      await browser.waitUntil(async () => (await playerState()).offers,
          {timeout: 40000, timeoutMsg: 'the player never offered to follow the VPN'});
      await fakeVpn('stop');
      await browser.waitUntil(() => came(server.log, 'direct') >= 3,
          {timeout: 40000, timeoutMsg: 'the video never came without the VPN'});
      await enterPlayer();
      await browser.waitUntil(videoReady, {timeout: 20000, timeoutMsg: 'the video never loaded'});
      expect((await playerState()).message).toBe('');
      expect(came(server.log, 'vpn')).toBe(0);
    });

    it('stays off the VPN when it goes on', async function() {
      await openVideo('stays', 'script');
      await fakeVpn('resume');
      const from = server.log.length;
      await seekAhead(200);
      await playsOnPast(205, {reloaded: false});
      expect(came(server.log.slice(from), 'direct')).toBeGreaterThanOrEqual(3);
      expect(server.log.slice(from).filter((e) => e.via === 'vpn')).toEqual([]);
    });
  });

  describe('with the permission', function() {
    before(async function() {
      expect(await grantProxy()).toBe(true);
    });

    it('goes over with a stream tied to no address, and asks the page for nothing', async function() {
      await fakeVpn('stop');
      await openVideo('free', 'free');
      await fakeVpn('resume');
      const from = server.log.length;
      await browser.waitUntil(() => came(server.log.slice(from), 'vpn') >= 3,
          {timeout: 20000, timeoutMsg: 'FastStream never followed the page onto the VPN'});
      await fakeVpn('stop');
      const off = server.log.length;
      await browser.waitUntil(() => came(server.log.slice(off), 'direct') >= 3,
          {timeout: 20000, timeoutMsg: 'FastStream never followed the page off the VPN'});
      expect((await playerState()).marked).toBe(true);
      expect(server.log.filter((e) => e.status === 403)).toEqual([]);
      expect(pageRequests(server.log)).toBe(1);
    });

    for (const [from, to, kind, at] of /** @type {const} */ ([
      ['vpn', 'direct', 'hls', 200],
      ['direct', 'vpn', 'hls', 200],
      ['direct', 'vpn', 'mp4', 60],
    ])) {
      it(`${from} to ${to}: plays on with the new link in the page's HTML (${kind})`, async function() {
        await fakeVpn(from === 'vpn' ? 'resume' : 'stop');
        await openVideo(`html-${from}-${kind}`, 'html', {kind});
        expect(came(server.log, to)).toBe(0);
        await fakeVpn(to === 'vpn' ? 'resume' : 'stop');
        await seekAhead(at);
        await playsOnPast(at + 5, {reloaded: false});
        expect(came(server.log, to)).toBeGreaterThanOrEqual(1);
      });
    }

    for (const [from, to, kind, at] of /** @type {const} */ ([
      ['vpn', 'direct', 'hls', 200],
      ['direct', 'vpn', 'hls', 200],
      ['vpn', 'direct', 'mp4', 60],
    ])) {
      it(`${from} to ${to}: loads the page again where its scripts make the link (${kind})`, async function() {
        await fakeVpn(from === 'vpn' ? 'resume' : 'stop');
        await openVideo(`script-${from}-${kind}`, 'script', {kind});
        await fakeVpn(to === 'vpn' ? 'resume' : 'stop');
        await seekAhead(at);
        await playsOnPast(at, {reloaded: true});
        expect(came(server.log, to)).toBeGreaterThanOrEqual(1);
      });
    }

    it('loads the page again though one file still came after the switch', async function() {
      await fakeVpn('stop');
      await openVideo('stray', 'script');
      await fakeVpn('resume');
      await seekAhead(200);
      await playsOnPast(200, {reloaded: true});
      await browser.execute(() => {
        window.markedPlayer = true;
      });
      // It comes while the player waits: the page may not load again within ten seconds.
      refusedAt = 0;
      strayAfterMs = 2500;
      await fakeVpn('stop');
      await seekAhead(400);
      await playsOnPast(400, {reloaded: true});
      expect(strayAfterMs).toBe(0);
    });

    it('loads the page again at the next switch too: the player gone with the last page is none in the tab', async function() {
      await fakeVpn('stop');
      await openVideo('twice', 'script');
      await fakeVpn('resume');
      await seekAhead(200);
      await playsOnPast(200, {reloaded: true});
      await browser.execute(() => {
        window.markedPlayer = true;
      });
      // Not twice within ten seconds: in red until then, and by itself after them.
      await fakeVpn('stop');
      await seekAhead(400);
      await playsOnPast(400, {reloaded: true});
    });

    it('leaves a paused video\'s page alone until it plays, and needs no new page when the VPN is switched back', async function() {
      await fakeVpn('stop');
      await openVideo('paused', 'script');
      await browser.execute(() => window.fastStream.pause());
      await seekAhead(300);
      await fakeVpn('resume');
      await browser.waitUntil(() => server.log.some((e) => isVideo(e) && e.status === 403),
          {timeout: 20000, timeoutMsg: 'FastStream never followed the page onto the VPN'});
      await browser.pause(12000);
      expect((await playerState()).marked).toBe(true);

      await fakeVpn('stop');
      await browser.waitUntil(() => came(server.log, 'direct') >= 3, {timeout: 20000});
      await browser.pause(6000);
      await browser.execute(() => window.fastStream.play());
      await playsOnPast(300, {reloaded: false});

      await browser.execute(() => window.fastStream.pause());
      await fakeVpn('resume');
      await seekAhead(400);
      await browser.pause(8000);
      expect((await playerState()).marked).toBe(true);
      await browser.execute(() => window.fastStream.play());
      await playsOnPast(400, {reloaded: true});
    });

    it('asks first while a video is saved: in red, and a click loads the page again', async function() {
      await fakeVpn('stop');
      await openVideo('saving', 'script');
      await browser.execute(() => {
        window.fastStream.interfaceController.saveManager.makingDownload = true;
      });
      await fakeVpn('resume');
      await seekAhead(200);
      await browser.waitUntil(async () => (await playerState()).message === 'Firefox VPN was switched: click here to reload the page.',
          {timeout: 30000, timeoutMsg: 'the player never said that the page must be loaded again'});
      // Not hidden with the control bar, which goes while a video plays; whole above the bar where that cuts it short.
      const message = await browser.$(() => Array.from(document.querySelectorAll('.status_message.error.clickable, .status_full_text.error.clickable'))
          .find((element) => element.checkVisibility({opacityProperty: true, visibilityProperty: true})));
      expect(await message.isExisting()).toBe(true);
      const [red, green, blue] = (await browser.execute((element) => getComputedStyle(element).backgroundColor, message)).match(/\d+/g).map(Number);
      expect(red).toBeGreaterThan(2 * Math.max(green, blue));
      expect(await browser.execute(() => document.querySelector('.reset_failed').checkVisibility())).toBe(false);
      await message.click();
      await playsOnPast(200, {reloaded: true});
    });
  });
});
