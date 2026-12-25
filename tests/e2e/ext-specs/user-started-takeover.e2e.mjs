// A video the user starts in the page's own player, which FastStream then takes over: its player plays on with no
// second click and gets the keyboard the page's player had, so F goes fullscreen at once (content.js
// userStartedTakeover, USER_STARTED_PLAYER). A video nobody started opens paused and leaves the keyboard where it is.
// And reading the page player's quality menu never presses anything else of the player: Video.js's hidden
// "captions settings" item opened its caption dialog in the page (page-quality-control.js openers).
import http from 'node:http';

import {browser, expect} from '@wdio/globals';

import {setOptions} from '../extension-page.mjs';
import {NPM_FILE_TYPES, checkLibraryFiles, playerLibraryFile} from '../npmPackages.mjs';

const PORT = 41871;
const SITE = `http://127.0.0.1:${PORT}`;
// The same server under another name: a hoster's embed in a frame of another origin.
const HOSTER = `http://localhost:${PORT}`;
let server;

const VTT = 'WEBVTT\n\n00:00.000 --> 00:05.000\nHello\n';

/**
 * The pages, each around the harness's MP4.
 * @param {string} file - The video.
 * @return {Object<string, string>} Pages by path.
 */
function pages(file) {
  // As Video.js does: the file is set on the press, and play() only once it has loaded, after FastStream took it.
  // Some players take their play button out on the press; on a slow hoster play() comes after FastStream's player asked.
  const loadOnPress = (button, takenOut = false) => `<script>
  document.getElementById('${button}').addEventListener('click', (e) => {
    const video = document.getElementById('v');
    if (video.src) return;${takenOut ? '\n    e.currentTarget.remove();' : ''}
    video.addEventListener('loadedmetadata', () => setTimeout(() => video.play().catch(() => {}), ${takenOut ? 2000 : 0}),
        {once: true});
    video.src = '${file}';
  });
</script>`;
  return {
    // A hoster's embed: the player fills the page, its play button over it (FastStream lays its player over all).
    '/full': `<!doctype html><title>a hoster's embed</title>
<style>html, body { margin: 0; height: 100%; background: #000 }</style>
<video id="v" style="display: block; width: 100vw; height: 100vh"></video>
<button id="play" style="position: fixed; left: 40%; top: 40%; width: 160px; height: 80px">Play</button>
${loadOnPress('play')}`,
    // A player in a page with more around it (FastStream's player takes its place), its play button gone on the press
    // and its play() late.
    '/embedded': `<!doctype html><title>a video page</title>
<h1>A video</h1>
<div id="box" style="position: relative; width: 640px; height: 360px">
  <video id="v" style="display: block; width: 640px; height: 360px"></video>
  <button id="play" style="position: absolute; left: 260px; top: 150px; width: 120px; height: 60px">Play</button>
</div>
<p>Text below the player.</p>
${loadOnPress('play', true)}`,
    // A site that shows the hoster's embed in its page.
    '/host': `<!doctype html><title>a site</title>
<h1>A film</h1>
<iframe id="embed" src="${HOSTER}/full" width="800" height="450" allow="autoplay; fullscreen" allowfullscreen
  frameborder="0"></iframe>`,
    // A preview that plays muted by itself, nobody pressed anything.
    '/muted': `<!doctype html><title>a preview</title>
<h1>A preview</h1>
<video id="v" muted autoplay style="display: block; width: 640px; height: 360px" src="${file}"></video>`,
    // A player of its own whose menu is made on a click: its Settings button names a state in a data-* value,
    // beside controls that are something else's (a class with underscores, a name beside a data-quality, a span in a menu's item, a button in
    // a shadow root inside a menu).
    '/custom': `<!doctype html><title>a player of its own</title>
<div id="player" style="position: relative; width: 800px; height: 450px">
  <video id="v" preload="auto" style="display: block; width: 800px; height: 450px" src="${file}"></video>
  <div class="bar">
    <button id="settings" aria-label="Settings" data-state="pause"></button>
    <button id="caption" class="caption_settings"></button>
    <button id="download" aria-label="Download" data-quality="720"></button>
    <button id="mixed" class="video-quality-settings" aria-label="Audio and video settings"></button>
    <div id="item" role="menuitem"><span title="Settings"></span></div>
    <div role="menu"><div id="host"></div></div>
  </div>
</div>
<script>
  window.pressed = [];
  const note = (id) => () => window.pressed.push(id);
  for (const id of ['settings', 'caption', 'download', 'mixed', 'item']) document.getElementById(id).addEventListener('click', note(id));
  const root = document.getElementById('host').attachShadow({mode: 'open'});
  root.innerHTML = '<button aria-label="Settings"></button>';
  root.querySelector('button').addEventListener('click', note('shadow'));
</script>`,
    // Video.js with a captions track and no quality menu: its captions menu holds a hidden "captions settings" item.
    '/videojs': `<!doctype html><title>a Video.js page</title>
<link rel="stylesheet" href="/npm/video.js/dist/video-js.min.css">
<video id="v" class="video-js" controls preload="auto" width="800" height="450">
  <source src="${file}" type="video/mp4">
  <track kind="captions" src="/subs.vtt" srclang="en" label="English">
</video>
<script src="/npm/video.js/dist/video.min.js"></script>
<script>
  videojs('v');
  // The menu is looked for: FastStream moves the mouse over the player (page-quality-control.js wake).
  document.addEventListener('mousemove', (e) => {
    if (!e.isTrusted) window.menuLookedFor = true;
  }, true);
</script>`,
  };
}

/** One tab, the page's: the welcome tab of a fresh temporary add-on opens at no fixed moment. */
async function oneTab() {
  await browser.switchFrame(null);
  const handles = await browser.getWindowHandles();
  for (const handle of handles.slice(1)) {
    await browser.switchToWindow(handle);
    await browser.closeWindow();
  }
  await browser.switchToWindow(handles[0]);
}

/**
 * Waits for FastStream's player in the page, and switches into it.
 * @param {string} what - For the failure message.
 */
async function intoPlayer(what) {
  await browser.switchFrame(null);
  await browser.waitUntil(() => browser.$('iframe[src*="player/index.html"]').isExisting(),
      {timeout: 30000, timeoutMsg: `FastStream never took ${what}`});
  await browser.switchFrame(await browser.$('iframe[src*="player/index.html"]'));
}

/** @return {Promise<?{paused: boolean, time: number, readyState: number, keyboard: boolean}>} The player's video. */
const playerState = () => browser.execute(() => {
  const video = window.fastStream?.player?.getVideo?.();
  return video ? {paused: video.paused, time: video.currentTime, readyState: video.readyState, keyboard: document.hasFocus()} : null;
});

/**
 * Starts the page's player as the user does, then checks FastStream's: playing by itself, with the keyboard, F
 * going fullscreen and back.
 * @param {string} path - The page.
 * @param {string} what - For the messages.
 */
async function startedByUser(path, what) {
  await browser.url('about:blank');
  await browser.url(SITE + path);
  await oneTab();
  await browser.$('#play').click();
  await intoPlayer(what);
  let state = null;
  await browser.waitUntil(async () => {
    state = await playerState();
    return !!state && !state.paused && state.time > 0.5;
  }, {timeout: 30000, interval: 250}).catch(() => {});
  expect({playing: !!state && !state.paused && state.time > 0.5, keyboard: !!state?.keyboard})
      .toEqual({playing: true, keyboard: true});

  // The key where the keyboard is, with no click in FastStream's player before.
  await browser.switchFrame(null);
  await browser.keys(['f']);
  await browser.waitUntil(() => browser.execute(() => document.fullscreenElement?.tagName === 'IFRAME' &&
      document.fullscreenElement.src.includes('player/index.html')),
  {timeout: 10000, timeoutMsg: `${what}: F did not reach FastStream's player`});
  await browser.keys(['f']);
  await browser.waitUntil(() => browser.execute(() => !document.fullscreenElement),
      {timeout: 10000, timeoutMsg: `${what}: F did not leave the fullscreen`});
}

describe('A video the user started in the page, taken over by FastStream', function() {
  before(async function() {
    // Fetched from npm before any page waits for it.
    await playerLibraryFile('video.js/dist/video.min.js');
    const routes = pages(globalThis.__EXT_FIXTURE_MP4__);
    server = http.createServer(async (req, res) => {
      const {pathname} = new URL(req.url, SITE);
      try {
        if (pathname.startsWith('/npm/')) {
          const body = await playerLibraryFile(decodeURIComponent(pathname.slice('/npm/'.length)));
          res.writeHead(body === null ? 404 : 200, {'Content-Type': NPM_FILE_TYPES[pathname.split('.').pop()] || 'application/octet-stream'});
          return res.end(body ?? '');
        }
        if (pathname === '/subs.vtt') {
          res.writeHead(200, {'Content-Type': 'text/vtt'});
          return res.end(VTT);
        }
        const page = Object.hasOwn(routes, pathname) ? routes[pathname] : null;
        res.writeHead(page ? 200 : 404, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(page || '');
      } catch (e) {
        // Told in the spec's log, not to the page (CodeQL js/xss-through-exception, js/stack-trace-exposure).
        console.error(e);
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
    await setOptions({autoEnableURLs: [SITE, HOSTER]});
  });

  after(async function() {
    await browser.switchFrame(null);
    await setOptions({});
    await new Promise((resolve) => server.close(resolve));
    checkLibraryFiles();
  });

  it('plays on in a player laid over the page, and F goes fullscreen without a click in it', async function() {
    await startedByUser('/full', 'the embed\'s player');
  });

  it('plays on in a player in the page\'s place, and F goes fullscreen without a click in it', async function() {
    await startedByUser('/embedded', 'the page\'s player');
  });

  it('plays on in a hoster\'s embed in a site\'s frame, which F makes fullscreen without a click in it', async function() {
    await browser.url('about:blank');
    await browser.url(SITE + '/host');
    await oneTab();
    const embed = await browser.$('#embed');
    await browser.switchFrame(embed);
    await browser.$('#play').click();
    await browser.waitUntil(() => browser.$('iframe[src*="player/index.html"]').isExisting(),
        {timeout: 30000, timeoutMsg: 'FastStream never took the embed\'s player'});
    await browser.switchFrame(await browser.$('iframe[src*="player/index.html"]'));
    let state = null;
    await browser.waitUntil(async () => {
      state = await playerState();
      return !!state && !state.paused && state.time > 0.5 && state.keyboard;
    }, {timeout: 30000, interval: 250}).catch(() => {});
    expect({playing: !!state && !state.paused && state.time > 0.5, keyboard: !!state?.keyboard})
        .toEqual({playing: true, keyboard: true});
    // WebDriver sends no key two frames deep from the top: it goes where the keyboard is, in the player.
    await browser.keys(['f']);
    await browser.switchFrame(null);
    await browser.waitUntil(() => browser.execute(() => document.fullscreenElement?.id === 'embed'),
        {timeout: 10000, timeoutMsg: 'F did not reach FastStream\'s player in the embed'});
    await browser.execute(() => document.exitFullscreen());
    await browser.waitUntil(() => browser.execute(() => !document.fullscreenElement), {timeout: 10000});
  });

  it('leaves a video nobody started paused, and the keyboard with the page', async function() {
    await browser.url('about:blank');
    await browser.url(SITE + '/muted');
    await oneTab();
    await intoPlayer('the preview');
    let state = null;
    await browser.waitUntil(async () => {
      state = await playerState();
      return !!state && state.readyState >= 2;
    }, {timeout: 30000, interval: 250, timeoutMsg: 'the preview never loaded in FastStream\'s player'});
    // Time for a start that should not come.
    await browser.pause(2000);
    state = await playerState();
    expect({paused: state?.paused, keyboard: state?.keyboard}).toEqual({paused: true, keyboard: false});
  });

  it('opens only the page player\'s own Settings while reading its menu, none of its other controls', async function() {
    await browser.url('about:blank');
    await browser.url(SITE + '/custom');
    await oneTab();
    await intoPlayer('the page\'s own player');
    await browser.switchFrame(null);
    // The menu is looked for as the file is detected: the Settings button first, then the next control 1.5 s on.
    await browser.waitUntil(() => browser.execute(() => window.pressed.includes('settings') && window.pressed.includes('mixed')),
        {timeout: 20000, timeoutMsg: 'the Settings button was never opened'});
    await browser.pause(6000);
    expect(await browser.execute(() => [...new Set(window.pressed)].sort())).toEqual(['mixed', 'settings']);
  });

  it('leaves the page player\'s other controls alone while reading its menu: Video.js\'s captions dialog stays shut', async function() {
    await browser.url('about:blank');
    await browser.url(SITE + '/videojs');
    await oneTab();
    await browser.waitUntil(() => browser.$('.vjs-texttrack-settings').isExisting(),
        {timeout: 30000, timeoutMsg: 'Video.js never made its captions menu'});
    await intoPlayer('the Video.js player');
    await browser.switchFrame(null);
    // The menu is read as the file is detected: its controls get 1.5 s to show, each opened menu as long.
    const opened = [];
    for (let i = 0; i < 16; i++) {
      const dialog = await browser.execute(() => {
        const settings = document.querySelector('.vjs-text-track-settings');
        return settings && !settings.classList.contains('vjs-hidden') ? settings.className : null;
      });
      if (dialog) opened.push(dialog);
      await browser.pause(500);
    }
    expect({lookedFor: await browser.execute(() => window.menuLookedFor === true), opened})
        .toEqual({lookedFor: true, opened: []});
  });
});
