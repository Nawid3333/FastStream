// @ts-check
// Which way a page's requests go now. Firefox tells no extension when its VPN goes on or off, and a page whose player
// FastStream replaced may ask for nothing for minutes. So its frame is asked to load an address that exists nowhere
// (page-fetch.js): the background reads the request's proxy and cancels it, and nothing leaves Firefox.
import {PAGE_PORT_NAME} from '../player/network/PageFetch.mjs';

/** A name no server can have (RFC 6761). */
const CheckHost = 'way-check.faststream.invalid';
export const WayCheckUrls = [`https://${CheckHost}/*`];
/** Firefox holds the page's requests while its VPN starts, or while it asks whether to go on without it. */
const AnswerWaitMs = 3000;

export class VpnWayCheck {
  /**
   * @param {Object} env
   * @param {(tabId: number, info: {frameId: number, name: string}) => chrome.runtime.Port} env.connectTab
   */
  constructor({connectTab}) {
    this.connectTab = connectTab;
    /** @type {Map<string, {asked: Promise<boolean>, end: (seen: boolean) => void}>} */
    this.running = new Map();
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
      port.postMessage({way: `https://${CheckHost}/`});
    } catch (e) {
      end(false);
    }
    return promise;
  }

  /** @param {{tabId: number, frameId: number}} details - The request asked for. */
  seen(details) {
    this.running.get(`${details.tabId}:${details.frameId}`)?.end(true);
  }
}
