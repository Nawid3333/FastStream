// @ts-check
// Fetches for the player as the page itself would (page transport, docs/notes/player.md).
(() => {
  const PIECE_BYTES = 64 * 1024; // Also checked by PageFetchChannel.
  const PORT_NAME = 'faststream-page-fetch';
  // The headers a request may name; the rest are the page's own (cookies, Referer, Origin).
  const ALLOWED_HEADERS = new Set(['range', 'accept', 'if-range']);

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
    /** @type {Map<number, {controller: AbortController, pull?: () => void}>} */
    const running = new Map();
    let open = true;
    port.onDisconnect.addListener(() => {
      open = false;
      running.forEach(({controller}) => controller.abort());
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
        running.get(msg.abort)?.controller.abort();
        running.delete(msg.abort);
        return;
      }
      if (typeof msg.pull === 'number') {
        running.get(msg.pull)?.pull?.();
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
      const request = {controller: new AbortController()};
      running.set(id, request);
      load(id, target.href, headers, msg.priority, request).catch(() => {});
    });

    /**
     * @param {number} id
     * @param {string} url
     * @param {Object<string, string>} headers
     * @param {*} priority - 'high', 'low' or 'auto' (FetchLoader's).
     * @param {{controller: AbortController, pull?: () => void}} request
     */
    async function load(id, url, headers, priority, request) {
      const {controller} = request;
      const {signal} = controller;
      /** @param {unknown} e */
      function fail(e) {
        running.delete(id);
        const error = /** @type {Error} */ (e);
        send({id, error: error?.name === 'AbortError' ? 'AbortError' : String(error?.message || e)});
      }
      try {
        const response = await pageFetch(url, {
          headers,
          // FastStream keeps what it loads itself (FetchLoader's reason for no-store).
          cache: 'no-store',
          priority: priority === 'high' || priority === 'low' ? priority : 'auto',
          signal,
        });
        if (signal.aborted) {
          response.body?.cancel().catch(() => {});
          return;
        }
        /** @type {Object<string, string>} */
        const head = {};
        response.headers.forEach((value, name) => {
          head[name] = value;
        });
        const reader = response.body?.getReader();
        if (reader) {
          signal.addEventListener('abort', () => reader.cancel().catch(() => {}), {once: true});
          /** @type {Uint8Array|undefined} */
          let piece;
          let offset = 0;
          let reading = false;
          request.pull = async () => {
            if (reading || signal.aborted) return;
            reading = true;
            try {
              while (!piece || offset === piece.byteLength) {
                const {done, value} = await reader.read();
                if (signal.aborted) return;
                if (done) {
                  running.delete(id);
                  send({id, done: true});
                  return;
                }
                piece = value;
                offset = 0;
              }
              const end = Math.min(offset + PIECE_BYTES, piece.byteLength);
              // Copy just the next piece; the backing buffer may be larger.
              const chunk = new Uint8Array(piece.subarray(offset, end));
              offset = end;
              if (!send({id, chunk})) {
                running.delete(id);
                controller.abort();
              }
            } catch (e) {
              if (!signal.aborted) fail(e);
            } finally {
              reading = false;
            }
          };
        }
        if (!send({id, status: response.status, statusText: response.statusText, url: answeredAt(response, url), headers: head})) {
          running.delete(id);
          controller.abort();
        } else if (!reader) {
          running.delete(id);
          send({id, done: true});
        }
      } catch (e) {
        if (!signal.aborted) fail(e);
      }
    }
  });
})();
