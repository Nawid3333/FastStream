// @ts-check
import {siteOfHost} from '../player/VideoSource.mjs';

// Where a tab's MPV counts: docs/notes/mpv.md, "MPV stays on its own website".

/** @typedef {import('./TabTracker.mjs').TabHolder & import('./background.mjs').TabExtras} Tab */

/**
 * @param {string|null|undefined} url
 * @return {?string} Null for a blank or new tab, which is no website yet.
 */
export function websiteOf(url) {
  try {
    const {protocol, hostname} = new URL(String(url));
    if (protocol === 'about:') return null;
    return hostname ? siteOfHost(hostname) : protocol;
  } catch (e) {
    return null;
  }
}

/**
 * For the page the tab goes to: the MPV Allowlist's MPV stays on the pages it names, the user's on the website they turned
 * it on for (armed in a blank tab: the first one opened there). Anywhere else it ends, and the lists decide the page.
 * @param {Tab} tab - Its url is the new page's.
 * @param {boolean} listed - Whether the MPV Allowlist names the page.
 */
export function keepMpvOnItsSite(tab, listed) {
  if (!tab.isMpv) {
    return;
  }
  if (tab.regexMatched) {
    if (listed) return;
  } else {
    const site = websiteOf(tab.url);
    if (!site) return;
    tab.mpvSite ??= site;
    if (tab.mpvSite === site) {
      if (!listed) {
        // Only the list's pages have their first stream sent; back on them, that start counts again.
        tab.mpvOnPlay = true;
        tab.mpvMatched = false;
      }
      return;
    }
  }
  tab.isOn = false;
  tab.isMpv = false;
  tab.mpvOnPlay = false;
  tab.regexMatched = false;
  tab.mpvMatched = false;
}
