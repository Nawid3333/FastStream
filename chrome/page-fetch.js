// @ts-check
// Fetches for the player as the page itself would (page transport, docs/notes/player.md).
(() => {
  const PORT_NAME = 'faststream-page-fetch';
  // The headers a request may name; the rest are the page's own (cookies, Referer, Origin).
  const ALLOWED_HEADERS = new Set(['range', 'accept', 'if-range']);
  // VpnWay.mjs's address, which the background cancels: no other one can be asked for.
  const WAY_CHECK_URL = 'https://way-check.faststream.invalid/';

  /**
   * Keeps the request's fragment, which a Response's URL drops, unless it was redirected.
   * @param {Response} response
   * @param {string} url - The request's.
   * @return {string}
   */
  function answeredAt(response, url) {
    return response.url && response.url !== url.split('#')[0] ? response.url : url;
  }

  /**
   * Other sites whose answer Firefox refused to a request with the page's cookies: one that allows
   * every site (Access-Control-Allow-Origin: *) allows none with credentials. Asked without them
   * from then on, as the page's own player asks them.
   * @type {Set<string>}
   */
  const withoutCookies = new Set();

  /**
   * @param {string} url
   * @param {RequestInit} init
   * @return {Promise<Response>}
   */
  async function pageFetch(url, init) {
    const origin = new URL(url).origin;
    const sameSite = origin === location.origin;
    if (sameSite || !withoutCookies.has(origin)) {
      try {
        return await fetch(url, {...init, credentials: 'include'});
      } catch (e) {
        if (sameSite || init.signal?.aborted) throw e;
      }
    }
    const response = await fetch(url, {...init, credentials: 'same-origin'});
    if (response.ok) {
      withoutCookies.add(origin);
    } else if (response.status === 401 || response.status === 403) {
      // A part of that site that needs the cookies after all: its next request asks with them first.
      withoutCookies.delete(origin);
    }
    return response;
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== PORT_NAME) return;
    // Only this extension can open this port: no web page can call tabs.connect.
    if (port.sender?.id !== chrome.runtime.id || !String(port.sender?.url || '').startsWith(chrome.runtime.getURL(''))) {
      port.disconnect();
      return;
    }
    /** @type {Map<number, AbortController>} */
    const running = new Map();
    let open = true;
    port.onDisconnect.addListener(() => {
      open = false;
      running.forEach((controller) => controller.abort());
      running.clear();
    });
    /** @param {*} message */
    const send = (message) => {
      if (!open) return false;
      try {
        port.postMessage(message);
        return true;
      } catch (e) {
        open = false;
        return false;
      }
    };

    port.onMessage.addListener((/** @type {*} */ msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (typeof msg.abort === 'number') {
        running.get(msg.abort)?.abort();
        running.delete(msg.abort);
        return;
      }
      if (msg.way === true) {
        // An image: the page's own load, so it goes the page's way, but no policy of the page forbids it (VpnWay.mjs).
        const image = new Image();
        image.onerror = image.onload = () => send({way: true});
        image.src = WAY_CHECK_URL;
        return;
      }
      const {id, url} = msg;
      if (typeof id !== 'number' || typeof url !== 'string' || running.has(id)) return;
      let target;
      try {
        target = new URL(url, location.href);
      } catch (e) {
        send({id, error: 'Invalid URL'});
        return;
      }
      if (target.protocol !== 'https:' && target.protocol !== 'http:') {
        send({id, error: 'Not an http(s) URL'});
        return;
      }
      /** @type {Object<string, string>} */
      const headers = {};
      for (const [name, value] of Object.entries(msg.headers || {})) {
        if (ALLOWED_HEADERS.has(name.toLowerCase()) && typeof value === 'string') headers[name] = value;
      }
      const controller = new AbortController();
      running.set(id, controller);
      // load() answers every failure on the port itself: nothing is left to catch.
      load(id, target.href, headers, msg.priority, controller.signal).catch(() => {}).finally(() => running.delete(id));
    });

    /**
     * @param {number} id
     * @param {string} url
     * @param {Object<string, string>} headers
     * @param {*} priority - 'high', 'low' or 'auto' (FetchLoader's).
     * @param {AbortSignal} signal
     */
    async function load(id, url, headers, priority, signal) {
      try {
        const response = await pageFetch(url, {
          headers,
          // FastStream keeps what it loads itself (FetchLoader's reason for no-store).
          cache: 'no-store',
          priority: priority === 'high' || priority === 'low' ? priority : 'auto',
          signal,
        });
        /** @type {Object<string, string>} */
        const head = {};
        response.headers.forEach((value, name) => {
          head[name] = value;
        });
        if (!send({id, status: response.status, statusText: response.statusText, url: answeredAt(response, url), headers: head})) {
          return;
        }
        if (!response.body) {
          send({id, done: true});
          return;
        }
        const reader = response.body.getReader();
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          // A copy of the piece this script owns: one from the page's world could not be sent.
          if (!send({id, chunk: new Uint8Array(value)})) {
            reader.cancel().catch(() => {});
            return;
          }
        }
        send({id, done: true});
      } catch (e) {
        const error = /** @type {Error} */ (e);
        send({id, error: error?.name === 'AbortError' ? 'AbortError' : String(error?.message || e)});
      }
    }
  });
})();
