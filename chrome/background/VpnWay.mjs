// @ts-check
// Which way a page's requests go now. Firefox tells no extension when its VPN goes on or off, and a page whose player
// FastStream replaced may ask for nothing for minutes. So its frame is asked to load an address that exists nowhere
// (page-fetch.js): the background reads the request's proxy and cancels it, and nothing leaves Firefox.
import {PAGE_PORT_NAME} from '../player/network/PageFetch.mjs';

/** page-fetch.js's WAY_CHECK_URL, of a name no server can have (RFC 6761). */
export const WayCheckUrls = ['https://way-check.faststream.invalid/*'];
/** Firefox holds the page's requests while its VPN starts, or while it asks whether to go on without it. */
const AnswerWaitMs = 3000;

export class VpnWayCheck {
  /**
   * @param {Object} env
   * @param {import('./VpnProxyMirror.mjs').VpnProxyMirror} env.mirror
   * @param {() => Promise<*>} env.ready - The mirror knows the permission, and what it knew before the background went.
   * @param {(tabId: number, info: {frameId: number, name: string}) => chrome.runtime.Port} env.connectTab
   */
  constructor({mirror, ready, connectTab}) {
    this.mirror = mirror;
    this.ready = ready;
    this.connectTab = connectTab;
    /** @type {Map<string, {asked: Promise<boolean>, end: (seen: boolean) => void}>} */
    this.running = new Map();
  }

  /**
   * How a player's source comes, its page asked for the way it goes now.
   * @param {string} url
   * @param {{id?: number, incognito?: boolean}|undefined} tab - The player's.
   * @param {number} [pageFrameId] - The frame the player is in.
   * @return {Promise<ReturnType<import('./VpnProxyMirror.mjs').VpnProxyMirror['status']> & {moved: boolean, sure: boolean}>}
   *     moved: the VPN went on or off since the page got the link. sure: the page answered.
   */
  async status(url, tab, pageFrameId) {
    const {mirror} = this;
    await this.ready();
    // Before the page is asked: its link was made for the way known so far.
    const page = mirror.notePlayer(url, tab?.id, pageFrameId);
    const sure = !!page && mirror.mayMatter() && await this.ask(page.home, page.frameId);
    return {...mirror.status(url, !!tab?.incognito, tab?.id, pageFrameId), moved: !!page && mirror.hasMoved(url, page), sure};
  }

  /**
   * The pages a refused stream's link is asked for anew from, the way each frame goes now known.
   * @param {Array<{url: string, frameId: number}>} pages
   * @param {string} url - The refused link.
   * @param {{id: number, incognito?: boolean}} tab - The player's.
   * @param {number} [pageFrameId] - The frame the player is in.
   * @return {Promise<ReturnType<import('./VpnProxyMirror.mjs').VpnProxyMirror['followPages']>>}
   */
  async followPages(pages, url, tab, pageFrameId) {
    const {mirror} = this;
    await this.status(url, tab, pageFrameId);
    if (mirror.mayMatter()) {
      await Promise.all(pages.filter(({frameId}) => frameId !== pageFrameId).map(({frameId}) => this.ask(tab.id, frameId)));
    }
    return mirror.followPages(pages, url, tab.id, pageFrameId);
  }

  /**
   * @param {number} tabId
   * @param {number} frameId
   * @return {Promise<boolean>} Whether its request was seen: the mirror knows the frame's way now.
   */
  ask(tabId, frameId) {
    const key = `${tabId}:${frameId}`;
    const running = this.running.get(key);
    if (running) return running.asked;
    /** @type {PromiseWithResolvers<boolean>} */
    const {promise, resolve} = Promise.withResolvers();
    /** @type {?chrome.runtime.Port} */
    let port = null;
    const end = (/** @type {boolean} */ seen) => {
      if (!this.running.delete(key)) return;
      clearTimeout(timer);
      resolve(seen);
      try {
        port?.disconnect();
      } catch (e) {
        // Gone already.
      }
    };
    const timer = setTimeout(() => end(false), AnswerWaitMs);
    this.running.set(key, {asked: promise, end});
    try {
      port = this.connectTab(tabId, {frameId, name: PAGE_PORT_NAME});
      // Its answer is the cancelled request's failure: by then the request was seen, or never made.
      port.onMessage.addListener(() => end(false));
      port.onDisconnect.addListener(() => {
        // Read, or Firefox logs it: a frame that is gone.
        void chrome.runtime.lastError;
        end(false);
      });
      port.postMessage({way: true});
    } catch (e) {
      end(false);
    }
    return promise;
  }

  /**
   * @param {{tabId: number, frameId: number, incognito?: boolean, proxyInfo?: *}} details - The request asked for. One
   *     that Firefox let go only after the wait tells the way all the same.
   * @return {{cancel: true}}
   */
  seen(details) {
    this.mirror.noteWay(details);
    this.running.get(`${details.tabId}:${details.frameId}`)?.end(true);
    return {cancel: true};
  }
}
