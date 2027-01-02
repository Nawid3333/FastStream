// Whose pages a tab's MPV counts on, in real tabs (#1122): the MPV Allowlist's ends with the list's pages, whether the
// next site opens in the same tab or in a new one; the user's stays on its website, through a reload, and ends on
// another. Firefox's own openerTabId and address changes decide it, which the unit tests (mpvSite.test.mjs) make up.
//
// The pages have no video: nothing is ever sent to mpv.

import http from 'node:http';

import {browser, expect} from '@wdio/globals';

import {inChrome} from '../classic-helpers.mjs';
import {hasExtensionApi} from '../extension-api.mjs';
import {EXTENSION_ID, EXTENSION_UUID, OPENER_URL} from '../wdio.extension.conf.mjs';

const ORIGIN = `moz-extension://${EXTENSION_UUID}`;
const PORT = 41951;
// One server, two websites: the MPV Allowlist names the first.
const LISTED = `http://127.0.0.1:${PORT}`;
const OTHER = `http://localhost:${PORT}`;

let server;
let extHandle;
let siteHandle;

/**
 * Saves FastStream's options and has the background load them.
 * @param {Object} options - Besides MPV mode and its list.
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
  }), JSON.stringify({mpvMode: true, mpvAllowlist: [LISTED], ...options}));
}

/**
 * The toolbar button's mode of the tab at an address, once the background has taken that address in.
 * @param {string} url
 * @return {Promise<string>} 'mpv', 'on' or 'off'.
 */
async function modeAt(url) {
  await browser.switchToWindow(extHandle);
  let mode;
  await browser.waitUntil(async () => {
    mode = await browser.execute(async (url) => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
      const key = `tabState:${tab?.id}`;
      if (!tab || (await chrome.storage.session.get(key))[key]?.url !== url) return null;
      if ((await chrome.action.getTitle({tabId: tab.id})).includes('MPV')) return 'mpv';
      return await chrome.action.getBadgeText({tabId: tab.id}) === 'On' ? 'on' : 'off';
    }, url);
    return mode !== null;
  }, {timeout: 15000, interval: 100, timeoutMsg: `the background never took in ${url}`});
  return mode;
}

/**
 * Opens an address in the site tab.
 * @param {string} url
 */
async function go(url) {
  await browser.switchToWindow(siteHandle);
  await browser.url(url);
}

/** Runs the MPV key's command in the site tab, as Firefox does for the key. */
async function pressMpvKey() {
  await browser.switchToWindow(siteHandle);
  const result = await inChrome((extId, done) => {
    const {ExtensionCommon} = ChromeUtils.importESModule('resource://gre/modules/ExtensionCommon.sys.mjs');
    const win = Services.wm.getMostRecentWindow('navigator:browser');
    const key = win.document.querySelector(
        `keyset[id="ext-keyset-id-${ExtensionCommon.makeWidgetId(extId)}"] key[key="F"][modifiers="alt"]`);
    key?.doCommand();
    done(!!key);
  }, EXTENSION_ID);
  expect(result).toBe(true);
}

/**
 * Clicks the page's link that opens a new tab, and closes that tab once its mode is read.
 * @param {string} url - Where the link leads.
 * @return {Promise<string>} The new tab's mode.
 */
async function modeOfOpened(url) {
  await browser.switchToWindow(siteHandle);
  const before = await browser.getWindowHandles();
  await browser.execute((url) => {
    document.getElementById('new').href = url;
  }, url);
  await browser.$('#new').click();
  let opened;
  await browser.waitUntil(async () => {
    opened = (await browser.getWindowHandles()).find((handle) => !before.includes(handle));
    return !!opened;
  }, {timeout: 10000, timeoutMsg: 'the link opened no tab'});
  const mode = await modeAt(url);
  await browser.switchToWindow(opened);
  await browser.closeWindow();
  await browser.switchToWindow(siteHandle);
  return mode;
}

describe('The pages a tab\'s MPV counts on', function() {
  before(async function() {
    server = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html'});
      res.end('<!doctype html><title>a site</title><a id="new" target="_blank" href="/">in a new tab</a>');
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
    if (server) await new Promise((r) => server.close(r));
  });

  for (const [lists, options, elsewhere] of [
    ['no Auto-enable list', {}, 'off'],
    ['an Auto-enable list for every site', {autoEnableURLs: ['~^https?://']}, 'on'],
  ]) {
    it(`keeps the MPV Allowlist's MPV to the list's site, with ${lists}`, async function() {
      await setOptions(options);
      await go(`${LISTED}/home`);
      expect(await modeAt(`${LISTED}/home`)).toBe('mpv');
      expect(await modeOfOpened(`${OTHER}/new-tab`)).toBe(elsewhere);
      expect(await modeOfOpened(`${LISTED}/new-tab`)).toBe('mpv');
      await go(`${OTHER}/same-tab`);
      expect(await modeAt(`${OTHER}/same-tab`)).toBe(elsewhere);
    });

    it(`keeps the MPV the user turned on to its website, with ${lists}`, async function() {
      await setOptions(options);
      await go(`${OTHER}/film/1`);
      expect(await modeAt(`${OTHER}/film/1`)).toBe(elsewhere);
      await pressMpvKey();
      await browser.switchToWindow(extHandle);
      await browser.waitUntil(async () => await modeAt(`${OTHER}/film/1`) === 'mpv',
          {timeout: 10000, timeoutMsg: 'the MPV key did not turn MPV on'});

      await browser.switchToWindow(siteHandle);
      await browser.refresh();
      expect(await modeAt(`${OTHER}/film/1`)).toBe('mpv');
      await go(`${OTHER}/film/2`);
      expect(await modeAt(`${OTHER}/film/2`)).toBe('mpv');
      expect(await modeOfOpened(`${OTHER}/film/3`)).toBe('mpv');

      // The listed site's MPV is the list's: back on the other one, the user's is over.
      await go(`${LISTED}/home`);
      expect(await modeAt(`${LISTED}/home`)).toBe('mpv');
      await go(`${OTHER}/film/4`);
      expect(await modeAt(`${OTHER}/film/4`)).toBe(elsewhere);
    });
  }
});
