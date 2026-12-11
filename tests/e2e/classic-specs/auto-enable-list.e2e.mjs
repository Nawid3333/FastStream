// The "Auto-enable URLs" list, as the background reads it.
//
// A `-domain` line leaves that site alone: a manifest link there is not redirected into the player
// (the declarativeNetRequest rule). The list goes through UrlMatchList (unit-tested line by line);
// backgroundRobustness.test.mjs covers the tabs it turns on.

import http from 'node:http';

import {browser, expect} from '@wdio/globals';

import {EXTENSION_UUID, OPENER_URL} from '../wdio.extension.conf.mjs';
import {hasExtensionApi} from '../extension-api.mjs';

const ORIGIN = `moz-extension://${EXTENSION_UUID}`;
const PORT = 41990;
// One server, two hostnames: the list excludes one of them.
const EXCLUDED = `http://localhost:${PORT}`;
const OTHER = `http://127.0.0.1:${PORT}`;

let server;
// The pages the server was asked for by a navigation (Sec-Fetch-Dest: document). A
// redirected link never reaches the server as one; the player it lands in then fetches
// the manifest itself, which is not a navigation.
const navigations = [];
let extHandle;
let siteHandle;

/**
 * Saves FastStream's options and has the background load them.
 * @param {Object} options - The whole options object to store.
 */
async function setOptions(options) {
  await browser.switchToWindow(extHandle);
  await browser.execute((json) => new Promise((done) => {
    chrome.storage.local.set({options: json}, () => {
      chrome.runtime.sendMessage({type: 'LOAD_OPTIONS'}, () => {
        void chrome.runtime.lastError;
        done(true);
      });
    });
  }), JSON.stringify(options));
  // loadOptions rebuilds the redirect rule after it answers.
  await browser.pause(1000);
}

/**
 * Opens a URL in the site tab the way a link would.
 * @param {string} url - Where to go.
 */
async function openInSiteTab(url) {
  await browser.switchToWindow(siteHandle);
  await browser.url(OPENER_URL);
  await browser.execute((u) => {
    window.location.href = u;
  }, url);
}

describe('The Auto-enable URLs list', function() {
  before(async function() {
    server = http.createServer((req, res) => {
      if (req.headers['sec-fetch-dest'] === 'document') navigations.push(req.url);
      if (req.url.endsWith('.m3u8')) {
        // As a page, so Firefox shows it in the tab rather than downloading it.
        res.writeHead(200, {'Content-Type': 'text/html'});
        res.end('<!doctype html><title>manifest</title><pre>#EXTM3U\n#EXT-X-ENDLIST</pre>');
        return;
      }
      res.writeHead(200, {'Content-Type': 'text/html'});
      res.end('<!doctype html><title>auto-enable list</title><p>no media here</p>');
    });
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(PORT, '127.0.0.1', resolve);
    });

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
    siteHandle = (await browser.getWindowHandles()).find((h) => h !== extHandle);
  });

  after(async function() {
    await setOptions({});
    if (server) await new Promise((r) => server.close(r));
  });

  it('auto-enables a matching navigation with a packaged regex rule', async function() {
    const url = OTHER + '/watch/42';
    await setOptions({autoEnableURLs: ['~/WATCH/[0-9]+$']});
    await openInSiteTab(url);
    await browser.waitUntil(async () => (await browser.getUrl()) === url);
    await browser.switchToWindow(extHandle);
    await browser.waitUntil(async () => {
      const badge = await browser.execute((address) => new Promise((done) => {
        chrome.tabs.query({}, (tabs) => {
          const tab = tabs.find((item) => item.url === address);
          if (tab) chrome.action.getBadgeText({tabId: tab.id}, done);
          else done(null);
        });
      }), url);
      return badge === 'On';
    }, {timeout: 10000, timeoutMsg: 'the regex rule did not auto-enable the tab'});
  });

  it('does not redirect a manifest link on a -domain site into the player', async function() {
    await setOptions({playStreamURLs: true, autoEnableURLs: ['-localhost']});

    // The rule works: the same manifest on the other hostname goes to the player, and is
    // never navigated to - the rule redirects before the request is sent.
    await openInSiteTab(`${OTHER}/control.m3u8`);
    await browser.waitUntil(async () => (await browser.getUrl()).startsWith(ORIGIN + '/player/index.html'),
        {timeout: 15000, timeoutMsg: 'a manifest link was not redirected at all, so this test proves nothing'});
    expect(navigations).not.toContain('/control.m3u8');

    await openInSiteTab(`${EXCLUDED}/excluded.m3u8`);
    await browser.waitUntil(async () => navigations.includes('/excluded.m3u8'), {
      timeout: 15000,
      timeoutMsg: 'the manifest link on the excluded site never reached the server: it was redirected',
    });
    await browser.pause(1000);
    expect(await browser.getUrl()).not.toMatch(new RegExp('^' + ORIGIN));
  });
});
