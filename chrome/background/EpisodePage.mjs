// @ts-check
// Whether two addresses are the same page of a site, for MPV autoplay: which page mpv's episode came from.

// Query parameters that name what a page shows. Others (t, lang, server, a tracker's) leave the page the same one.
const PageKey = /^(v|vid|id|video|video_?id|watch|p|e|eps|epi|episodio|(ep|episode)(_?(id|no|nr|num|number))?|folge|s|season|staffel)$/;

/**
 * @param {string|undefined} address
 * @return {?string} The page's host, path and naming parameters; null for no address.
 */
function pageKey(address) {
  let url;
  try {
    url = new URL(String(address));
  } catch (e) {
    return null;
  }
  let path = url.pathname;
  try {
    path = decodeURI(path);
  } catch (e) {
    // Kept as it is written.
  }
  while (path.endsWith('/')) path = path.slice(0, -1);
  const named = [...url.searchParams].map(([key, value]) => [key.toLowerCase(), value])
      .filter(([key]) => PageKey.test(key)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // A site whose script keeps the page in the hash (#/episode-5, #!episode-5).
  const route = /^#[/!]/.test(url.hash) ? url.hash : '';
  return JSON.stringify([url.host, path, named, route]);
}

/**
 * A reload, a time, a language or a hoster in the query, another scheme or a last slash leave it the same page.
 * @param {string|undefined} a
 * @param {string|undefined} b
 * @return {boolean}
 */
export function isSamePage(a, b) {
  const key = pageKey(a);
  return key !== null && key === pageKey(b);
}
