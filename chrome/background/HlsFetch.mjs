// @ts-check
import {isLocalAddress} from './LocalAddress.mjs';

const GUARD_HEADER = 'x-faststream-hls-hop';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * @param {string} url
 * @param {boolean} allowLocal
 * @return {boolean}
 */
export function allowsHlsUrl(url, allowLocal) {
  return /^https?:\/\//i.test(url) && (allowLocal || !isLocalAddress(url));
}

/**
 * Firefox hides Location from a manual fetch's opaque redirect response. Read it
 * through webRequest, using a request marker removed before sending the headers.
 * Fetch never follows a restricted redirect on its own.
 * @param {typeof chrome.webRequest} webRequest
 * @return {(url: string, init?: RequestInit) => Promise<Response>}
 */
export function createPublicHlsFetch(webRequest) {
  /** @type {Map<string, {requestId?: string, location?: string}>} */
  const pending = new Map();
  /** @type {Map<string, {location?: string}>} */
  const requests = new Map();
  const filter = {urls: ['http://*/*', 'https://*/*'], tabId: -1};
  webRequest.onBeforeSendHeaders.addListener((details) => {
    if (!details.requestHeaders) return;
    const marker = details.requestHeaders.find((header) => header.name.toLowerCase() === GUARD_HEADER);
    if (!marker) return;
    const hop = marker.value && pending.get(marker.value);
    if (!hop) return;
    hop.requestId = details.requestId;
    requests.set(details.requestId, hop);
    return {requestHeaders: details.requestHeaders.filter((header) => header !== marker)};
  }, filter, ['blocking', 'requestHeaders']);
  webRequest.onHeadersReceived.addListener((details) => {
    const hop = requests.get(details.requestId);
    if (hop && REDIRECTS.has(details.statusCode)) {
      hop.location = details.responseHeaders?.find((header) => header.name.toLowerCase() === 'location')?.value;
    }
  }, filter, ['responseHeaders']);

  return async (input, init) => {
    let url = new URL(input);
    const headers = new Headers(init?.headers);
    for (let redirects = 0; redirects <= 20; redirects++) {
      if (!allowsHlsUrl(url.href, false) || url.username || url.password) throw new TypeError('HLS destination refused');
      init?.signal?.throwIfAborted();
      const marker = crypto.randomUUID();
      const hop = /** @type {{requestId?: string, location?: string}} */ ({});
      pending.set(marker, hop);
      headers.set(GUARD_HEADER, marker);
      try {
        const response = await fetch(url.href, {...init, headers, redirect: 'manual'});
        if (response.type !== 'opaqueredirect') return response;
      } finally {
        pending.delete(marker);
        if (hop.requestId) requests.delete(hop.requestId);
      }
      if (!hop.location) break;
      const next = new URL(hop.location, url);
      if (next.origin !== url.origin) headers.delete('authorization');
      url = next;
    }
    throw new TypeError('HLS redirect refused');
  };
}
