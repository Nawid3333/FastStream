// @ts-check
/**
 * The query as written, including its delimiter, order and encoding.
 * @param {string} url - Without its fragment.
 * @return {string}
 */
function queryOf(url) {
  const start = url.indexOf('?');
  return start === -1 ? '' : url.slice(start);
}

/**
 * How two stream links with identical queries differ in host or path.
 * @typedef {Object} LinkChange
 * @property {string} oldStream - The stream's old link, without its fragment.
 * @property {string} newStream
 * @property {string} oldOrigin
 * @property {string} newOrigin
 * @property {Set<string>} oldTokens - The old link's path segments that changed.
 * @property {Set<string>} newTokens
 * @property {boolean} samePlace - The same origin and path.
 */

/**
 * @param {string} oldUrl
 * @param {string} newUrl
 * @return {?LinkChange} Null for links that are not http(s) or have different queries.
 */
export function linkChange(oldUrl, newUrl) {
  let before;
  let after;
  try {
    before = new URL(oldUrl);
    after = new URL(newUrl);
  } catch (e) {
    return null;
  }
  if (!/^https?:$/.test(before.protocol) || !/^https?:$/.test(after.protocol)) return null;
  const oldStream = oldUrl.split('#')[0];
  const newStream = newUrl.split('#')[0];
  // A changed query may select a different resource, even on the same host and path.
  if (queryOf(oldStream) !== queryOf(newStream)) return null;
  const oldParts = before.pathname.split('/');
  const newParts = after.pathname.split('/');
  const oldTokens = new Set();
  const newTokens = new Set();
  // Tokens only where the paths line up: segment by segment, the same depth.
  if (oldParts.length === newParts.length) {
    oldParts.forEach((part, i) => {
      if (part && newParts[i] && part !== newParts[i]) {
        oldTokens.add(part);
        newTokens.add(newParts[i]);
      }
    });
  }
  return {
    oldStream,
    newStream,
    oldOrigin: before.origin,
    newOrigin: after.origin,
    oldTokens,
    newTokens,
    samePlace: before.origin === after.origin && before.pathname === after.pathname,
  };
}

/**
 * A link with what the change issued anew left out, the same for a part under the old link and under the new one:
 * compared only, never fetched. The stream's own link stands for itself (a file whose whole link changed).
 * @param {string} url
 * @param {LinkChange} change
 * @param {boolean} old - Whether the link is one of the old stream's.
 * @return {string}
 */
export function looseLink(url, change, old) {
  const [withoutHash, ...hash] = url.split('#');
  const fragment = hash.length ? '#' + hash.join('#') : '';
  if (withoutHash === (old ? change.oldStream : change.newStream)) return 'stream:' + fragment;
  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return url;
  }
  const origin = old ? change.oldOrigin : change.newOrigin;
  const tokens = old ? change.oldTokens : change.newTokens;
  const host = change.oldOrigin !== change.newOrigin && parsed.origin === origin ? 'host:' : parsed.origin;
  const path = parsed.pathname.split('/').map((part) => tokens.has(part) ? 'token:' : part).join('/');
  return host + path + queryOf(withoutHash) + fragment;
}
