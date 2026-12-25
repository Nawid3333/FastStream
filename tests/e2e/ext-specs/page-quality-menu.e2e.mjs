// A page whose player makes a file only of the quality picked in its own menu: FastStream reads the
// menu (page-quality-control.js), plays the best it offers, and switches through it.
//
// A hoster's player as cineby's "Simplify" source has it: one encrypted link per quality, only the
// one picked is turned into a file; controls that leave the page when the mouse rests; a gear,
// then a "Quality" row, then the list, each built only on its click; Escape closes nothing; a new
// <video> for each file; and a "1080p" that is the 480p file. Here the page makes a link on the
// click, as that one decrypts it; each entry is a button in a wrapper of its own, the list slides in
// by animation frames, closed there the menu opens there again, and a small teaser video plays beside
// the player.

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {browser, expect} from '@wdio/globals';

import {h264Encoder} from '../buildFixtures.mjs';
import {inExtensionPage} from '../extension-page.mjs';
import {byteRange, sendFile} from '../serveFile.mjs';
import {EXTENSION_UUID} from '../wdio.extension.conf.mjs';

const PORT = 41969;
const SITE = `http://127.0.0.1:${PORT}`;
const HOSTER = `http://localhost:${PORT}`;
const FIXTURES = path.resolve(import.meta.dirname, '../fixtures');

let server;
let workDir;
// The first file FastStream played.
let first;
const files = {};

/**
 * One quality of the film: the long fixture's first 30 s at a height.
 * @param {string} name
 * @param {Array<string>} args - ffmpeg's arguments for the video.
 * @return {string} Its path.
 */
function makeQuality(name, args) {
  const file = path.join(workDir, name);
  const {status, stderr} = spawnSync('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-i',
    path.join(FIXTURES, 'long-av.mp4'),
    '-t',
    '30',
    ...args,
    '-c:a',
    'copy',
    '-movflags',
    '+faststart',
    file,
  ], {
    encoding: 'utf8',
  });
  if (status !== 0) throw new Error(`could not write ${name} with ffmpeg: ${stderr}`);
  return file;
}

/**
 * The hoster's embed page and its player.
 * @return {string}
 */
function embedPage() {
  return `<!doctype html><title>hoster</title>
  <body style="margin:0;background:#000">
  <div id="player" style="position:relative;width:640px;height:360px">
    <div class="screen" style="width:100%;height:100%"></div>
  </div>
  <video id="teaser" muted autoplay loop width="160" height="90" src="/media/240.mp4?key=teaser"></video>
  <script>
    const QUALITIES = [['Auto', '240'], ['240p', '240'], ['360p', '360'], ['1080p', '480']];
    let current = 1;
    const player = document.getElementById('player');
    const screen = player.querySelector('.screen');
    let controls = null;
    let panel = null;
    // The menu stands on its list, until its controls leave.
    let onList = false;
    let idle = 0;
    function mount() {
      screen.textContent = '';
      const video = document.createElement('video');
      video.muted = true;
      video.autoplay = true;
      video.preload = 'auto';
      video.style.cssText = 'width:100%;height:100%';
      video.src = '/media/' + QUALITIES[current][1] + '.mp4?key=' + Math.random().toString(36).slice(2);
      screen.appendChild(video);
      window.picked = QUALITIES[current][0];
    }
    function closePanel() {
      panel?.remove();
      panel = null;
    }
    function item(label, selected, onClick) {
      const el = document.createElement('div');
      el.className = 'option';
      el.innerHTML = '<button type="button"><span></span>' + (selected ? '<svg class="check" width="10" height="10"></svg>' : '') + '</button>';
      el.querySelector('span').textContent = label;
      el.firstChild.addEventListener('click', onClick);
      return el;
    }
    function showList() {
      onList = true;
      panel.textContent = '';
      QUALITIES.forEach(([label], i) => panel.appendChild(item(label, i === current, () => {
        onList = false;
        closePanel();
        // The one in use loads nothing anew.
        if (i === current) return;
        current = i;
        mount();
      })));
    }
    // As framer-motion: its first frame sets the start, a later one ends it.
    function slideToList() {
      let start = 0;
      const frame = (now) => {
        start ||= now;
        if (now - start < 150) requestAnimationFrame(frame);
        else if (panel) showList();
      };
      requestAnimationFrame(frame);
    }
    function openPanel() {
      panel = document.createElement('div');
      panel.setAttribute('role', 'menu');
      panel.style.cssText = 'position:absolute;right:0;bottom:40px;width:200px';
      for (const [name, value, onClick] of [['Speed', 'Normal', () => {}], ['Quality', QUALITIES[current][0], slideToList]]) {
        const row = document.createElement('div');
        row.tabIndex = 0;
        row.className = 'row';
        row.innerHTML = '<span></span><span></span>';
        row.children[0].textContent = name;
        row.children[1].textContent = value;
        row.addEventListener('click', onClick);
        panel.appendChild(row);
      }
      if (onList) showList();
      player.appendChild(panel);
    }
    function showControls() {
      clearTimeout(idle);
      idle = setTimeout(() => {
        if (panel) return;
        controls?.remove();
        controls = null;
        onList = false;
      }, 2000);
      if (controls) return;
      controls = document.createElement('div');
      controls.style.cssText = 'position:absolute;left:0;right:0;bottom:0;height:40px';
      const gear = document.createElement('button');
      gear.setAttribute('aria-label', 'Settings');
      gear.innerHTML = '<svg width="16" height="16"><circle cx="8" cy="8" r="6"></circle></svg>';
      gear.addEventListener('click', () => (panel ? closePanel() : setTimeout(openPanel, 150)));
      controls.appendChild(gear);
      player.appendChild(controls);
    }
    player.addEventListener('mousemove', showControls);
    mount();
  </script>`;
}

/**
 * Into FastStream's player in the hoster's iframe, once it plays.
 * @return {Promise<void>}
 */
async function enterPlayer() {
  const selector = 'iframe[src*="player/index.html"]';
  await browser.waitUntil(async () => {
    await browser.switchFrame(null);
    await browser.switchFrame(await browser.$('#hoster'));
    return browser.$(selector).isExisting();
  }, {timeout: 30000, interval: 500, timeoutMsg: 'FastStream never replaced the hoster\'s video'});
  await browser.switchFrame(await browser.$(selector));
  await browser.waitUntil(async () => browser.execute(() => {
    const video = window.fastStream?.player?.getVideo?.();
    return !!video && video.readyState >= 2;
  }), {timeout: 30000, interval: 250, timeoutMsg: 'the player never had a picture'});
}

/**
 * What the player plays, and what its quality menu offers.
 * @return {Promise<Object>}
 */
function playerState() {
  return browser.execute(() => {
    const client = window.fastStream;
    const video = client.player.getVideo();
    return {
      source: client.source.url,
      height: video.videoHeight,
      menu: Array.from(client.getMenuVideoLevels().values()).map((level) => level.label),
      current: client.getMenuVideoLevelID(),
      // Sources the player set up: a switch through the page's menu is one more.
      loads: client.sourceRequests,
    };
  });
}

/**
 * Waits until the player plays a file of the height.
 * @param {number} height
 * @return {Promise<Object>} Its state then.
 */
async function playingHeight(height) {
  let state;
  await browser.waitUntil(async () => {
    state = await playerState();
    return state.height === height;
  }, {timeout: 40000, interval: 250, timeoutMsg: `never played the ${height}p file`}).catch(() => {});
  console.log('      player:', JSON.stringify(state));
  return state;
}

describe('A page player that makes a file only of the quality picked in its menu', function() {
  before(async function() {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faststream-quality-menu-'));
    files['240'] = makeQuality('240.mp4', ['-vf', 'scale=426:240', '-c:v', h264Encoder('240p quality')]);
    files['360'] = makeQuality('360.mp4', ['-c:v', 'copy']);
    files['480'] = makeQuality('480.mp4', ['-vf', 'scale=854:480', '-c:v', h264Encoder('480p quality')]);

    server = http.createServer((req, res) => {
      const url = new URL(req.url, SITE);
      if (url.pathname === '/') {
        res.writeHead(200, {'Content-Type': 'text/html'});
        return res.end(`<!doctype html><title>site</title>
          <iframe id="hoster" src="${HOSTER}/embed/1" width="640" height="360" allowfullscreen frameborder="0"></iframe>`);
      }
      if (url.pathname === '/embed/1') {
        res.writeHead(200, {'Content-Type': 'text/html'});
        return res.end(embedPage());
      }
      const media = /^\/media\/(\d+)\.mp4$/.exec(url.pathname);
      const file = media && url.searchParams.get('key') ? files[media[1]] : null;
      if (file) {
        const size = fs.statSync(file).size;
        const range = byteRange(req.headers.range, size);
        if (range && range !== 'unsatisfiable') {
          res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
            'Content-Length': range.end - range.start + 1,
          });
          return sendFile(res, file, range);
        }
        res.writeHead(200, {'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': size});
        return sendFile(res, file);
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(PORT, '127.0.0.1', resolve);
    });

    await inExtensionPage((site, done) => {
      chrome.storage.local.set({options: JSON.stringify({autoEnableURLs: [site + '/']})}, () => {
        chrome.runtime.sendMessage({type: 'LOAD_OPTIONS'}, () => {
          void chrome.runtime.lastError;
          setTimeout(() => done(true), 500);
        });
      });
    }, SITE);
  });

  after(async function() {
    await browser.switchFrame(null);
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (workDir) fs.rmSync(workDir, {recursive: true, force: true});
  });

  it('lists the menu\'s qualities and plays the biggest file through it, whatever its label says', async function() {
    const started = Date.now();
    await browser.url(`${SITE}/?t=${Date.now()}`);
    await enterPlayer();
    const pictured = Date.now() - started;
    const state = await playingHeight(480);
    console.log(`      first picture ${pictured} ms after the page was asked for, the 480p file ${Date.now() - started} ms`);
    expect(state.source).toContain('/media/480.mp4?key=');
    first = state.source;
    expect(state.menu).toEqual(['240p', '360p', '1080p']);
    expect(state.current).toBe('page-quality:2');
    // Chosen before it started: no second start on the switched file (PageMenuQuality.mjs).
    expect(state.loads).toBe(1);
  });

  it('switches the page\'s player for a quality picked in FastStream\'s menu, and plays its file', async function() {
    await enterPlayer();
    await browser.execute(() => window.fastStream.setCurrentVideoLevelID('page-quality:1'));
    const state = await playingHeight(360);
    expect(state.source).toContain('/media/360.mp4?key=');
    expect(state.current).toBe('page-quality:1');
    // The page's own player picked it too, its video held paused under FastStream's.
    await browser.switchFrame(null);
    await browser.switchFrame(await browser.$('#hoster'));
    const page = await browser.execute(() => {
      // By its class: the takeover gave the box's id to FastStream's frame.
      const videos = Array.from(document.querySelectorAll('.screen video'));
      return {picked: window.picked, videos: videos.length, paused: videos.every((v) => v.paused)};
    });
    expect(page).toEqual({picked: '360p', videos: 1, paused: true});
  });

  it('switches it for a pick in mpv too, its tab hidden, and never when it plays another video than mpv', async function() {
    await enterPlayer();
    const {control, frameId} = await browser.execute(() => {
      const {qualities, pageFrameId} = window.fastStream.source;
      return {control: qualities[0].control, frameId: pageFrameId};
    });
    await browser.switchFrame(null);
    const page = await browser.getWindowHandle();
    // As the background asks for a pick in mpv (MpvMenuQuality.mjs), from a page of the add-on beside it.
    await browser.execute((url) => void window.open(url, '_blank'), `moz-extension://${EXTENSION_UUID}/player/index.html?t=${Date.now()}`);
    const answers = [];
    try {
      await browser.waitUntil(async () => {
        await browser.switchToWindow((await browser.getWindowHandles()).at(-1));
        return browser.execute(() => typeof chrome !== 'undefined' && !!chrome.tabs?.query && document.readyState === 'complete').catch(() => false);
      }, {timeout: 20000, interval: 200, timeoutMsg: 'the add-on\'s page never opened'});
      // mpv has the first file; the player went on to the 360p one above.
      for (const playing of [[`${HOSTER}/media/999.mp4`], [first]]) {
        answers.push(await browser.execute(async (site, frameId, message) => {
          const tab = (await chrome.tabs.query({})).find((open) => open.url.startsWith(site));
          return chrome.tabs.sendMessage(tab.id, message, {frameId});
        }, SITE, frameId, {type: 'PAGE_QUALITY_SELECT', ...control, playing}));
      }
      // Asked for again, its tab in front: the one in use loads nothing anew.
      const tool = await browser.getWindowHandle();
      await browser.execute((site, frameId, message) => {
        setTimeout(async () => {
          const tab = (await chrome.tabs.query({})).find((open) => open.url.startsWith(site));
          window.again = await chrome.tabs.sendMessage(tab.id, message, {frameId});
        }, 1500);
      }, SITE, frameId, {type: 'PAGE_QUALITY_SELECT', ...control, playing: [first]});
      await browser.switchToWindow(page);
      await browser.pause(10000);
      await browser.switchToWindow(tool);
      answers.push(await browser.execute(() => window.again));
    } finally {
      if (await browser.getWindowHandle() !== page) await browser.closeWindow();
      await browser.switchToWindow(page);
    }
    console.log('      answers:', JSON.stringify(answers));
    expect(answers[0]).toEqual({changed: false, error: 'another video'});
    expect(answers[1]).toEqual({url: expect.stringContaining('/media/240.mp4?key='), width: 426, height: 240, changed: true});
    expect(answers[2]).toEqual({...answers[1], changed: false});
  });
});
