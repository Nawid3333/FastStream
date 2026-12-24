// A reload keeps what the player buffered (BufferStash): handed to the background, taken back from
// RAM and OPFS within 20 s.
//
// The link is signed anew at every load (?sig=s<n>, as vidmoly does): the same file under a new
// address is found (BufferHandOff.adopt).

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {browser, expect} from '@wdio/globals';

import {inExtensionPage, setOptions} from '../extension-page.mjs';
import {loopedPlaylist} from '../loopedPlaylist.mjs';

const PORT = 41875;
const SITE = `http://127.0.0.1:${PORT}`;
const SEGMENTS = path.resolve(import.meta.dirname, '../fixtures/hls-ts');
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type',
};

let server;
let pages = 0;
let slowLoads = 0;
// When the server got the slow load (Date.now()).
let slowAskedAt = 0;
/** @type {Array<{sig: ?string, at: number}>} */
let manifests = [];
// Longer than the 3 s after which a player gone at a beforeunload with no navigation after
// it loads again (main.mjs StayedMs).
const SLOW_MS = 5000;
/** @type {Array<{sig: ?string, place: ?string, at: number}>} */
let segments = [];

/**
 * Switches into the page's player frame.
 * @return {Promise<boolean>} Whether the page has one.
 */
async function intoPlayer() {
  await browser.switchFrame(null);
  if (!(await browser.$('iframe[src*="player/index.html"]').isExisting())) {
    return false;
  }
  await browser.switchFrame(await browser.$('iframe[src*="player/index.html"]'));
  return true;
}

/**
 * The page's player's state, in its frame; player false while the page has none.
 * @return {Promise<Object>}
 */
async function playerState() {
  if (!await intoPlayer()) {
    return {player: false};
  }
  const state = await browser.execute(() => {
    const client = window.fastStream;
    const video = client?.player?.getVideo?.();
    return {
      player: true,
      client: !!client,
      url: client?.source?.url || '',
      time: client?.currentTime || 0,
      readyState: video?.readyState || 0,
      failed: !!client?.interfaceController?.failed,
      tookBack: client?.bufferTakenBack || null,
    };
  });
  await browser.switchFrame(null);
  return state;
}

/**
 * The OPFS session directories the player's frame sees (its storage, partitioned or not).
 * @return {Promise<string[]>}
 */
async function sessions() {
  if (!await intoPlayer()) {
    return [];
  }
  const names = await browser.execute(async () => {
    try {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('fsblob');
      const found = [];
      for await (const name of root.keys()) found.push(name);
      return found;
    } catch (e) {
      return [];
    }
  });
  await browser.switchFrame(null);
  return names;
}

/**
 * The files in one session directory, from the player's frame.
 * @param {string} session
 * @return {Promise<string[]>}
 */
async function sessionFiles(session) {
  if (!await intoPlayer()) {
    return [];
  }
  const names = await browser.execute(async (session) => {
    try {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('fsblob');
      const dir = await root.getDirectoryHandle(session);
      const found = [];
      for await (const name of dir.keys()) found.push(name);
      return found;
    } catch (e) {
      return [];
    }
  }, session);
  await browser.switchFrame(null);
  return names.filter((name) => name !== '_meta.json');
}

/**
 * The session directories, read from an extension page: with no player in the tab.
 * @return {Promise<string[]>}
 */
const sessionsFromExtension = () => inExtensionPage(async (arg, done) => {
  try {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('fsblob');
    const found = [];
    for await (const name of root.keys()) found.push(name);
    done(found);
  } catch (e) {
    done([]);
  }
}, null);

/** What a reload may ask for again under its new link: the parts asked for before one of them proved the kept ones. */
const fewOf = (buffered) => buffered.size / 2;

/**
 * Waits until the reloaded player took back all it was handed but those, then plays 4 s of it.
 * @return {Promise<{taken: number, of: number}>}
 */
async function tookBackAll() {
  let tookBack = null;
  try {
    await browser.waitUntil(async () => {
      tookBack = (await playerState()).tookBack;
      return !!tookBack?.checked && tookBack.taken > tookBack.of / 2;
    }, {timeout: 15000, interval: 300});
  } catch (e) {
    throw new Error(`the player did not take back all it was handed: ${JSON.stringify(tookBack)}`);
  }
  await intoPlayer();
  await browser.execute(() => window.fastStream.play());
  await browser.switchFrame(null);
  let state = null;
  try {
    await browser.waitUntil(async () => (state = await playerState()).time >= 4, {timeout: 30000, interval: 500});
  } catch (e) {
    throw new Error(`the player did not play what it took back: ${JSON.stringify(state)}`);
  }
  return tookBack;
}

/**
 * Waits until the page's player plays the link signed sig.
 * @param {string} sig
 * @param {string} what - For the failure.
 * @return {Promise<void>}
 */
async function playsLink(sig, what) {
  let state = null;
  try {
    await browser.waitUntil(async () => {
      state = await playerState();
      return state.player && state.readyState >= 2 && state.url.includes(`sig=${sig}&`);
    }, {timeout: 30000, interval: 500});
  } catch (e) {
    throw new Error(`${what}: ${JSON.stringify(state)}; segments for ${sig}: ${placesFor(sig).size}, all: ${JSON.stringify(segments.slice(-5))}`);
  }
}

/**
 * Reloads the page as F5 does (WebDriver's refresh did not reload it here).
 * @return {Promise<void>}
 */
async function reloadPage() {
  const before = pages;
  await browser.switchFrame(null);
  await browser.execute(() => location.reload());
  await browser.waitUntil(async () => pages > before, {timeout: 10000, timeoutMsg: 'the page never loaded again'});
}

/**
 * The session directory the page's player writes to, as it says: the newest one by its name may be one an extension
 * page left as it went (a player's clear goes on in a new directory).
 * @return {Promise<?string>}
 */
async function playerSession() {
  if (!await intoPlayer()) {
    return null;
  }
  const name = await browser.execute(() => window.fastStream?.downloadManager?.blobStore?.opfsManager?.sessionName ?? null);
  await browser.switchFrame(null);
  return name;
}

/**
 * The segments the server sent for a signature.
 * @param {string} sig
 * @return {Set<string>} Their places.
 */
const placesFor = (sig) => new Set(segments.filter((s) => s.sig === sig).map((s) => s.place));

/**
 * The places the page's player has downloaded, as it says: what a reload hands over. The server's requests are not:
 * a segment still on its way when the page goes is cut off by the reload, and the next player rightly asks for it
 * again (CI, 2026-11-23: 22 asked for, 20 handed over, 2 asked again).
 * @return {Promise<Set<string>>}
 */
async function placesDownloaded() {
  await intoPlayer();
  const urls = await browser.execute(() => {
    const client = window.fastStream;
    // DownloadStatus.DOWNLOAD_COMPLETE.
    return [...(client?.fragments || []), ...(client?.audioFragments || [])]
        .filter((fragment) => fragment?.status === 3).map((fragment) => fragment.getContext().url);
  });
  await browser.switchFrame(null);
  return new Set(urls.map((url) => new URL(url).searchParams.get('i')).filter((place) => place !== null));
}

/**
 * Loads the page, and waits until its player plays and has downloaded `ahead` segments.
 * @param {string} page
 * @param {number} ahead
 * @param {{signed?: boolean}} [segments] - Whether its segments carry the link's signature.
 * @return {Promise<string>} The signature this load of the page issued.
 */
async function loadAndBuffer(page, ahead, {signed = true} = {}) {
  await browser.url(`${SITE}${page}`);
  const sig = `s${pages}`;
  await browser.waitUntil(async () => {
    const state = await playerState();
    return state.player && state.readyState >= 2 && state.url.includes(`sig=${sig}&`);
  }, {timeout: 30000, timeoutMsg: `the player never played the page's link (${sig})`});
  await browser.waitUntil(async () => placesFor(signed ? sig : null).size >= ahead,
      {timeout: 30000, timeoutMsg: `fewer than ${ahead} segments were downloaded ahead`});
  return sig;
}

describe('A reload of the page', function() {
  before(async function() {
    server = http.createServer((req, res) => {
      const url = new URL(req.url, SITE);
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS);
        return res.end();
      }
      if (['/watch', '/watch-disk', '/watch-gone', '/watch-slow', '/watch-plain'].includes(url.pathname)) {
        pages++;
        const sig = `s${pages}`;
        const plain = url.pathname === '/watch-plain' ? '&plain=1' : '';
        const answer = () => {
          // Never from the cache: every load issues a new link.
          res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
          res.end(`<!doctype html><title>watch</title>
            <video muted style="width: 640px; height: 360px"></video>
            <script>fetch("${SITE}/v/master.m3u8?sig=${sig}&e=43200${plain}");</script>`);
        };
        // /watch-slow answers a load after its first only SLOW_MS later: the old page stays
        // meanwhile, its player gone at beforeunload.
        slowLoads += url.pathname === '/watch-slow' ? 1 : 0;
        if (url.pathname === '/watch-slow' && slowLoads > 1) {
          slowAskedAt = Date.now();
          setTimeout(answer, SLOW_MS);
          return;
        }
        return answer();
      }
      if (url.pathname === '/elsewhere') {
        res.writeHead(200, {'Content-Type': 'text/html'});
        return res.end('<!doctype html><title>elsewhere</title><p>elsewhere');
      }
      if (url.pathname === '/v/master.m3u8') {
        const sig = url.searchParams.get('sig');
        manifests.push({sig, at: Date.now()});
        res.writeHead(200, {...CORS, 'Content-Type': 'application/vnd.apple.mpegurl'});
        const playlist = loopedPlaylist(180, '/v/seg/', {unique: true});
        return res.end(url.searchParams.has('plain') ? playlist : playlist.replace(/\.ts\?i=/g, `.ts?sig=${sig}&i=`));
      }
      if (url.pathname.startsWith('/v/seg/')) {
        segments.push({sig: url.searchParams.get('sig'), place: url.searchParams.get('i'), at: Date.now()});
        res.writeHead(200, {...CORS, 'Content-Type': 'video/mp2t'});
        return res.end(fs.readFileSync(path.join(SEGMENTS, path.basename(url.pathname))));
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(PORT, '127.0.0.1', resolve);
    });
  });

  after(async function() {
    await browser.switchFrame(null);
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('keeps what was buffered in RAM: the new player asks for few of it again', async function() {
    await setOptions({autoEnableURLs: [SITE + '/']});
    segments = [];
    const first = await loadAndBuffer('/watch', 8);
    const buffered = await placesDownloaded();
    await reloadPage();
    const second = `s${pages}`;
    await playsLink(second, 'the reloaded page\'s player never played');
    const tookBack = await tookBackAll();
    const again = [...placesFor(second)].filter((place) => buffered.has(place));
    console.log(`      buffered ${buffered.size} before the reload (${placesFor(first).size} asked for); took back`,
        `${JSON.stringify(tookBack)}; asked for again after it: ${again.length} (${placesFor(second).size} under the new link)`);
    expect(tookBack.of).toBeGreaterThan(0);
    expect(buffered.size).toBeGreaterThan(0);
    expect(again.length).toBeLessThan(fewOf(buffered));
    expect((await playerState()).failed).toBe(false);
  });

  it('keeps all of it through two reloads where only the playlist\'s link is signed: the segments keep their addresses', async function() {
    await setOptions({autoEnableURLs: [SITE + '/']});
    segments = [];
    await loadAndBuffer('/watch-plain', 8, {signed: false});
    const buffered = new Set();
    for (const reload of ['first', 'second']) {
      (await placesDownloaded()).forEach((place) => buffered.add(place));
      segments = [];
      await reloadPage();
      await playsLink(`s${pages}`, `the player never played after the ${reload} reload`);
      const tookBack = await tookBackAll();
      const again = [...placesFor(null)].filter((place) => buffered.has(place));
      console.log(`      ${reload} reload: ${buffered.size} buffered before it; took back ${JSON.stringify(tookBack)};`,
          `asked for again: ${again.length}`);
      expect(tookBack.of).toBeGreaterThanOrEqual(buffered.size);
      expect(again).toEqual([]);
    }
    expect((await playerState()).failed).toBe(false);
  });

  it('keeps what was buffered when the page takes longer than 3 s to come', async function() {
    await setOptions({autoEnableURLs: [SITE + '/']});
    segments = [];
    manifests = [];
    slowLoads = 0;
    const first = await loadAndBuffer('/watch-slow', 8);
    const buffered = await placesDownloaded();
    await reloadPage();
    // 4 s on, the old page's player (gone at beforeunload) has loaded again with no stream: it
    // takes nothing back.
    await browser.pause(Math.max(0, slowAskedAt + 4000 - Date.now()));
    const old = await playerState();
    const oldAsked = [...manifests, ...segments].filter((s) => s.sig === first && s.at >= slowAskedAt + 3000).length;
    expect(Date.now() - slowAskedAt).toBeLessThan(SLOW_MS);
    const second = `s${pages}`;
    await playsLink(second, 'the reloaded page\'s player never played');
    const tookBack = await tookBackAll();
    const again = [...placesFor(second)].filter((place) => buffered.has(place));
    console.log(`      4 s into the reload, the old page's player: ${JSON.stringify(old)}; the old link asked for`,
        `${oldAsked} after 3 s; buffered ${buffered.size} before the reload; took back ${JSON.stringify(tookBack)};`,
        `asked for again after it: ${again.length}`);
    expect(old.client).toBe(true);
    expect(tookBack.of).toBeGreaterThan(0);
    expect(tookBack.taken).toBeGreaterThan(tookBack.of / 2);
    expect(buffered.size).toBeGreaterThan(0);
    expect(again.length).toBeLessThan(fewOf(buffered));
    expect((await playerState()).failed).toBe(false);
  });

  it('keeps what was on the disk too, and deletes the old player\'s files', async function() {
    // No RAM for the buffer: all but the next seconds goes to OPFS.
    await setOptions({autoEnableURLs: [SITE + '/'], ramBudget: 0, bufferToDisk: true});
    segments = [];
    await loadAndBuffer('/watch-disk', 12);
    const oldSessions = await sessions();
    const own = await playerSession();
    // On the disk indeed: files in the player's session.
    let onDisk = [];
    await browser.waitUntil(async () => (onDisk = await sessionFiles(/** @type {string} */ (own))).length >= 5,
        {timeout: 30000, timeoutMsg: 'the player wrote no files to the disk'});
    const buffered = await placesDownloaded();
    await reloadPage();
    const second = `s${pages}`;
    await playsLink(second, 'the reloaded page\'s player never played');
    const tookBack = await tookBackAll();
    const again = [...placesFor(second)].filter((place) => buffered.has(place));
    // The old player's directory goes once the last of its files is moved into the new player's, which can be after
    // tookBackAll: the part from RAM is enough for that. Nobody else deletes it within 10 s (the prune: 60 s).
    let nowSessions = [];
    await browser.waitUntil(async () => {
      nowSessions = await sessions();
      return nowSessions.length > 0 && !nowSessions.includes(own);
    }, {timeout: 10000, interval: 200}).catch(() => {});
    console.log(`      ${onDisk.length} files on the disk; took back ${JSON.stringify(tookBack)}`);
    expect((await playerState()).failed).toBe(false);
    console.log(`      buffered ${buffered.size} (disk sessions ${JSON.stringify(oldSessions)}); asked for again: ${again.length};`,
        `sessions now ${JSON.stringify(nowSessions)}`);
    expect(oldSessions.length).toBeGreaterThan(0);
    expect(buffered.size).toBeGreaterThan(0);
    expect(again.length).toBeLessThan(fewOf(buffered));
    expect(nowSessions.length).toBeGreaterThan(0);
    expect(nowSessions).not.toContain(own);
  });

  it('lets go of what nobody takes back within 20 s, files and all', async function() {
    // storageVersion: kept as saved, a budget the options page does not offer.
    await setOptions({autoEnableURLs: [SITE + '/'], ramBudget: 2e6, bufferToDisk: true, storageVersion: 1});
    segments = [];
    const first = await loadAndBuffer('/watch-gone', 12);
    const buffered = placesFor(first);
    const oldSessions = await sessions();
    expect(oldSessions.length).toBeGreaterThan(0);
    const handedOver = await playerSession();
    expect(oldSessions).toContain(handedOver);
    await browser.url(`${SITE}/elsewhere`);
    const left = Date.now();
    // Kept for now: the next player could still take it back.
    await browser.pause(5000);
    expect(await sessionsFromExtension()).toContain(handedOver);
    await browser.pause(Math.max(0, 22000 - (Date.now() - left)));
    // Flushed: its files deleted, by nobody but the stash (the 60 s prune is far off).
    expect(await sessionsFromExtension()).not.toContain(handedOver);
    await browser.url(`${SITE}/watch-gone`);
    const second = `s${pages}`;
    await playsLink(second, 'the page\'s player never played');
    await browser.pause(3000);
    const again = [...placesFor(second)].filter((place) => buffered.has(place));
    const nowSessions = await sessions();
    console.log(`      buffered ${buffered.size}; 22 s later asked for again: ${again.length};`,
        `old sessions ${JSON.stringify(oldSessions)}, now ${JSON.stringify(nowSessions)}`);
    expect(again.length).toBeGreaterThan(0);
    // Its directory deleted with it.
    expect(nowSessions).not.toContain(handedOver);
  });
});
