// Streams a page hides, on the installed extension in a real Firefox (its webRequest.filterResponseData,
// not a stand-in): the shapes measured on a streaming hoster in 2026-11 (docs/notes/player.md,
// "Streams that hide what they are"), and players in frames that have no address of their own.
//
// - An HLS master at an address that names no type, as text/plain; its playlists and segments only
//   with the master address's key (403 without); segments named page-N.html, as text/html.
// - HLS segments that are pictures: a whole JPEG, then the transport stream, named .jpg, as image/jpeg.
// - HLS segments that are PNGs whose pixels hold a marker, the gzip's length and the gzipped transport stream.
// - HLS segments all refused (403): the player shows the load error.
// - A DASH manifest as application/xml at an address that names no type.
// - A <video> in an about:blank frame the page wrote, and in a srcdoc frame.
//
// The site is on the auto-enable list. Each: FastStream's player takes over and plays, or says why not.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';

import {browser, expect} from '@wdio/globals';

import {inExtensionPage} from '../extension-page.mjs';

const SITE_PORT = 41968;
const SITE = `http://127.0.0.1:${SITE_PORT}`;
const FIXTURES = path.resolve(import.meta.dirname, '../fixtures');
const KEY = 'k3y';

let siteServer;
/** @type {Array<{path: string, key: ?string, status: number}>} */
const seen = [];

/** The HLS media playlist, its segments renamed page-N.html and listed without the key. */
function mediaPlaylist() {
  let n = 0;
  return fs.readFileSync(path.join(FIXTURES, 'hls-ts/index.m3u8'), 'utf8')
      .replace(/^seg-\d+\.ts$/gm, () => `/content/page-${n++}.html`);
}

/**
 * The HLS media playlist, its segments named as pictures.
 * @param {string} kind - 'jpg' or 'png'.
 */
function picturePlaylist(kind) {
  let n = 0;
  return fs.readFileSync(path.join(FIXTURES, 'hls-ts/index.m3u8'), 'utf8')
      .replace(/^seg-\d+\.ts$/gm, () => `/img/${kind}/seg-${n++}.${kind}`);
}

/**
 * A PNG whose RGB pixels are a marker, the gzip's length (32 bits, big-endian), the gzipped segment, then black; its
 * rows filtered Sub and Up by turns, as an encoder does.
 * @param {Buffer} segment
 * @return {Buffer}
 */
function pixelPicture(segment) {
  const gz = zlib.gzipSync(segment);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(gz.length);
  const payload = Buffer.concat([Buffer.from('PIXMARK0'), length, gz]);
  const width = 512;
  const stride = width * 3;
  const height = Math.ceil(payload.length / stride) + 2;
  const pixels = Buffer.alloc(stride * height);
  payload.copy(pixels);
  const rows = Buffer.alloc((stride + 1) * height);
  for (let row = 0; row < height; row++) {
    const filter = row % 2 ? 2 : 1;
    rows[row * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const at = row * stride + x;
      const predicted = filter === 1 ? (x >= 3 ? pixels[at - 3] : 0) : (row ? pixels[at - stride] : 0);
      rows[row * (stride + 1) + 1 + x] = (pixels[at] - predicted) & 255;
    }
  }
  const chunk = (type, data) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    return Buffer.concat([size, Buffer.from(type), data, Buffer.alloc(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * A JPEG of about 60 KB, far past where hls.js looks for a transport stream's first packet: its start, Exif
 * segments of made-up bytes, its end.
 * @return {Buffer}
 */
function picture() {
  const parts = [Buffer.from([0xFF, 0xD8])];
  let x = 7;
  for (let segment = 0; segment < 3; segment++) {
    const body = Buffer.alloc(20000);
    for (let i = 0; i < body.length; i++) {
      x = (x * 1103515245 + 12345) >>> 0;
      body[i] = x >>> 24;
    }
    parts.push(Buffer.from([0xFF, 0xE1, (body.length + 2) >> 8, (body.length + 2) & 255]), body);
  }
  parts.push(Buffer.from([0xFF, 0xD9]));
  return Buffer.concat(parts);
}

/**
 * A page that fetches a manifest as a player script does, over a <video> it has not given a source yet.
 * @param {string} manifest - Its address.
 * @return {string}
 */
function pageFetching(manifest) {
  return `<!doctype html><body style="margin:0"><video muted controls width="640" height="360"></video>
    <script>fetch(${JSON.stringify(manifest)}).then((r) => r.text());</script></body>`;
}

/**
 * A video with an address of its own: Firefox's media cache would serve one the test before loaded with no request
 * FastStream sees.
 * @param {string} name
 * @return {string}
 */
const video = (name) => `<video muted autoplay controls width="640" height="360" src="/media/sample.mp4?${name}"></video>`;

/**
 * A page that writes a video into an iframe it gave no address, at once or after a while (document.open() then
 * replaces the empty document content scripts may already run in).
 * @param {string} name
 * @param {number} delay - ms; 0 writes it at once.
 * @return {string}
 */
function pageWritingFrame(name, delay) {
  return `<!doctype html><body style="margin:0"><iframe width="660" height="380"></iframe><script>
    const write = () => {
      const doc = document.querySelector('iframe').contentDocument;
      doc.open();
      doc.write(${JSON.stringify(`<!doctype html><body style="margin:0">${video(name)}</body>`)});
      doc.close();
    };
    if (${delay}) setTimeout(write, ${delay}); else write();
  </script></body>`;
}

const PAGES = {
  '/hoster': pageFetching(`/pl/7?token=${KEY}`),
  '/hoster-html': pageFetching(`/pl/8?token=${KEY}`),
  '/hoster-pictures': pageFetching('/img/master?id=jpg'),
  '/hoster-pixels': pageFetching('/img/master?id=png'),
  '/hoster-refused': pageFetching('/img/master?id=refused'),
  '/custom': pageFetching('/custom-media?hint=' + encodeURIComponent(SITE + '/custom-marker') + '&extra=1'),
  '/dash': pageFetching('/api/manifest?id=7'),
  '/blank': pageWritingFrame('blank', 0),
  '/blank-late': pageWritingFrame('blank-late', 1500),
  '/srcdoc': `<!doctype html><body style="margin:0"><iframe width="660" height="380"
    srcdoc="${`<!doctype html><body style='margin:0'>${video('srcdoc').replaceAll('"', '\'')}</body>`}"></iframe></body>`,
  // An iframe given no address (content scripts run in its empty document), then a page of the same site: Firefox
  // may keep its window for the page.
  '/blank-then-page': `<!doctype html><body style="margin:0"><iframe width="660" height="380"></iframe><script>
    setTimeout(() => { document.querySelector('iframe').src = '/framed'; }, 300);
  </script></body>`,
  '/framed': `<!doctype html><body style="margin:0">${video('framed')}</body>`,
};

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {string} type
 * @param {string|Buffer} body
 */
function send(res, status, type, body) {
  res.writeHead(status, {'Content-Type': type, 'Access-Control-Allow-Origin': '*'});
  res.end(body);
}

describe('Streams a page hides', function() {
  before(async function() {
    siteServer = http.createServer((req, res) => {
      const url = new URL(req.url, SITE);
      const key = url.searchParams.get('token');
      const record = (status) => seen.push({path: url.pathname, key, status});
      if (PAGES[url.pathname]) {
        send(res, 200, 'text/html; charset=utf-8', PAGES[url.pathname]);
        return;
      }
      if (url.pathname.startsWith('/pl/') || url.pathname.startsWith('/content/')) {
        if (key !== KEY) {
          record(403);
          send(res, 403, 'text/html', '<html><body>Forbidden</body></html>');
          return;
        }
        if (url.pathname === '/pl/7' || url.pathname === '/pl/8') {
          record(200);
          send(res, 200, url.pathname === '/pl/7' ? 'text/plain; charset=utf-8' : 'text/html; charset=UTF-8',
              '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180\n/pl/7/a\n');
        } else if (url.pathname === '/pl/7/a') {
          record(200);
          send(res, 200, 'text/plain; charset=utf-8', mediaPlaylist());
        } else {
          const n = Number(/page-(\d+)\.html$/.exec(url.pathname)?.[1]);
          const file = path.join(FIXTURES, 'hls-ts', `seg-${String(n).padStart(3, '0')}.ts`);
          if (!fs.existsSync(file)) {
            record(404);
            send(res, 404, 'text/html', 'not found');
            return;
          }
          record(200);
          send(res, 200, 'text/html; charset=UTF-8', fs.readFileSync(file));
        }
        return;
      }
      if (url.pathname.startsWith('/img/')) {
        record(200);
        if (url.pathname === '/img/master') {
          send(res, 200, 'text/plain; charset=utf-8',
              `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180\n/img/${url.searchParams.get('id')}/a\n`);
          return;
        }
        const list = /^\/img\/(jpg|png|refused)\/a$/.exec(url.pathname);
        if (list) {
          send(res, 200, 'text/plain; charset=utf-8', picturePlaylist(list[1]));
          return;
        }
        if (url.pathname.startsWith('/img/refused/')) {
          send(res, 403, 'text/html; charset=utf-8', '<!doctype html><title>Access denied</title>');
          return;
        }
        const [, kind, n] = /\/img\/(jpg|png)\/seg-(\d+)\.\1$/.exec(url.pathname) ?? [];
        const file = path.join(FIXTURES, 'hls-ts', `seg-${String(n).padStart(3, '0')}.ts`);
        if (!kind || !fs.existsSync(file)) {
          send(res, 404, 'text/plain', 'not found');
          return;
        }
        if (kind === 'png') send(res, 200, 'image/png', pixelPicture(fs.readFileSync(file)));
        else send(res, 200, 'image/jpeg', Buffer.concat([picture(), fs.readFileSync(file)]));
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        const name = url.pathname === '/api/manifest' ? 'manifest.mpd' : path.basename(url.pathname);
        const file = path.join(FIXTURES, 'dash-template', name);
        if (!fs.existsSync(file)) {
          send(res, 404, 'text/plain', 'not found');
          return;
        }
        send(res, 200, name.endsWith('.mpd') ? 'application/xml' : 'video/iso.segment', fs.readFileSync(file));
        return;
      }
      if (url.pathname === '/custom-media') {
        send(res, 200, 'application/octet-stream', fs.readFileSync(path.join(FIXTURES, 'sample.mp4')));
        return;
      }
      if (url.pathname === '/media/sample.mp4') {
        send(res, 200, 'video/mp4', fs.readFileSync(path.join(FIXTURES, 'sample.mp4')));
        return;
      }
      send(res, 404, 'text/plain', 'not found');
    });
    await new Promise((resolve) => siteServer.listen(SITE_PORT, '127.0.0.1', resolve));

    await inExtensionPage((site, done) => {
      chrome.storage.local.set({options: JSON.stringify({autoEnableURLs: [site + '/'], customSourcePatterns: 'mp4 /custom-marker$/'})}, () => {
        chrome.runtime.sendMessage({type: 'LOAD_OPTIONS'}, () => {
          void chrome.runtime.lastError;
          setTimeout(() => done(true), 500);
        });
      });
    }, SITE);
  });

  after(async function() {
    await browser.switchFrame(null);
    if (siteServer) {
      siteServer.closeAllConnections();
      await new Promise((resolve) => siteServer.close(resolve));
    }
  });

  /**
   * Waits for FastStream's player in the page or in its first frame, switches into it, waits until it shows the
   * video, and asks for windowed fullscreen: the page's content script answers it only for a player frame it linked
   * (the player's postMessage to its window's 'message' listener).
   * @param {string} what - For the messages.
   * @return {Promise<Object>} The player's state, and linked: whether windowed fullscreen was entered.
   */
  async function playerShowing(what) {
    const selector = 'iframe[src*="player/index.html"]';
    let nested = false;
    await browser.waitUntil(async () => {
      await browser.switchFrame(null);
      if (await browser.$(selector).isExisting()) {
        nested = false;
        return true;
      }
      const frame = await browser.$('iframe');
      if (!await frame.isExisting()) return false;
      await browser.switchFrame(frame);
      nested = await browser.$(selector).isExisting();
      return nested;
    }, {timeout: 30000, interval: 500, timeoutMsg: `FastStream's player never took over ${what}`});
    await browser.switchFrame(await browser.$(selector));
    let state;
    await browser.waitUntil(async () => {
      state = await browser.execute(() => {
        const client = window.fastStream;
        const video = client?.player?.getVideo?.();
        return {
          mode: client?.source?.mode,
          url: client?.source?.url,
          readyState: video?.readyState ?? -1,
          width: video?.videoWidth ?? 0,
          error: video?.error?.message ?? null,
        };
      });
      return state.readyState >= 2 && state.width > 0;
    }, {timeout: 30000, interval: 500, timeoutMsg: `FastStream's player never showed ${what}: ${JSON.stringify(state)}`});
    await browser.execute(() => {
      window.fastStream.interfaceController.toggleWindowedFullscreen(true);
      return true;
    });
    state.linked = await browser.waitUntil(() => browser.execute(() => window.fastStream.state.windowedFullscreen),
        {timeout: 5000, interval: 250}).catch(() => false);
    if (nested && state.linked) {
      // The frame between the page and the player did its part too: the player fills it.
      await browser.switchFrame(null);
      await browser.switchFrame(await browser.$('iframe'));
      state.linked = await browser.waitUntil(() => browser.execute((player) => {
        const box = document.querySelector(player)?.getBoundingClientRect();
        return !!box && box.left <= 1 && box.top <= 1 && box.width >= innerWidth - 2 && box.height >= innerHeight - 2;
      }, selector), {timeout: 5000, interval: 250}).catch(() => false);
    }
    await browser.switchFrame(null);
    return state;
  }

  for (const [type, page, master] of [['text/plain', '/hoster', '/pl/7'], ['text/html', '/hoster-html', '/pl/8']]) {
    it(`plays an HLS stream called ${type} at an address that names no type, its files needing its key`, async function() {
      seen.length = 0;
      await browser.url(`${SITE}${page}`);
      const state = await playerShowing('the HLS stream');
      expect(state.mode).toBe('accelerated_hls');
      expect(state.url).toBe(`${SITE}${master}?token=${KEY}`);
      // Refused without the key only for the media playlist (more than once when the probe and the player
      // both ask); from then on every file is asked for with it.
      const refused = seen.filter((s) => s.status === 403).map((s) => s.path);
      expect(refused.length).toBeGreaterThan(0);
      expect([...new Set(refused)]).toEqual(['/pl/7/a']);
      expect(seen.filter((s) => s.path.startsWith('/content/') && s.status === 200).length).toBeGreaterThan(0);
      expect(state.linked).toBe(true);
    });
  }

  it('plays HLS segments that are pictures with the stream after them', async function() {
    seen.length = 0;
    await browser.url(`${SITE}/hoster-pictures`);
    const state = await playerShowing('the stream in pictures');
    expect(state.mode).toBe('accelerated_hls');
    expect(state.url).toBe(`${SITE}/img/master?id=jpg`);
    expect(seen.filter((s) => s.path.endsWith('.jpg')).length).toBeGreaterThan(0);
  });

  it('plays HLS segments gzipped into the pixels of PNGs', async function() {
    seen.length = 0;
    await browser.url(`${SITE}/hoster-pixels`);
    const state = await playerShowing('the stream in pixels');
    expect(state.mode).toBe('accelerated_hls');
    expect(state.url).toBe(`${SITE}/img/master?id=png`);
    expect(seen.filter((s) => s.path.endsWith('.png')).length).toBeGreaterThan(0);
  });

  it('shows the load error when a stream\'s first segment is refused, instead of loading for ever', async function() {
    // FastStream told hls.js of a failed segment with an abort; before a stream's first segment has loaded, hls.js does
    // not ask again after an abort it did not start, and the player said "Loading..." with no error for good. hls.js
    // now gets the error after FastStream's own two tries, retries by its own policy (about 40 s), then gives up.
    seen.length = 0;
    await browser.url(`${SITE}/hoster-refused`);
    const selector = 'iframe[src*="player/index.html"]';
    await browser.waitUntil(() => browser.$(selector).isExisting(),
        {timeout: 30000, timeoutMsg: 'FastStream\'s player never took over the refused stream'});
    await browser.switchFrame(await browser.$(selector));
    let status = [];
    await browser.waitUntil(async () => {
      status = await browser.execute(() => Array.from(document.querySelectorAll('.mainplayer .status_message'))
          .map((element) => element.textContent.trim()));
      return status.some((text) => text.includes('fragLoadError'));
    }, {timeout: 90000, interval: 1000, timeoutMsg: `No load error shown: ${JSON.stringify(status)}`});
    await browser.switchFrame(null);
    expect(status.find((text) => text.includes('fragLoadError'))).toContain('403');
    expect(seen.filter((s) => s.path === '/img/refused/seg-0.refused').length).toBeGreaterThan(3);
  });

  it('uses a custom pattern on a URL-valued query parameter', async function() {
    await browser.url(`${SITE}/custom`);
    const state = await playerShowing('the custom-matched MP4');
    expect(state.mode).toBe('accelerated_mp4');
    expect(new URL(state.url).pathname).toBe('/custom-media');
  });

  it('plays a DASH manifest its server calls application/xml, at an address that names no type', async function() {
    await browser.url(`${SITE}/dash`);
    const state = await playerShowing('the DASH stream');
    expect(state.mode).toBe('accelerated_dash');
    expect(state.url).toBe(`${SITE}/api/manifest?id=7`);
  });

  for (const [where, page, name] of [
    ['an about:blank frame the page wrote at once', '/blank'],
    ['an about:blank frame the page wrote 1.5 s later', '/blank-late'],
    ['a srcdoc frame', '/srcdoc'],
    ['a frame that was about:blank, then a page of the same site', '/blank-then-page', 'framed'],
  ]) {
    it(`takes over a video in ${where}, and links up with the frame`, async function() {
      await browser.url(`${SITE}${page}`);
      const state = await playerShowing(`the video in ${where}`);
      expect(state.url).toBe(`${SITE}/media/sample.mp4?${name || page.slice(1)}`);
      expect(state.linked).toBe(true);
      // One content script in it: one player.
      await browser.switchFrame(await browser.$('iframe'));
      expect(await browser.execute(() => document.querySelectorAll('iframe[src*="player/index.html"]').length)).toBe(1);
      await browser.switchFrame(null);
    });
  }
});
