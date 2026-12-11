// Verification run, not a CI test (.claude/skills/verify-faststream): how much RAM Firefox holds, process by process,
// while a page with FastStream's player holds VERIFY_TARGET_MB of video and after the page closes or reloads
// (VERIFY_MODE). Logs each reading and writes them to output/verify/ as JSON.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {browser} from '@wdio/globals';

import {inExtensionPage} from '../extension-page.mjs';
import {loopedPlaylist} from '../loopedPlaylist.mjs';

const PORT = 41950;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SEGMENTS = path.resolve(import.meta.dirname, '../fixtures/hls-ts');
const OUT = path.resolve(import.meta.dirname, '../../../output/verify');
const MODE = process.env.VERIFY_MODE === 'reload' ? 'reload' : 'close';
const TARGET = Number(process.env.VERIFY_TARGET_MB || 100) * 1e6;
const KEEP_S = Number(process.env.VERIFY_KEEP_S ?? 20);
const WATCH_S = Number(process.env.VERIFY_WATCH_S || 60);
// The fixture is about 0.26 MB a second.
const SECONDS = Math.ceil(TARGET / 0.25e6 / 9) * 9 + 90;
const PLAYER_FRAME = 'iframe[src*="player/index.html"]';

/** @type {http.Server} */
let server;
/** @type {Array<Object>} */
const readings = [];

/**
 * Every Firefox process's memory now, logged and kept for the evidence file.
 * @param {string} label
 * @return {Promise<void>}
 */
async function reading(label) {
  const handle = await browser.getWindowHandle();
  await browser.setMozContext('chrome');
  const processes = await browser.executeScript(`return ChromeUtils.requestProcInfo().then((p) => [
    {type: 'parent', memory: p.memory},
    ...p.children.map((c) => ({type: c.type, memory: c.memory, origin: c.origin || ''}))])`, []);
  await browser.setMozContext('content');
  await browser.switchToWindow(handle);
  const mb = (bytes) => Math.round(bytes / 1e6);
  const total = processes.reduce((sum, p) => sum + p.memory, 0);
  const parent = processes.find((p) => p.type === 'parent').memory;
  readings.push({
    label,
    totalMB: mb(total),
    parentMB: mb(parent),
    processes: processes.map((p) => ({type: p.type, origin: p.origin, mb: mb(p.memory)})),
  });
  const big = processes.filter((p) => p.memory > 50e6 && p.type !== 'parent')
      .map((p) => `${p.type}${p.origin ? `(${p.origin})` : ''}=${mb(p.memory)}`);
  console.log(`      [${label}] total=${mb(total)} MB  parent=${mb(parent)}  ${big.join('  ')}`);
}

/**
 * about:memory's "Minimize memory usage", for every process.
 * @return {Promise<void>}
 */
async function minimizeMemory() {
  const handle = await browser.getWindowHandle();
  await browser.setMozContext('chrome');
  await browser.executeScript(`return new Promise((done) => {
    Services.obs.notifyObservers(null, 'child-mmu-request');
    Cc['@mozilla.org/memory-reporter-manager;1'].getService(Ci.nsIMemoryReporterManager)
      .minimizeMemoryUsage(() => done(true));
  })`, []);
  await browser.setMozContext('content');
  await browser.switchToWindow(handle);
}

/**
 * Switches into the watch page's player frame.
 * @return {Promise<boolean>} Whether the page has one.
 */
async function intoPlayer() {
  await browser.switchFrame(null);
  if (!(await browser.$(PLAYER_FRAME).isExisting())) return false;
  await browser.switchFrame(await browser.$(PLAYER_FRAME));
  return true;
}

/** @return {Promise<number>} Bytes the page's player holds in RAM; 0 without one. */
async function playerRam() {
  if (!(await intoPlayer())) return 0;
  return browser.execute(() => window.fastStream?.downloadManager?.ramBytes?.() || 0).catch(() => 0);
}

/**
 * Takes readings until WATCH_S after `since`.
 * @param {number} since - Date.now() of the close or reload.
 * @param {string} what - 'closed' or 'reloaded'.
 * @return {Promise<void>}
 */
async function watch(since, what) {
  for (const at of [1, 5, 15, 30, 45, 60, 90, 120, 180].filter((s) => s <= WATCH_S)) {
    await browser.pause(Math.max(0, since + at * 1000 - Date.now()));
    await reading(`${what} +${at}s`);
  }
}

describe(`verify: Firefox's RAM after a page with FastStream ${MODE === 'reload' ? 'reloads' : 'closes'}`, function() {
  before(async function() {
    const playlist = loopedPlaylist(SECONDS, '/seg/', {unique: true});
    server = http.createServer((req, res) => {
      const url = new URL(req.url, ORIGIN);
      const headers = {'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin'};
      if (url.pathname === '/watch') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
        res.end(`<!doctype html><title>watch</title><video muted style="width: 640px; height: 360px"></video>` +
          `<script>fetch("${ORIGIN}/long.m3u8");</script>`);
        return;
      }
      if (url.pathname === '/long.m3u8') {
        res.writeHead(200, {...headers, 'Content-Type': 'application/vnd.apple.mpegurl'});
        res.end(playlist);
        return;
      }
      const name = url.pathname.startsWith('/seg/') && path.basename(url.pathname);
      const file = name && /^seg-\d+\.ts$/.test(name) && path.join(SEGMENTS, name);
      if (!file || !fs.existsSync(file)) {
        res.writeHead(404, headers);
        res.end();
        return;
      }
      res.writeHead(200, {...headers, 'Content-Type': 'video/mp2t'});
      res.end(fs.readFileSync(file));
    });
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(PORT, '127.0.0.1', resolve);
    });
  });

  after(async function() {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.mkdirSync(OUT, {recursive: true});
    const file = path.join(OUT, `ram-${MODE}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify({mode: MODE, targetMB: TARGET / 1e6, keepS: KEEP_S, readings}, null, 2));
    console.log(`      evidence: ${file}`);
  });

  it('logs every process\'s memory before, while and after', async function() {
    await inExtensionPage((options, done) => {
      chrome.storage.local.set({options: JSON.stringify(options)}, () => {
        chrome.runtime.sendMessage({type: 'LOAD_OPTIONS'}, () => {
          void chrome.runtime.lastError;
          setTimeout(() => done(true), 500);
        });
      });
    }, {
      autoEnableURLs: [ORIGIN + '/'],
      ramBudget: Math.max(1.5e9, TARGET * 1.3),
      bufferToDisk: true,
      downloadAll: true,
      maxVideoSize: -1,
      bufferAhead: 7200,
      storeProgress: false,
      bufferKeep: KEEP_S,
      storageVersion: 1,
    });
    const handles = await browser.getWindowHandles();
    const opener = handles[0];
    await browser.switchToWindow(opener);
    await reading('before');
    await browser.newWindow(`${ORIGIN}/watch`);
    let page = null;
    await browser.waitUntil(async () => {
      for (const handle of await browser.getWindowHandles()) {
        if (handles.includes(handle)) continue;
        await browser.switchToWindow(handle);
        if ((await browser.getUrl()).endsWith('/watch')) {
          page = handle;
          return true;
        }
      }
      return false;
    }, {timeout: 20000, interval: 250, timeoutMsg: 'no watch tab'});
    await browser.waitUntil(intoPlayer, {timeout: 30000, interval: 500, timeoutMsg: 'FastStream never took the page'});
    let ram = 0;
    const started = Date.now();
    await browser.waitUntil(async () => (ram = await playerRam()) >= TARGET,
        {timeout: 240000, interval: 1000, timeoutMsg: `the player reached only ${ram} bytes in RAM`});
    console.log(`      the player holds ${Math.round(ram / 1e6)} MB in RAM after ${Math.round((Date.now() - started) / 1000)} s`);
    await browser.pause(3000);
    await browser.switchFrame(null);
    await reading('player open');
    await browser.switchToWindow(page);
    if (MODE === 'reload') {
      await browser.refresh();
      const reloaded = Date.now();
      await browser.waitUntil(async () => (ram = await playerRam()) > 0,
          {timeout: 60000, interval: 500, timeoutMsg: 'no player after the reload'});
      console.log(`      the reloaded player took back ${Math.round(ram / 1e6)} MB`);
      await browser.switchFrame(null);
      await watch(reloaded, 'reloaded');
      console.log(`      the reloaded player holds ${Math.round((await playerRam()) / 1e6)} MB at the end`);
      await browser.switchFrame(null);
    } else {
      await browser.closeWindow();
      await browser.switchToWindow(opener);
      await watch(Date.now(), 'closed');
    }
    await minimizeMemory();
    await browser.pause(5000);
    await reading('after minimize');
  });
});
