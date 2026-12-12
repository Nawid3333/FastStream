// @ts-check
import {URLUtils} from '../player/utils/URLUtils.mjs';

// Firefox's Back gives a page its old document, and with it an old signed link: the page is fetched anew for a fresh one.

const MAX_PAGE_LENGTH = 4 * 1024 * 1024;

const PAGE_TIMEOUT_MS = 15000;

/**
 * Same host and path, without downgrading HTTPS; of several, the one that kept most parameters (none on a tie): a
 * hoster changes its link's signature and issue time, and keeps the rest.
 * @param {string} text
 * @param {string} refused
 * @return {?string}
 */
export function findFreshLink(text, refused) {
  let dead;
  try {
    dead = new URL(refused);
  } catch (e) {
    return null;
  }
  const old = URLUtils.withTimestamp(refused, null);
  // Looked up per parameter: a page may hold thousands of links with hundreds each.
  /** @type {Map<string, Set<string>>} */
  const oldParameters = new Map();
  for (const [name, value] of dead.searchParams) {
    if (name === 'faststream-timestamp') continue;
    const values = oldParameters.get(name);
    if (values) values.add(value);
    else oldParameters.set(name, new Set([value]));
  }
  const seen = new Set([old]);
  /** @type {?string} */
  let best = null;
  let bestKept = -1;
  const readings = [text, text.replace(/\\\//g, '/').replace(/\\u0026/gi, '&'), text.replace(/&amp;/g, '&')];
  for (const page of readings) {
    for (const match of page.matchAll(/https?:\/\/[^\s"'<>`\\]+/g)) {
      // As the page wrote it: a signed link is taken byte for byte. Not by a regex, which is quadratic on "....".
      let end = match[0].length;
      while ('.,;)'.includes(match[0][end - 1])) end--;
      const link = match[0].slice(0, end);
      // Still escaped, or cut at a script's escape: that escape's own reading has it whole.
      if (link.includes('&amp;') || page[/** @type {number} */ (match.index) + match[0].length] === '\\') continue;
      if (seen.has(link)) continue;
      seen.add(link);
      let candidate;
      try {
        candidate = new URL(link);
      } catch (e) {
        continue;
      }
      if (candidate.host !== dead.host || candidate.pathname !== dead.pathname) continue;
      if (dead.protocol === 'https:' && candidate.protocol !== 'https:') continue;
      let kept = 0;
      for (const [name, value] of candidate.searchParams) {
        if (oldParameters.get(name)?.has(value)) kept++;
      }
      if (kept > bestKept) {
        best = link;
        bestKept = kept;
      } else if (kept === bestKept) {
        best = null;
      }
    }
  }
  return best;
}

/**
 * Read as it comes, at most MAX_PAGE_LENGTH: a huge answer is not held whole.
 * @param {Response} response
 * @return {Promise<string>}
 */
async function readPage(response) {
  const type = response.headers.get('Content-Type') || '';
  if (type && !/text|html|json|javascript|xml/i.test(type)) {
    response.body?.cancel().catch(() => {});
    return '';
  }
  if (!response.body) return (await response.text()).slice(0, MAX_PAGE_LENGTH);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < MAX_PAGE_LENGTH) {
      const {done, value} = await reader.read();
      if (done) break;
      text += decoder.decode(value, {stream: true});
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return text.slice(0, MAX_PAGE_LENGTH);
}

/**
 * @param {string[]} pages
 * @param {string} refused
 * @param {typeof fetch} [fetchPage]
 * @return {Promise<?string>}
 */
export async function fetchFreshLink(pages, refused, fetchPage = fetch) {
  for (const page of pages) {
    try {
      // As the page asks: with its site's cookies.
      const response = await fetchPage(page, {
        cache: 'no-store',
        credentials: 'include',
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      });
      if (!response.ok) continue;
      const fresh = findFreshLink(await readPage(response), refused);
      if (fresh) return fresh;
    } catch (e) {
      console.warn('Could not fetch a page for a new link', page, e);
    }
  }
  return null;
}
