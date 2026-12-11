// What a site lays over its video stays off FastStream's player (overlay-guard.js); parts that only
// border it stay.
//
// Every case also checks that content.js and overlay-guard.js threw nothing.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as url from 'node:url';

import {browser, expect} from '@wdio/globals';

import {inChrome, clickToolbar as clickToolbarIn} from '../classic-helpers.mjs';
import {EXTENSION_UUID, OPENER_URL} from '../wdio.extension.conf.mjs';
import {hasExtensionApi} from '../extension-api.mjs';

const __dirname = url.fileURLToPath(new URL('.', import.meta.url));
const root = path.resolve(__dirname, '../../..');

const ORIGIN = `moz-extension://${EXTENSION_UUID}`;
const SITE_PORT = 41979;
const SITE = `http://127.0.0.1:${SITE_PORT}`;
// The embedded player's site: another origin, as an embed is.
const EMBED_PORT = 41982;
const EMBED = `http://127.0.0.1:${EMBED_PORT}`;

let servers = [];
let extHandle;
let siteHandle;

// The bar and play button lie on #media from outside: FastStream replaces #media; header and edge
// bar are the page's.
const barPage = (t) => `<!doctype html><title>bar</title>
<style>
  body { margin: 0; }
  #header { height: 60px; }
  #player { position: relative; width: 640px; height: 400px; }
  #media, #media video { width: 640px; height: 360px; display: block; }
  #controls { position: absolute; left: 0; top: 320px; width: 640px; height: 40px; z-index: 5; background: #222; }
  #play { position: absolute; left: 270px; top: 130px; width: 100px; height: 100px; z-index: 5; background: #c00; }
  #topbar { position: fixed; left: 0; top: 0; width: 100%; height: 70px; z-index: 10; background: #444; }
</style>
<div id="header"></div>
<div id="player">
  <div id="media"><video id="main" muted preload="auto" src="/clip.mp4?bar=${t}"></video></div>
  <div id="controls"></div>
  <div id="play"></div>
</div>
<div id="topbar"></div>
<script>
  window.leave = () => history.pushState({}, '', location.pathname + '/next');
</script>`;

// The same player as a web component: FastStream's player goes into its shadow root.
const shadowPage = (t) => `<!doctype html><title>shadow</title>
<style>
  body { margin: 0; }
  #header { height: 60px; }
  #topbar { position: fixed; left: 0; top: 0; width: 100%; height: 70px; z-index: 10; background: #444; }
</style>
<div id="header"></div>
<test-player id="host"></test-player>
<div id="topbar"></div>
<script>
  customElements.define('test-player', class extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({mode: 'open'});
      window.shadowPart = (id) => root.getElementById(id);
      root.innerHTML = \`<style>
        :host { display: block; position: relative; width: 640px; height: 400px; }
        #media, #media video { width: 640px; height: 360px; display: block; }
        #controls { position: absolute; left: 0; top: 320px; width: 640px; height: 40px; z-index: 5; background: #222; }
        #play { position: absolute; left: 270px; top: 130px; width: 100px; height: 100px; z-index: 5; background: #c00; }
      </style>
      <div id="media"><video id="main" muted preload="auto" src="/clip.mp4?shadow=${t}"></video></div>
      <div id="controls"></div>
      <div id="play"></div>\`;
    }
  });
  window.leave = () => history.pushState({}, '', location.pathname + '/next');
</script>`;

// A wrapper painted under the player covers its box: only its ad over the player goes, not the nav
// or the column.
const stagePage = (t) => `<!doctype html><title>stage</title>
<style>
  body { margin: 0; }
  #ui { width: 1000px; height: 700px; }
  #nav { height: 60px; background: #333; }
  #aside { position: absolute; left: 660px; top: 80px; width: 300px; height: 360px; background: #666; }
  #promo { position: absolute; left: 220px; top: 200px; width: 200px; height: 100px; z-index: 5; background: #c00; }
  .stage { position: absolute; left: 0; top: 80px; width: 640px; height: 360px; }
  .stage video { width: 640px; height: 360px; display: block; }
</style>
<div id="ui">
  <div id="nav"></div>
  <div id="aside"></div>
  <div id="promo"></div>
</div>
<div class="stage"><video id="main" muted preload="auto" src="/clip.mp4?stage=${t}"></video></div>
<script>
  window.leave = () => history.pushState({}, '', location.pathname + '/next');
</script>`;

// A see-through veil (pointer-events: none) with an ad over the player: both go; the nav under it
// stays.
const veilPage = (t) => `<!doctype html><title>veil</title>
<style>
  body { margin: 0; }
  #nav { height: 60px; background: #333; }
  .stage, .stage video { width: 640px; height: 360px; display: block; }
  #veil { position: fixed; left: 0; top: 0; width: 100%; height: 100%; z-index: 50; background: rgba(0, 0, 0, 0.5); pointer-events: none; }
  #promo { position: absolute; left: 220px; top: 200px; width: 200px; height: 100px; background: #c00; pointer-events: auto; }
</style>
<div id="nav"></div>
<div class="stage"><video id="main" muted preload="auto" src="/clip.mp4?veil=${t}"></video></div>
<div id="veil"><div id="promo"></div></div>
<script>
  window.leave = () => history.pushState({}, '', location.pathname + '/next');
</script>`;

// A site's dialog opened while the player is up stays; the ad that opens with it over the player
// goes.
const dialogPage = (t) => `<!doctype html><title>dialog</title>
<style>
  body { margin: 0; }
  .stage, .stage video { width: 640px; height: 360px; display: block; }
  #promo { position: absolute; left: 220px; top: 200px; width: 200px; height: 100px; z-index: 5; background: #c00; }
  #modal { position: fixed; left: 0; top: 0; width: 100%; height: 100%; z-index: 100; display: none; }
  #backdrop { position: absolute; left: 0; top: 0; width: 100%; height: 100%; background: rgba(0, 0, 0, 0.5); }
  #dialog { position: absolute; left: 200px; top: 100px; width: 400px; height: 200px; background: #fff; }
  #lateAd { position: absolute; left: 20px; top: 20px; width: 120px; height: 60px; z-index: 200; background: #c00; display: none; }
</style>
<div class="stage"><video id="main" muted preload="auto" src="/clip.mp4?dialog=${t}"></video></div>
<div id="promo"></div>
<div id="modal"><div id="backdrop"></div><div id="dialog" role="dialog" aria-modal="true"><input id="email"></div></div>
<div id="lateAd"></div>
<script>
  window.openDialog = () => {
    document.getElementById('modal').style.display = 'block';
    document.getElementById('lateAd').style.display = 'block';
  };
  window.leave = () => history.pushState({}, '', location.pathname + '/next');
</script>`;

// The embedding page: the player's iframe fills it, and its bar lies on top.
const embeddingPage = (t) => `<!doctype html><title>embedding</title>
<style>
  body { margin: 0; }
  .player { position: fixed; left: 0; top: 0; width: 100%; height: 100%; z-index: 1000; }
  .player iframe { position: absolute; width: 100%; height: 100%; border: 0; }
  #bar { position: fixed; left: 35px; top: 30px; width: 600px; height: 52px; z-index: 1001; background: #444; }
</style>
<div class="player"><iframe src="${EMBED}/embed?t=${t}" allow="autoplay; fullscreen"></iframe></div>
<div id="bar"></div>
<script>
  window.leave = () => history.pushState({}, '', location.pathname + '/next');
</script>`;

// The embed: its video fills it.
const embedPage = (t) => `<!doctype html><title>embed</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; }
  video { width: 100vw; height: 100vh; display: block; }
</style>
<video id="main" muted preload="auto" src="/clip.mp4?embed=${t}"></video>`;

/** Starts collecting the errors the content scripts report, once per browser. */
async function watchContentErrors() {
  await inChrome((done) => {
    const win = Services.wm.getMostRecentWindow('navigator:browser');
    if (!win.__fsOverlayErrors) {
      win.__fsOverlayErrors = [];
      Services.console.registerListener({
        observe(message) {
          try {
            if (message instanceof Ci.nsIScriptError &&
                /^moz-extension:\/\/[^/]+\/(content|overlay-guard)\.js/.test(message.sourceName || '') &&
                !(message.flags & Ci.nsIScriptError.warningFlag) &&
                // Firefox's note that a message's answer came after its page had gone, in any
                // of the four ways its extension framework writes it (as in content-cleanup).
                !/^Promise (resolved|rejected) (while context is inactive|after context unloaded)/.test(message.errorMessage || '')) {
              win.__fsOverlayErrors.push(`${message.errorMessage} (${message.sourceName.split('/').pop()}:${message.lineNumber})`);
            }
          } catch (e) {
            // Not a script error.
          }
        },
      });
    }
    done(true);
  });
}

/** @return {Promise<Array<string>>} The errors reported since the last call. */
async function takeContentErrors() {
  return await inChrome((done) => {
    const win = Services.wm.getMostRecentWindow('navigator:browser');
    done(win.__fsOverlayErrors.splice(0));
  });
}

/** Clicks the extension's toolbar button for the site tab. */
const clickToolbar = () => clickToolbarIn(siteHandle);

/** @return {Promise<string>} The site tab's mode, 'on' or 'off'. */
async function tabMode() {
  await browser.switchToWindow(extHandle);
  const mode = await browser.execute((site) => new Promise((done) => {
    chrome.tabs.query({}, (tabs) => {
      const tab = tabs.find((t) => t.url && t.url.startsWith(site + '/'));
      if (!tab) return done('none');
      chrome.action.getBadgeText({tabId: tab.id}, (badge) => done(badge === 'On' ? 'on' : 'off'));
    });
  }), SITE);
  await browser.switchToWindow(siteHandle);
  return mode;
}

/**
 * Runs a function in the site page's top frame.
 * @param {Function} fn - The function.
 * @param {...*} args - Serialisable arguments.
 * @return {Promise<*>} What it returned.
 */
async function inPage(fn, ...args) {
  await browser.switchToWindow(siteHandle);
  await browser.switchFrame(null);
  return await browser.execute(fn, ...args);
}

/**
 * The visibility of each element, by id, in the page's top frame.
 * @param {Array<string>} ids - Element ids.
 * @return {Promise<Object<string, string>>}
 */
async function visibilities(ids) {
  return inPage((ids) => Object.fromEntries(ids.map((id) => [id, getComputedStyle(document.getElementById(id)).visibility])), ids);
}

/**
 * Waits until content.js is done laying out the player's iframe and the player is laid out at its
 * size.
 * content.js re-measures (and hides the iframe) 8 times in 2 s and on resizes; a WebDriver click
 * taken in the 300x150 layout hits the video.
 * @param {WebdriverIO.Element} frame - The player's iframe (the session goes back into it).
 * @return {Promise<void>}
 */
async function playerAtRest(frame) {
  await browser.switchFrame(null);
  await browser.execute(() => {
    const iframe = document.querySelector('iframe[src*="player/index.html"]');
    if (!window.__playerRestyled) {
      window.__playerRestyled = performance.now();
      new MutationObserver(() => {
        window.__playerRestyled = performance.now();
      }).observe(iframe, {attributes: true, attributeFilter: ['style']});
    }
  });
  await browser.waitUntil(() => browser.execute(() => performance.now() - window.__playerRestyled > 500),
      {timeout: 10000, interval: 100, timeoutMsg: 'content.js went on laying out the player for 10 s'});
  // the size once the layout is done, not before: a last restyle can change it
  const box = await browser.execute(() => {
    const iframe = document.querySelector('iframe[src*="player/index.html"]');
    return {width: iframe.clientWidth, height: iframe.clientHeight};
  });
  await browser.switchFrame(frame);
  await browser.waitUntil(() => browser.execute((box) => innerWidth === box.width && innerHeight === box.height, box),
      {timeout: 5000, interval: 100, timeoutMsg: `the player never took its iframe's size, ${box.width}x${box.height}`});
}

/**
 * Enters fullscreen with the player's button once the layout is at rest (playerAtRest).
 * A click that started nothing is clicked again; one that went elsewhere fails and says where.
 * @param {WebdriverIO.Element} frame - The player's iframe.
 * @param {WebdriverIO.Element} button - The fullscreen button.
 * @param {string} what - For the error.
 * @return {Promise<void>}
 */
async function enterFullscreenWithButton(frame, button, what) {
  await browser.execute(() => {
    if (window.__fullscreenErrors !== undefined) return;
    window.__fullscreenErrors = 0;
    document.addEventListener('fullscreenerror', () => window.__fullscreenErrors++);
    window.__clicks = [];
    window.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      const target = e.target.closest?.('.fluid_control_fullscreen') ? 'button' :
        `${e.target.tagName}.${e.target.getAttribute?.('class') || ''}`;
      window.__clicks.push(`${target} at ${e.clientX},${e.clientY} in ${innerWidth}x${innerHeight}`);
    }, true);
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (await browser.execute(() => !!document.fullscreenElement)) return;
    await playerAtRest(frame);
    const clicksBefore = await browser.execute(() => window.__clicks.length);
    await button.click();
    const started = await browser.waitUntil(() => browser.execute(() => !!document.fullscreenElement),
        {timeout: 3000, interval: 100}).then(() => true, () => false);
    if (started) {
      if (attempt > 1) console.log(`      ${what}: started on click ${attempt}`);
      return;
    }
    const clicks = await browser.execute((n) => window.__clicks.slice(n), clicksBefore);
    if (!clicks.some((c) => c.startsWith('button '))) {
      throw new Error(`${what}: the click never reached the button: ${JSON.stringify(clicks)}`);
    }
    await browser.pause(1000);
  }
  const player = await browser.execute(() => ({
    enabled: document.fullscreenEnabled,
    focus: document.hasFocus(),
    errors: window.__fullscreenErrors,
    visibility: document.visibilityState,
  }));
  await browser.switchFrame(null);
  const page = await browser.execute(() => ({
    fullscreen: !!document.fullscreenElement,
    focus: document.hasFocus(),
    allow: document.querySelector('iframe[src*="player/index.html"]')?.getAttribute('allow'),
    allowfullscreen: document.querySelector('iframe[src*="player/index.html"]')?.hasAttribute('allowfullscreen'),
  }));
  throw new Error(`${what}: ${JSON.stringify({frame: player, page})}`);
}

/**
 * Loads a page of the site, and waits until the video the player takes has data.
 * @param {string} pathname - The page.
 * @param {boolean} [embedded] - Whether the video is in the page's iframe.
 */
async function openPage(pathname, embedded = false) {
  await browser.switchToWindow(siteHandle);
  await browser.url(`${SITE}${pathname}?t=${Date.now()}`);
  if (embedded) {
    await browser.waitUntil(async () => {
      await browser.switchFrame(null);
      const frame = await browser.$('.player iframe');
      if (!(await frame.isExisting())) return false;
      await browser.switchFrame(frame);
      const ready = await browser.execute(() => document.querySelector('video')?.readyState >= 2);
      await browser.switchFrame(null);
      return ready;
    }, {timeout: 20000, timeoutMsg: `the video of ${pathname} never loaded`});
  } else {
    await browser.waitUntil(async () => inPage(() => document.querySelector('video')?.readyState >= 2),
        {timeout: 20000, timeoutMsg: `the video of ${pathname} never loaded`});
  }
  // The detection is an async webRequest event on top of the load.
  await browser.pause(500);
}

describe('A site\'s overlays around an in-page player', function() {
  before(async function() {
    const clip = fs.readFileSync(path.join(root, 'tests/e2e/fixtures/sample.mp4'));
    const serve = (port, pages) => new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const pathname = req.url.split('?')[0];
        if (pathname === '/clip.mp4') {
          res.writeHead(200, {'Content-Type': 'video/mp4', 'Content-Length': String(clip.length), 'Access-Control-Allow-Origin': '*'});
          res.end(clip);
          return;
        }
        const page = Object.entries(pages).find(([prefix]) => pathname.startsWith(prefix));
        res.writeHead(200, {'Content-Type': 'text/html'});
        // Anything else (the favicon) gets an empty page; echoing the request's path would
        // be reflected XSS to CodeQL.
        res.end(page ? page[1](Date.now()) : '<!doctype html><title>no page</title>');
      });
      server.on('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server));
    });
    servers = [
      await serve(SITE_PORT, {'/bar': barPage, '/shadow': shadowPage, '/stage': stagePage, '/veil': veilPage, '/dialog': dialogPage, '/embedding': embeddingPage}),
      await serve(EMBED_PORT, {'/embed': embedPage}),
    ];

    await browser.url(OPENER_URL);
    await browser.execute((u) => void window.open(u, '_blank'), ORIGIN + '/player/index.html');
    await browser.waitUntil(async () => {
      for (const handle of await browser.getWindowHandles()) {
        await browser.switchToWindow(handle);
        if ((await browser.getUrl()).startsWith(ORIGIN) && await hasExtensionApi()) {
          extHandle = handle;
          return true;
        }
      }
      return false;
    }, {timeout: 20000, timeoutMsg: 'the extension page never opened'});
    for (const handle of await browser.getWindowHandles()) {
      if (handle === extHandle) continue;
      await browser.switchToWindow(handle);
      if ((await browser.getUrl()).startsWith(OPENER_URL)) {
        siteHandle = handle;
      }
    }
    await watchContentErrors();
  });

  afterEach(async function() {
    // The next case starts with FastStream off.
    if (siteHandle && (await tabMode()) === 'on') {
      await clickToolbar();
    }
    await takeContentErrors();
  });

  after(async function() {
    await Promise.all(servers.map((server) => new Promise((r) => server.close(r))));
  });

  it('hides the site\'s bar and play button on the player, and nothing else, while the player is up', async function() {
    await openPage('/bar');
    const ids = ['controls', 'play', 'header', 'topbar'];
    expect(await visibilities(ids)).toEqual({controls: 'visible', play: 'visible', header: 'visible', topbar: 'visible'});
    await clickToolbar();
    await browser.waitUntil(async () => (await visibilities(['controls'])).controls === 'hidden',
        {timeout: 15000, timeoutMsg: 'the site\'s bar stayed over the player'}).catch(() => {});
    // They lay over FastStream's player, which took #media's place under them.
    expect(await visibilities(ids)).toEqual({controls: 'hidden', play: 'hidden', header: 'visible', topbar: 'visible'});
    expect(await inPage(() => !!Array.from(document.querySelectorAll('iframe')).find((f) => f.src.includes('player/index.html'))))
        .toBe(true);

    await inPage(() => window.leave());
    await browser.waitUntil(async () => (await visibilities(['controls'])).controls === 'visible',
        {timeout: 15000, timeoutMsg: 'the site\'s bar was not given back'}).catch(() => {});
    expect(await visibilities(ids)).toEqual({controls: 'visible', play: 'visible', header: 'visible', topbar: 'visible'});
    expect(await inPage(() => document.getElementById('controls').style.visibility)).toBe('');
    expect(await takeContentErrors()).toEqual([]);
  });

  it('hides the bar a web-component player keeps in its shadow root, while the player is up', async function() {
    // The guard sees into shadow roots: the web component's own bar does not stay over the player.
    await browser.switchToWindow(siteHandle);
    await browser.url(`${SITE}/shadow?t=${Date.now()}`);
    await browser.waitUntil(async () => inPage(() => window.shadowPart?.('main')?.readyState >= 2),
        {timeout: 20000, timeoutMsg: 'the web component\'s video never loaded'});
    await browser.pause(500);
    const state = () => inPage(() => ({
      controls: getComputedStyle(window.shadowPart('controls')).visibility,
      play: getComputedStyle(window.shadowPart('play')).visibility,
      header: getComputedStyle(document.getElementById('header')).visibility,
      topbar: getComputedStyle(document.getElementById('topbar')).visibility,
      player: !!Array.from(document.getElementById('host').shadowRoot.querySelectorAll('iframe'))
          .find((f) => f.src.includes('player/index.html')),
    }));
    await clickToolbar();
    await browser.waitUntil(async () => (await state()).controls === 'hidden',
        {timeout: 15000, timeoutMsg: 'the web component\'s bar stayed over the player'}).catch(() => {});
    expect(await state()).toEqual({controls: 'hidden', play: 'hidden', header: 'visible', topbar: 'visible', player: true});

    await inPage(() => window.leave());
    await browser.waitUntil(async () => (await state()).controls === 'visible',
        {timeout: 15000, timeoutMsg: 'the web component\'s bar was not given back'}).catch(() => {});
    expect(await state()).toMatchObject({controls: 'visible', play: 'visible', header: 'visible', topbar: 'visible'});
    expect(await takeContentErrors()).toEqual([]);
  });

  it('hides the rest of a web-component player in windowed fullscreen, and gives it back', async function() {
    // windowed fullscreen also hides the bar beside the player in its shadow root
    await browser.switchToWindow(siteHandle);
    await browser.url(`${SITE}/shadow?t=${Date.now()}`);
    await browser.waitUntil(async () => inPage(() => window.shadowPart?.('main')?.readyState >= 2),
        {timeout: 20000, timeoutMsg: 'the web component\'s video never loaded'});
    await browser.pause(500);
    // The player's first message to the page: the background has linked it to its iframe, which
    // windowed fullscreen needs.
    await inPage(() => {
      window.__playerAnnounced = false;
      window.addEventListener('message', (e) => {
        const frame = document.getElementById('host').shadowRoot.querySelector('iframe[src*="player/index.html"]');
        if (frame && frame.contentWindow === e.source) {
          window.__playerAnnounced = true;
        }
      });
    });
    await clickToolbar();
    const frame = await browser.$('#host').shadow$('iframe[src*="player/index.html"]');
    await frame.waitForExist({timeout: 15000, timeoutMsg: 'no player in the web component'});
    await browser.waitUntil(async () => inPage(() => window.__playerAnnounced === true),
        {timeout: 15000, timeoutMsg: 'the player never linked up with its iframe'});
    const toggle = async () => {
      await browser.switchFrame(await browser.$('#host').shadow$('iframe[src*="player/index.html"]'));
      await browser.waitUntil(async () => browser.execute(() => !!window.fastStream?.interfaceController),
          {timeout: 15000, timeoutMsg: 'the player never started'});
      await browser.execute(() => window.fastStream.interfaceController.toggleWindowedFullscreen());
      await browser.switchFrame(null);
      await browser.pause(1000);
    };
    const state = () => inPage(() => {
      const iframe = Array.from(document.getElementById('host').shadowRoot.querySelectorAll('iframe'))
          .find((f) => f.src.includes('player/index.html'));
      const r = iframe.getBoundingClientRect();
      return {
        controls: getComputedStyle(window.shadowPart('controls')).display,
        play: getComputedStyle(window.shadowPart('play')).display,
        header: getComputedStyle(document.getElementById('header')).display,
        player: [r.width, r.height].map(Math.round),
        window: [window.innerWidth, window.innerHeight],
      };
    });

    // the toggle reaches the content script a message later: waited for, then checked
    const settles = (display, msg) => browser.waitUntil(async () => (await state()).controls === display,
        {timeout: 15000, timeoutMsg: msg}).catch(() => {});

    await toggle();
    await settles('none', 'windowed fullscreen never hid the rest of the web component');
    const full = await state();
    expect(full).toMatchObject({controls: 'none', play: 'none', header: 'none'});
    expect(full.player).toEqual(full.window);

    await toggle();
    await settles('block', 'leaving windowed fullscreen never gave the web component back');
    expect(await state()).toMatchObject({controls: 'block', play: 'block', header: 'block'});
    expect(await takeContentErrors()).toEqual([]);
  });

  it('hides an ad over the player, and not the page wrapper under the player that holds it', async function() {
    await openPage('/stage');
    const ids = ['promo', 'nav', 'aside', 'ui'];
    expect(await visibilities(ids)).toEqual({promo: 'visible', nav: 'visible', aside: 'visible', ui: 'visible'});
    await clickToolbar();
    await browser.waitUntil(async () => (await visibilities(['promo'])).promo === 'hidden',
        {timeout: 15000, timeoutMsg: 'the ad stayed over the player'}).catch(() => {});
    expect(await visibilities(ids)).toEqual({promo: 'hidden', nav: 'visible', aside: 'visible', ui: 'visible'});

    await inPage(() => window.leave());
    await browser.waitUntil(async () => (await visibilities(['promo'])).promo === 'visible',
        {timeout: 15000, timeoutMsg: 'the ad was not given back'}).catch(() => {});
    expect(await visibilities(ids)).toEqual({promo: 'visible', nav: 'visible', aside: 'visible', ui: 'visible'});
    expect(await takeContentErrors()).toEqual([]);
  });

  it('hides a see-through veil that holds an ad over the player, though clicks pass through it', async function() {
    await openPage('/veil');
    const ids = ['veil', 'promo', 'nav'];
    expect(await visibilities(ids)).toEqual({veil: 'visible', promo: 'visible', nav: 'visible'});
    await clickToolbar();
    await browser.waitUntil(async () => (await visibilities(['promo'])).promo === 'hidden',
        {timeout: 15000, timeoutMsg: 'the ad stayed over the player'}).catch(() => {});
    // Found through the ad, the veil goes with it.
    expect(await visibilities(ids)).toEqual({veil: 'hidden', promo: 'hidden', nav: 'visible'});

    await inPage(() => window.leave());
    await browser.waitUntil(async () => (await visibilities(['veil'])).veil === 'visible',
        {timeout: 15000, timeoutMsg: 'the veil was not given back'}).catch(() => {});
    expect(await visibilities(ids)).toEqual({veil: 'visible', promo: 'visible', nav: 'visible'});
    expect(await takeContentErrors()).toEqual([]);
  });

  it('leaves a dialog the site opens over the player alone', async function() {
    await openPage('/dialog');
    await clickToolbar();
    await browser.waitUntil(async () => (await visibilities(['promo'])).promo === 'hidden',
        {timeout: 15000, timeoutMsg: 'the ad stayed over the player'});
    await inPage(() => window.openDialog());
    await browser.waitUntil(async () => (await visibilities(['lateAd'])).lateAd === 'hidden',
        {timeout: 15000, timeoutMsg: 'the guard never looked again after the dialog opened'});
    // The whole page's layer with a dialog in it, hidden like an ad layer, left the user
    // no dialog to see while clicks went through its backdrop.
    expect(await visibilities(['modal', 'backdrop', 'dialog', 'promo'])).toEqual(
        {modal: 'visible', backdrop: 'visible', dialog: 'visible', promo: 'hidden'});
    expect(await takeContentErrors()).toEqual([]);
  });

  it('hides the embedding page\'s bar over a full-page embed while its player is up', async function() {
    await openPage('/embedding', true);
    expect(await visibilities(['bar'])).toEqual({bar: 'visible'});
    await clickToolbar();
    await browser.waitUntil(async () => (await visibilities(['bar'])).bar === 'hidden',
        {timeout: 15000, timeoutMsg: 'the embedding page\'s bar stayed over the player'}).catch(() => {});
    expect(await visibilities(['bar'])).toEqual({bar: 'hidden'});
    // The player is in the embed.
    await browser.switchFrame(await browser.$('.player iframe'));
    expect(await browser.execute(() => !!Array.from(document.querySelectorAll('iframe')).find((f) => f.src.includes('player/index.html'))))
        .toBe(true);
    await browser.switchFrame(null);

    await inPage(() => window.leave());
    await browser.waitUntil(async () => (await visibilities(['bar'])).bar === 'visible',
        {timeout: 15000, timeoutMsg: 'the embedding page\'s bar was not given back'}).catch(() => {});
    expect(await visibilities(['bar'])).toEqual({bar: 'visible'});
    expect(await takeContentErrors()).toEqual([]);
  });

  it('gives the embedding page\'s bar back when the embed\'s own page goes elsewhere', async function() {
    // The iframe stayed (same src) while its page went to one with no
    // video, the player with it, and the bar over the embed stayed hidden for the page's life.
    await openPage('/embedding', true);
    await clickToolbar();
    await browser.waitUntil(async () => (await visibilities(['bar'])).bar === 'hidden',
        {timeout: 15000, timeoutMsg: 'the embedding page\'s bar stayed over the player'}).catch(() => {});
    expect(await visibilities(['bar'])).toEqual({bar: 'hidden'});

    await browser.switchFrame(await browser.$('.player iframe'));
    await browser.execute(() => {
      location.href = '/elsewhere';
    });
    await browser.switchFrame(null);
    await browser.waitUntil(async () => (await visibilities(['bar'])).bar === 'visible',
        {timeout: 15000, timeoutMsg: 'the bar stayed hidden after the embed went elsewhere'}).catch(() => {});
    expect(await visibilities(['bar'])).toEqual({bar: 'visible'});
    expect(await takeContentErrors()).toEqual([]);
  });

  // The bar hides after fullscreen is left and entered again with its button
  // (player-controls.e2e.mjs forces the lost mouseleave).
  it('hides the player\'s bar after fullscreen was left and entered again with its button', async function() {
    await openPage('/bar');
    await clickToolbar();
    let frame;
    await browser.waitUntil(async () => {
      await browser.switchFrame(null);
      frame = await browser.$('iframe[src*="player/index.html"]');
      return frame.isExisting();
    }, {timeout: 15000, timeoutMsg: 'the player never came up'});
    await browser.switchFrame(frame);
    // The video loaded, not only the interface: setting the source resets the player's state.
    await browser.waitUntil(() => browser.execute(() => !!window.fastStream?.source &&
        window.fastStream.player?.getVideo?.()?.readyState >= 1),
    {timeout: 15000, timeoutMsg: 'the player never loaded its video'});
    // The real video stays paused while the player's state says it plays, and loops: its end cannot
    // pause the player.
    await browser.execute(() => {
      const ic = window.fastStream.interfaceController;
      const pause = ic.pause.bind(ic);
      window.__pauses = [];
      ic.pause = () => {
        window.__pauses.push(new Error().stack.split('\n').slice(1, 6).join(' < '));
        return pause();
      };
      const video = window.fastStream.player.getVideo();
      video.loop = true;
      video.pause();
    });
    await browser.waitUntil(() => browser.execute(() => window.fastStream.player.getVideo().paused),
        {timeout: 5000, timeoutMsg: 'the video did not pause'});
    await browser.execute(() => {
      window.fastStream.interfaceController.hideBigPlayButton();
      window.fastStream.state.playing = true;
    });
    const fullscreen = await browser.$('.mainplayer .fluid_control_fullscreen');
    await enterFullscreenWithButton(frame, fullscreen, 'fullscreen never started');
    await browser.pause(500);
    await browser.keys(['Escape']);
    await browser.waitUntil(() => browser.execute(() => !document.fullscreenElement),
        {timeout: 5000, timeoutMsg: 'Escape never left fullscreen'});
    // The page leaves it after the player's frame: a request before that was refused.
    await browser.switchFrame(null);
    await browser.waitUntil(() => browser.execute(() => !document.fullscreenElement),
        {timeout: 5000, timeoutMsg: 'the page never left fullscreen'});
    await browser.switchFrame(frame);
    // Leaving fullscreen resized the page: content.js lays the player out again (playerAtRest).
    await enterFullscreenWithButton(frame, fullscreen, 'fullscreen never started again');
    await browser.pause(3000);
    try {
      const hidden = await browser.waitUntil(() => browser.execute(() => !window.fastStream.interfaceController.controlsVisible),
          {timeout: 4000}).then(() => true, () => false);
      if (!hidden) {
        // what holds the bar up (queueControlsHide's checks), for the report
        const why = await browser.execute(() => {
          const ic = window.fastStream.interfaceController;
          const controls = document.querySelector('.mainplayer .fluid_controls_container');
          const active = document.activeElement;
          return {
            focusingControls: ic.focusingControls,
            mouseOverControls: ic.mouseOverControls,
            hover: controls.matches(':hover'),
            bigPlay: ic.isBigPlayButtonVisible(),
            playing: ic.state.playing,
            toolsCanHide: ic.toolManager.canHideControls(),
            windowOpen: ['options_container', 'subui_container', 'linkui_container']
                .filter((name) => document.querySelector(`.mainplayer .${name}`)?.style.display !== 'none'),
            hideQueued: !!ic.hideControlBarTimeout,
            fullscreen: !!document.fullscreenElement,
            active: active ? `${active.tagName}.${active.className}` : null,
            video: (({paused, ended, currentTime}) => ({paused, ended, currentTime}))(window.fastStream.player?.getVideo?.() ?? {}),
            pauses: window.__pauses,
          };
        });
        throw new Error(`the bar stayed up in fullscreen: ${JSON.stringify(why)}`);
      }
    } finally {
      await browser.execute(() => document.fullscreenElement && document.exitFullscreen());
      await browser.switchFrame(null);
    }
  });
});
