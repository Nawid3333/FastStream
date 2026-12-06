// Runs a function in a page of the installed extension, where chrome.* is available: the
// specs set options there (the auto-enable list) the way the options page does.
//
// window.open() gives the tab its URL before the extension page loads into it: the wait also needs
// chrome.storage.

import {browser} from '@wdio/globals';

import {executeWithDone} from './classic-helpers.mjs';
import {EXTENSION_UUID, OPENER_URL} from './wdio.extension.conf.mjs';

const PLAYER_PAGE = `moz-extension://${EXTENSION_UUID}/player/index.html`;

/**
 * Opens an extension page in its own focused tab via the web-accessible player page (geckodriver
 * refuses moz-extension://).
 * Found by URL: a fresh temporary add-on opens its own welcome tab at no fixed moment.
 * @param {string} pagePath - Path under the extension origin, e.g. '/player/options/index.html'.
 * @return {Promise<void>} Resolves once the page has loaded.
 */
export async function openExtensionPage(pagePath) {
  const target = `moz-extension://${EXTENSION_UUID}${pagePath}`;

  const handlesBefore = await browser.getWindowHandles();
  for (const h of handlesBefore.slice(1)) {
    await browser.switchToWindow(h);
    await browser.closeWindow();
  }
  await browser.switchToWindow(handlesBefore[0]);
  await browser.url(OPENER_URL);
  await browser.execute((u) => void window.open(u, '_blank'), PLAYER_PAGE + '?t=' + Date.now());

  // A replace takes more than a round to show in the URL: the target is sent again only after 2 s.
  /** @type {Map<string, number>} */
  const replaced = new Map();
  await browser.waitUntil(async () => {
    for (const h of await browser.getWindowHandles()) {
      await browser.switchToWindow(h);
      const url = await browser.getUrl();
      if (url === target) {
        return true;
      }
      if (url.startsWith(PLAYER_PAGE) && Date.now() - (replaced.get(h) ?? -Infinity) > 2000) {
        // A page still loading may refuse the script; the next round tries again.
        await browser.execute((u) => location.replace(u), target).then(() => replaced.set(h, Date.now()), () => {});
      }
    }
    return false;
  }, {timeout: 20000, interval: 200, timeoutMsg: `the extension page (${target}) never opened`});

  await browser.waitUntil(
      async () => browser.execute(() => document.readyState === 'complete'),
      {timeout: 30000, timeoutMsg: 'the extension page never finished loading'});
}

/**
 * Gives the player the driver is in a source, with the same call main.mjs makes for a
 * player tab's #url. A player inside a page ignores its hash (the page could hand it
 * made-up headers), and the extension's own player iframes get theirs from the background.
 * Does not wait for the source to load: the specs wait for the video themselves.
 * @param {string} url - The media URL.
 * @return {Promise<void>} Resolves once addSource has been called.
 */
export async function addSourceInPlayer(url) {
  const error = await browser.execute((u) => new Promise((done) => {
    Promise.all([
      import('/player/VideoSource.mjs'),
      import('/player/enums/PlayerModes.mjs'),
      import('/player/utils/URLUtils.mjs'),
    ]).then(([{VideoSource}, {PlayerModes}, {URLUtils}]) => {
      const mode = URLUtils.getModeFromExtension(URLUtils.get_url_extension(u)) || PlayerModes.DIRECT;
      window.fastStream.addSource(new VideoSource(u, {}, mode), true).catch((e) => {
        window.__addSourceError = String(e);
      });
      done(null);
    }, (e) => done(String(e)));
  }), url);
  if (error) {
    throw new Error('could not give the player its source: ' + error);
  }
}

/**
 * Runs a function in a page of the extension, where chrome.* is available.
 * @param {Function} fn - Called as fn(arg, done).
 * @param {*} arg - A serialisable argument.
 * @return {Promise<*>} Whatever fn passed to done.
 */
export async function inExtensionPage(fn, arg) {
  const opener = await browser.getWindowHandle();
  await browser.url(OPENER_URL);
  await browser.execute((u) => void window.open(u, '_blank'), PLAYER_PAGE + '?t=' + Date.now());
  let handle;
  await browser.waitUntil(async () => {
    for (const h of await browser.getWindowHandles()) {
      await browser.switchToWindow(h);
      if (!(await browser.getUrl()).startsWith(PLAYER_PAGE)) {
        continue;
      }
      // A page still loading may refuse the script; that is "not yet" too.
      const ready = await browser.execute(() => typeof chrome !== 'undefined' && !!chrome.storage?.local)
          .catch(() => false);
      if (ready) {
        handle = h;
        return true;
      }
    }
    return false;
  }, {timeout: 20000, interval: 200, timeoutMsg: 'the extension page never opened'});
  try {
    return await executeWithDone(fn, arg);
  } finally {
    await browser.switchToWindow(handle);
    await browser.closeWindow();
    await browser.switchToWindow(opener);
  }
}

/**
 * Saves options the way the options page does, and has the background reload them.
 * @param {Object} options - The options to save; everything else takes its default.
 */
export async function setOptions(options) {
  await inExtensionPage((options, done) => {
    chrome.storage.local.set({options: JSON.stringify(options)}, () => {
      chrome.runtime.sendMessage({type: 'LOAD_OPTIONS'}, () => {
        void chrome.runtime.lastError;
        setTimeout(() => done(true), 500);
      });
    });
  }, options);
}
