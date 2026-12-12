// A stream's Referer reaches the server, whatever characters its URL contains.
//
// Sites that check Referer/Origin get them through SET_HEADERS: the background adds a
// declarativeNetRequest session rule for the request URL, and the rule sets the headers.
// The rule's urlFilter has no escape character, so when the URL's `*`, `^` and `|` were
// "escaped" with a backslash, the rule demanded a backslash no URL has. A URL with a `*` -
// an Akamai `acl=/*` token, say - then went out with no Referer at all.
//
// Driven on the installed extension, so the rule runs in Firefox's real rule engine: an
// extension page asks for the header rule, fetches the URL, and the server reports what
// Referer it saw. The plain URL is the control: it shows the mechanism works at all here.

import http from 'node:http';

import {expect} from '@wdio/globals';

import {inExtensionPage} from '../extension-page.mjs';

const SITE_PORT = 41984;
const SITE = `http://127.0.0.1:${SITE_PORT}`;
const REFERER = 'https://video-site.test/watch/1';
const COOKIE = 'faststream_test=synthetic';

let siteServer;
const seen = new Map();

describe('Header rules for a stream URL', function() {
  before(async function() {
    siteServer = http.createServer((req, res) => {
      const id = new URL(req.url, SITE).searchParams.get('id');
      if (id) seen.set(id, req.headers.referer || null);
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(id === 'credential' ? req.headers.cookie || '' : 'ok');
    });
    await new Promise((resolve, reject) => {
      siteServer.on('error', reject);
      siteServer.listen(SITE_PORT, '127.0.0.1', resolve);
    });
  });

  after(async function() {
    if (siteServer) await new Promise((resolve) => siteServer.close(resolve));
  });

  /**
   * Asks the background for a Referer rule on the URL, then fetches it from the page.
   * @param {string} url - The URL to fetch.
   * @return {Promise<Object>} What the page saw.
   */
  function fetchWithReferer(url) {
    return inExtensionPage((args, done) => {
      chrome.runtime.sendMessage({
        type: 'SET_HEADERS',
        url: args.url,
        commands: [{operation: 'set', header: 'referer', value: args.referer}],
      }).then(() => fetch(args.url, {cache: 'no-store'}))
          .then((response) => done({status: response.status, url: response.url}))
          .catch((e) => done({error: String(e)}));
    }, {url, referer: REFERER});
  }

  const cases = [
    ['a plain URL (the control)', 'plain', '/stream/master.m3u8?id=plain'],
    ['a URL with a *', 'star', '/stream/master.m3u8?acl=/*~hmac=5f&id=star'],
    ['a URL with a ^ and a |', 'caret', '/stream/master.m3u8?sig=a^b|c&id=caret'],
    ['a URL with a ^ in its path', 'caretpath', '/stream/s^1/master.m3u8?id=caretpath'],
    // This server is http, so the rule has to strip "http://" and nothing else.
    ['an http URL with an https URL in its query', 'nested', '/stream/master.m3u8?u=https://cdn.test/v&id=nested'],
    // As a source typed or pasted in: fetch() sends these percent-encoded.
    ['a URL written with a space', 'space', '/stream/video 1.mp4?id=space'],
    ['a URL written with an é and a space', 'accent', '/stream/vidéo 1.mp4?id=accent'],
    // The rule keeps the #t=30 the request never sends: Firefox matches it with the fragment.
    ['a URL with a #fragment', 'fragment', '/stream/clip.mp4?id=fragment#t=30'],
  ];

  for (const [name, id, path] of cases) {
    it(`sends the Referer for ${name}`, async function() {
      const page = await fetchWithReferer(SITE + path);
      // Quoted, so the URL's control characters cannot forge log lines
      // (CodeQL js/log-injection).
      console.log('      page:', JSON.stringify(page), 'server saw:', JSON.stringify(seen.get(id) || null));
      expect(page.status).toBe(200);
      expect(seen.get(id)).toBe(REFERER);
    });
  }

  it('sends a credential only for the literal URL with a signed query', async function() {
    const exact = SITE + '/stream/vidéo(1).ts?acl=/*&sig=a^b|c&id=credential';
    const page = await inExtensionPage((args, done) => {
      chrome.runtime.sendMessage({
        type: 'SET_HEADERS',
        url: args.exact,
        commands: [{operation: 'set', header: 'Cookie', value: args.cookie}],
      }).then(() => Promise.all([args.exact, args.neighbor].map(async (url) => {
        const response = await fetch(url, {cache: 'no-store'});
        return {status: response.status, cookie: await response.text()};
      }))).then(done)
          .catch((e) => done({error: String(e)}));
    }, {exact, neighbor: exact + '&extra=1', cookie: COOKIE});
    expect(page).toEqual([{status: 200, cookie: COOKIE}, {status: 200, cookie: ''}]);
  });

  it('sends a credential for a URL with a #fragment, and for a long signed URL', async function() {
    // The URL the player asks for can carry a fragment, and a CDN token can run to thousands of characters.
    const urls = [SITE + '/stream/seg.ts?id=credential#t=10', SITE + '/stream/seg2.ts?id=credential&token=' + 'Ab9_-~'.repeat(700)];
    const page = await inExtensionPage((args, done) => {
      Promise.all(args.urls.map((url) => chrome.runtime.sendMessage({
        type: 'SET_HEADERS',
        url,
        commands: [{operation: 'set', header: 'Cookie', value: args.cookie}],
      }).then(() => fetch(url, {cache: 'no-store'})).then(async (response) => ({
        status: response.status,
        cookie: await response.text(),
      })))).then(done).catch((e) => done({error: String(e)}));
    }, {urls, cookie: COOKIE});
    expect(page).toEqual([{status: 200, cookie: COOKIE}, {status: 200, cookie: COOKIE}]);
  });

  it('answers when Firefox refuses the header rule, so the load does not wait on it', async function() {
    // "Referer:" left empty in the source's header box: Firefox refuses a set with no value
    // ("value is required"), and the background never answered, so the request failed.
    const page = await inExtensionPage((args, done) => {
      const answer = chrome.runtime.sendMessage({
        type: 'SET_HEADERS',
        url: args.url,
        commands: [{operation: 'set', header: 'referer', value: ''}],
      }).then(() => 'answered', (e) => 'rejected: ' + e);
      const wait = new Promise((resolve) => setTimeout(() => resolve('no answer in 5 s'), 5000));
      Promise.race([answer, wait]).then((outcome) => done({outcome}));
    }, {url: SITE + '/stream/master.m3u8?id=refused'});
    console.log('      page:', JSON.stringify(page));
    expect(page.outcome).toBe('answered');
  });
});
