// The page in a frame changes while Firefox has unloaded the background: another server picked, the page loaded again,
// another site. Firefox then hands the woken background the new page's stream before that page's name (content.js's
// FRAME_ADDED), and the player must open in it all the same.

import http from 'node:http';

import {browser, expect} from '@wdio/globals';

import {suspendBackground} from '../classic-helpers.mjs';
import {setOptions} from '../extension-page.mjs';
import {loopedPlaylist} from '../loopedPlaylist.mjs';

const PORT = 41880;
// One server, two sites: a series page, and the video host it embeds.
const SERIES = `http://127.0.0.1:${PORT}`;
const EMBEDS = `http://localhost:${PORT}`;

let server;

/** The requests for a stream, by their query (each page's own). */
const streams = [];

function serve(req, res) {
  const url = new URL(req.url, SERIES);
  if (url.pathname.endsWith('.m3u8')) {
    streams.push(url.search);
    res.writeHead(200, {'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*'});
    res.end(loopedPlaylist(60, '/missing/', {unique: true}));
    return;
  }
  const body = {
    '/series': `<iframe style="width: 800px; height: 480px" src="${EMBEDS}/embed?server=1"></iframe>`,
    // It asks for its stream at once, with its own query: each page has a stream of its own.
    '/embed': '<video muted style="width: 640px; height: 360px"></video><script>fetch(`/v.m3u8${location.search}`)</script>',
  }[url.pathname];
  res.writeHead(body ? 200 : 404, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end(body && `<!doctype html><title>${url.pathname}</title>${body}`);
}

/**
 * FastStream opens its player in the page shown, or in the one it embeds.
 * @param {string} page - The end of that page's address.
 * @param {boolean} [embedded]
 */
async function playerOpensIn(page, embedded = true) {
  await browser.waitUntil(async () => {
    await browser.switchFrame(null);
    if (embedded) await browser.switchFrame(await browser.$('iframe'));
    return browser.execute((page) => location.href.endsWith(page) &&
      !!document.querySelector('iframe[src*="player/index.html"]'), page).catch(() => false);
  }, {timeout: 15000, timeoutMsg: `FastStream opened no player in ${page}`});
}

describe('a page that comes while the background is unloaded', function() {
  before(async function() {
    server = http.createServer(serve);
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(PORT, '127.0.0.1', resolve);
    });
    await setOptions({autoEnableURLs: [`${SERIES}/`, `${EMBEDS}/`]});
  });

  after(async function() {
    await setOptions({});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(async function() {
    streams.length = 0;
    await browser.url(`${SERIES}/series`);
    await playerOpensIn('server=1');
    await suspendBackground();
    await browser.switchFrame(null);
  });

  it('gets the player when the frame goes to another server', async function() {
    await browser.execute((to) => {
      document.querySelector('iframe').src = to;
    }, `${EMBEDS}/embed?server=2`);
    await playerOpensIn('server=2');
    expect(streams).toContain('?server=2');
  });

  it('gets the player when the whole page is loaded again', async function() {
    await browser.execute(() => {
      window.beforeReload = true;
      location.reload();
    });
    await browser.waitUntil(() => browser.execute(() => !window.beforeReload), {timeout: 15000});
    await playerOpensIn('server=1');
  });

  it('gets the player when the tab goes to another site', async function() {
    await browser.execute((to) => {
      location.href = to;
    }, `${EMBEDS}/embed?server=3`);
    await playerOpensIn('server=3', false);
  });
});
