// @ts-check
import {EnvUtils} from './EnvUtils.mjs';
import {RequestUtils} from './RequestUtils.mjs';

// The user's OpenSubtitles sign-in (docs/notes/player.md, "OpenSubtitles sign-in"). The token
// /login gives is kept in the extension's storage.local, outside the settings (so never in the
// settings file or the cloud copy); it lasts 24 hours. The password is kept with it only when the
// user ticks "Stay signed in", to sign in again when the token ends (renewSignIn). Sending either
// is Mozilla's "authenticationInfo": only with the user's consent, asked for when they sign in
// (the optional data permission in build.mjs). A player framed in a page has no permissions API:
// there the account being kept is the consent, as it is kept only while the consent stands
// (watchConsent, in the background).

export const OPENSUBTITLES_API_KEY = 'jolY3ZCVYguxFxl8CkIKl52zpHJT2eTw';
const OPENSUBTITLES_HOST = 'api.opensubtitles.com';
// The hosts a sign-in may move the downloads to (VIP accounts get their own): fixed here, as
// the answer's base_url is not trusted with the token.
const ASSIGNABLE_HOSTS = [OPENSUBTITLES_HOST, 'vip-api.opensubtitles.com'];
export const ACCOUNT_KEY = 'openSubtitlesAccount';
// When OpenSubtitles gives the downloads back, from the last download's answer.
export const RESET_KEY = 'openSubtitlesReset';
const CONSENT = /** @type {any} */ ({data_collection: ['authenticationInfo']});

/**
 * @typedef {Object} OpenSubtitlesAccount
 * @property {string} username
 * @property {string} token - The JWT /login gave.
 * @property {string} host - The API host for this account's requests.
 * @property {string} [password] - Only with "Stay signed in": signs in again when the token ends.
 */

/**
 * @typedef {Object} Renewal
 * @property {?OpenSubtitlesAccount} account - The account to use now; null: go without one.
 * @property {boolean} ended - The sign-in is gone: the user signs in again.
 */

/**
 * @typedef {'consent'|'wrong'|'email'|'busy'|'down'} SignInError - No consent to send the
 *     sign-in; the password or username was refused; an e-mail address was typed (the API takes
 *     the username only); too many sign-ins; or no answer.
 */

// How much of OpenSubtitles' own words a refusal shows.
const REASON_MAX = 200;

/**
 * Why OpenSubtitles refused, in its own words: its answer's message (else its errors) and the
 * HTTP status. Shown as text; its control and format characters (bidi overrides) become spaces.
 * @param {{status: number, response: *}} result - The request's result.
 * @return {?string} "OpenSubtitles: <its words>; HTTP <status>", or null without an answer.
 */
export function refusalReason(result) {
  if (!result.status) return null;
  const answer = result.response;
  const message = typeof answer?.message === 'string' ? answer.message.trim() : '';
  const said = message ||
    (Array.isArray(answer?.errors) ? answer.errors.filter((/** @type {*} */ e) => typeof e === 'string').join(', ') : '');
  const text = Array.from(said.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim()).slice(0, REASON_MAX).join('').trim();
  return text ? `OpenSubtitles: ${text}; HTTP ${result.status}` : `HTTP ${result.status}`;
}


/**
 * @param {*} baseUrl - The login answer's base_url: a host, with or without a scheme.
 * @return {string} The host for the account's requests: one of ASSIGNABLE_HOSTS, else the
 *     default one.
 */
export function assignedHost(baseUrl) {
  if (typeof baseUrl !== 'string') return OPENSUBTITLES_HOST;
  const host = baseUrl.trim().replace(/^https:\/\//i, '').replace(/\/.*$/s, '').toLowerCase();
  return ASSIGNABLE_HOSTS.includes(host) ? host : OPENSUBTITLES_HOST;
}

/**
 * @param {*} stored
 * @return {stored is OpenSubtitlesAccount}
 */
function isAccount(stored) {
  return !!stored && typeof stored === 'object' && typeof stored.username === 'string' &&
    typeof stored.token === 'string' && stored.token !== '' && ASSIGNABLE_HOSTS.includes(stored.host) &&
    (stored.password === undefined || (typeof stored.password === 'string' && stored.password !== ''));
}

/** @return {boolean} Whether there is extension storage to keep a sign-in (not the web build). */
export function hasStorage() {
  return EnvUtils.isExtension() && !!chrome.storage?.local;
}

/**
 * @param {string} version - The extension's: OpenSubtitles asks for the app's name and version.
 * @return {Array<Object>} The header command setting the User-Agent.
 */
export function userAgent(version) {
  return [{operation: 'set', header: 'User-Agent', value: 'FastStream V' + version}];
}

/**
 * A request to OpenSubtitles' API, with FastStream's API key and User-Agent; with an account, on
 * the account's host and with its token.
 * @param {string} path - After /api/v1/.
 * @param {?OpenSubtitlesAccount} account
 * @param {string} version
 * @param {{method?: string, data?: string, query?: Object<string, string>, usePlusForSpaces?: boolean}} [options]
 * @return {Promise<import('./RequestUtils.mjs').RequestResult>}
 */
export function apiRequest(path, account, version, options = {}) {
  /** @type {Object<string, string>} */
  const headers = {'Api-Key': OPENSUBTITLES_API_KEY, 'Accept': 'application/json'};
  if (options.data !== undefined) headers['Content-Type'] = 'application/json';
  if (account) headers['Authorization'] = 'Bearer ' + account.token;
  return RequestUtils.request({
    ...options,
    url: `https://${account?.host ?? OPENSUBTITLES_HOST}/api/v1/${path}`,
    responseType: 'json',
    headers,
    header_commands: userAgent(version),
  });
}

/**
 * Asks the user's consent to send their sign-in to OpenSubtitles. Call it in the click itself,
 * before any await: Firefox refuses a request made after the user's action is over.
 * @return {Promise<boolean>}
 */
export function askConsent() {
  try {
    return Promise.resolve(chrome.permissions.request(CONSENT)).then((granted) => granted === true, () => false);
  } catch (e) {
    return Promise.resolve(false);
  }
}

/**
 * @return {boolean} Whether this page can ask for the consent: not a player framed in a page,
 *     which has no permissions API, nor the web build.
 */
export function canAskConsent() {
  return EnvUtils.isExtension() && typeof chrome.permissions?.request === 'function';
}

/**
 * @return {Promise<?boolean>} Whether Firefox says the user consented (and has not withdrawn it);
 *     null when it could not say: no reason to forget the account.
 */
async function consentGranted() {
  try {
    return (await chrome.permissions.contains(CONSENT)) === true;
  } catch (e) {
    return null;
  }
}

/**
 * @return {Promise<?boolean>} Whether a kept account may be used: Firefox's answer where the page
 *     can ask it, else yes (the account is kept only while the consent stands).
 */
async function consentStands() {
  return typeof chrome.permissions?.contains !== 'function' || consentGranted();
}

/**
 * Gives the consent back: it is needed only while signed in, and Firefox shows it in about:addons
 * ("Permissions and data") as long as it stands. Not where there is no permissions API (a framed player).
 */
async function giveBackConsent() {
  await Promise.resolve(chrome.permissions?.remove?.(CONSENT)).catch(() => {});
}

/**
 * Gives the consent back when no sign-in is kept: one that ended in a player framed in a page,
 * which cannot give it back. For the settings page, as it opens: not the background, which Firefox
 * starts again at any time and could do it in the middle of a sign-in.
 */
export async function releaseUnusedConsent() {
  if ((await nothingKept()) && (await consentGranted()) === true) await giveBackConsent();
}

/**
 * In the background: forgets the account when the user withdraws the consent in about:addons,
 * and at start when it went while the background was not running. A framed player relies on it.
 */
export function watchConsent() {
  // readAccount forgets an account Firefox says the consent no longer covers.
  chrome.permissions?.onRemoved?.addListener((removed) => {
    if (/** @type {any} */ (removed)?.data_collection?.includes('authenticationInfo')) {
      readAccount().catch((e) => console.error('Forgetting the OpenSubtitles account failed', e));
    }
  });
  readAccount().catch((e) => console.error('Reading the OpenSubtitles consent failed', e));
}

/**
 * @return {Promise<{account: ?OpenSubtitlesAccount}|undefined>} The account kept, consent or not;
 *     undefined when the read failed or there is no extension storage.
 */
async function readStored() {
  if (!hasStorage()) return undefined;
  try {
    const result = await new Promise((resolve) => {
      chrome.storage.local.get(ACCOUNT_KEY, resolve);
    });
    // A failed read passes no result.
    if (!result || typeof result !== 'object') return undefined;
    const stored = /** @type {Record<string, unknown>} */ (result)[ACCOUNT_KEY];
    return {account: isAccount(stored) ? stored : null};
  } catch (e) {
    return undefined;
  }
}

/** @return {Promise<?OpenSubtitlesAccount>} The account kept, consent or not. */
async function storedAccount() {
  return (await readStored())?.account ?? null;
}

/**
 * @return {Promise<boolean>} Whether no account is kept, for certain: a failed read is not
 *     "nothing", or giving the consent back would end a sign-in that is kept.
 */
async function nothingKept() {
  const read = await readStored();
  return !!read && !read.account;
}

/**
 * @return {Promise<?OpenSubtitlesAccount>} The signed-in account, or null: none, the user
 *     withdrew their consent (then it is forgotten), or no extension storage.
 */
export async function readAccount() {
  const account = await storedAccount();
  if (!account) return null;
  const consent = await consentStands();
  if (consent === false) await chrome.storage.local.remove(ACCOUNT_KEY);
  return consent ? account : null;
}

/**
 * Signs in and keeps the token, and with keep the password too. Only with the user's consent.
 * @param {string} username
 * @param {string} password
 * @param {string} version
 * @param {boolean} [keep] - "Stay signed in".
 * @return {Promise<{account: OpenSubtitlesAccount}|{error: SignInError, reason?: ?string}>} reason:
 *     OpenSubtitles' own words for a refusal (refusalReason).
 */
export async function signIn(username, password, version, keep = false) {
  if (!hasStorage()) return {error: 'down'};
  if (!canAskConsent() || (await consentGranted()) !== true) return {error: 'consent'};
  let kept = false;
  try {
    const answer = await login(username, password, version, keep);
    if (!('account' in answer)) return answer;
    // Withdrawn while OpenSubtitles answered: in about:addons, or by another settings page that
    // opened then and found no sign-in kept (releaseUnusedConsent). Kept, it would be forgotten
    // at the next read, after the page had said "signed in".
    if ((await consentGranted()) !== true) return {error: 'consent'};
    await chrome.storage.local.set({[ACCOUNT_KEY]: answer.account});
    kept = true;
    return answer;
  } finally {
    // Not signed in after all, also when the request or the write threw: the consent goes back,
    // as it was before the click. Not while another sign-in is kept.
    if (!kept && (await nothingKept())) await giveBackConsent();
  }
}

/** @type {?Promise<Renewal>} */
let renewing = null;

/**
 * For an account whose token ended: signs in again with the password kept ("Stay signed in"),
 * else forgets it. One at a time: OpenSubtitles takes one sign-in a second.
 * @param {OpenSubtitlesAccount} account
 * @param {string} version
 * @return {Promise<Renewal>} No account and not ended: OpenSubtitles could not be asked now; the
 *     account is kept, to try again next time.
 */
export function renewSignIn(account, version) {
  renewing ??= renew(account, version).finally(() => {
    renewing = null;
  });
  return renewing;
}

/**
 * @param {OpenSubtitlesAccount} account
 * @param {string} version
 * @return {Promise<Renewal>}
 */
async function renew(account, version) {
  if (!account.password || (await consentStands()) !== true) {
    await forgetExpired(account.token);
    return {account: null, ended: true};
  }
  const answer = await login(account.username, account.password, version, true);
  const now = await storedAccount();
  // Signed out, or signed in anew, meanwhile: that stands.
  if (now?.token !== account.token) return {account: now, ended: false};
  if ('account' in answer) {
    await chrome.storage.local.set({[ACCOUNT_KEY]: answer.account});
    return {account: answer.account, ended: false};
  }
  if (answer.error === 'busy' || answer.error === 'down') return {account: null, ended: false};
  // The password was changed on OpenSubtitles' site: it goes with the sign-in.
  await endSignIn();
  return {account: null, ended: true};
}

/**
 * POST /login. The password is only sent, and kept in the account only with keep.
 * @param {string} username
 * @param {string} password
 * @param {string} version
 * @param {boolean} keep
 * @return {Promise<{account: OpenSubtitlesAccount}|{error: SignInError, reason?: ?string}>}
 */
async function login(username, password, version, keep) {
  const result = await apiRequest('login', null, version, {method: 'POST', data: JSON.stringify({username, password})});
  const answer = result.response;
  if (result.status === 200 && typeof answer?.token === 'string' && answer.token) {
    /** @type {OpenSubtitlesAccount} */
    const account = {username, token: answer.token, host: assignedHost(answer.base_url)};
    if (keep) account.password = password;
    return {account};
  }
  /** @type {SignInError} */
  let error = 'down';
  if (result.status === 401 || result.status === 403) error = 'wrong';
  else if (result.status === 400) error = username.includes('@') ? 'email' : 'wrong';
  else if (result.status === 429) error = 'busy';
  return {error, reason: refusalReason(result)};
}

/**
 * Forgets the sign-in, ends it at OpenSubtitles (if that fails, the token stays valid there
 * until it expires, but is gone here), and gives the consent back.
 * @param {string} version
 */
export async function signOut(version) {
  if (!hasStorage()) return;
  const account = await storedAccount();
  await chrome.storage.local.remove(ACCOUNT_KEY);
  if (account && (await consentStands()) === true) {
    await apiRequest('logout', account, version, {method: 'DELETE'}).catch(() => {});
  }
  await giveBackConsent();
}

/**
 * Forgets a sign-in OpenSubtitles no longer takes, and gives the consent back. Only that one: one
 * made since is kept, with the consent.
 * @param {string} token - The token that was refused.
 */
async function forgetExpired(token) {
  const account = await storedAccount();
  if (account?.token !== token) return;
  await endSignIn();
}

/** Forgets the sign-in and gives the consent back: it stands only while signed in. */
async function endSignIn() {
  await chrome.storage.local.remove(ACCOUNT_KEY);
  await giveBackConsent();
}

/**
 * Sends a request on the account; when OpenSubtitles answers 401 (the token ended, 24 hours after
 * the sign-in), signs in again (renewSignIn) and sends it once more. The 401 decides, not the
 * token's own date: a computer's clock can be off.
 * @param {?OpenSubtitlesAccount} account - From readAccount (so with the user's consent).
 * @param {string} version
 * @param {(account: ?OpenSubtitlesAccount) => Promise<?import('./RequestUtils.mjs').RequestResult>} send
 * @return {Promise<{result: ?import('./RequestUtils.mjs').RequestResult, account: ?OpenSubtitlesAccount,
 *     ended: boolean}>} account: the one sent with last; ended: the sign-in is gone (renewSignIn).
 */
export async function sendSignedIn(account, version, send) {
  const result = await send(account);
  if (result?.status !== 401 || !account) return {result, account, ended: false};
  const renewal = await renewSignIn(account, version);
  return {result: await send(renewal.account), account: renewal.account, ended: renewal.ended};
}

/**
 * Keeps when OpenSubtitles gives the downloads back (a download's reset_time_utc). Its day is UTC's, not 24 hours
 * from a download: a user who saw the count still down the next morning took it for a bug (#900).
 * @param {unknown} resetTimeUtc
 * @return {Promise<void>}
 */
export async function noteDownloadsReset(resetTimeUtc) {
  const at = typeof resetTimeUtc === 'string' ? Date.parse(resetTimeUtc) : NaN;
  if (!hasStorage() || !Number.isFinite(at)) return;
  await chrome.storage.local.set({[RESET_KEY]: at});
}

/** @return {Promise<number|null>} When the downloads come back, if that is still ahead. */
async function downloadsResetAt() {
  if (!hasStorage()) return null;
  const result = await new Promise((resolve) => {
    chrome.storage.local.get(RESET_KEY, resolve);
  });
  const at = /** @type {Record<string, unknown>|undefined} */ (result)?.[RESET_KEY];
  return typeof at === 'number' && at > Date.now() ? at : null;
}

/**
 * The account's downloads today, or that its sign-in expired.
 * @param {OpenSubtitlesAccount} account - From readAccount (so with the user's consent).
 * @param {string} version
 * @return {Promise<{remaining: number, allowed: number, resetAt: number|null, account: OpenSubtitlesAccount}|
 *     {expired: true}|null>} account: the one asked for, or the one signed in again. resetAt: when some were used and
 *     the last download said when they come back. Null when it could not be read.
 */
export async function downloadsLeft(account, version) {
  const {result, account: asked, ended} = await sendSignedIn(account, version,
      (current) => current ? apiRequest('infos/user', current, version) : Promise.resolve(null));
  if (ended) return {expired: true};
  const data = result?.response?.data;
  const remaining = Number(data?.remaining_downloads);
  const allowed = Number(data?.allowed_downloads);
  if (!asked || result?.status !== 200 || !Number.isFinite(remaining) || !Number.isFinite(allowed)) return null;
  const resetAt = remaining < allowed ? await downloadsResetAt().catch(() => null) : null;
  return {remaining, allowed, resetAt, account: asked};
}
