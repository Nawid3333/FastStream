// Checks OpenSubtitles' REST API against the real service, through the extension's own
// apiRequest (docs/notes/workflows.md, "OpenSubtitles live check"): a search without an
// account; with the account in OPENSUBTITLES_USERNAME and OPENSUBTITLES_PASSWORD, a sign-in,
// the downloads left, a sign-out, and that the signed-out token is refused with 401. Downloads
// no subtitle, so it uses none of the account's downloads. Its output goes to a public Actions
// log: no username, password or token in it. In Node, apiRequest's User-Agent command is
// skipped (only the extension's background can set it).
//   node tools/opensubtitles-live-check.mjs
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

import {apiRequest, assignedHost, refusalReason} from '../chrome/player/utils/OpenSubtitlesAccount.mjs';

/**
 * @param {string} token
 * @return {string} How long the token lasts, from its JWT "exp" (24 hours, measured 2026-12-04).
 */
function lifetime(token) {
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).exp;
    return typeof exp === 'number' ? `${Math.round((exp * 1000 - Date.now()) / 3600000)} hours` : 'no "exp" in it';
  } catch (e) {
    return 'not a JWT';
  }
}

/**
 * @param {{username?: string, password?: string}} account - From the secrets; either may be missing.
 * @param {string} version - The extension's.
 * @return {Promise<{failed: boolean, lines: string[]}>} One line per check.
 */
export async function liveCheck({username, password}, version) {
  const name = username?.trim();
  const {failed, lines} = await check(name, password, version);
  // OpenSubtitles' own words in a refusal could quote the account back.
  const hide = (/** @type {string} */ line) => [name, password].reduce((text, secret) => secret ? text.split(secret).join('***') : text, line);
  return {failed, lines: lines.map(hide)};
}

/**
 * @param {string|undefined} name
 * @param {string|undefined} password
 * @param {string} version
 * @return {Promise<{failed: boolean, lines: string[]}>}
 */
async function check(name, password, version) {
  let failed = false;
  /** @type {string[]} */
  const lines = [];
  const report = (/** @type {boolean} */ ok, /** @type {string} */ check, /** @type {string} */ detail) => {
    if (!ok) failed = true;
    lines.push(`${ok ? 'ok' : 'FAILED'}: ${check} (${detail})`);
  };

  const search = await apiRequest('subtitles', null, version, {query: {languages: 'en', query: 'titanic'}, usePlusForSpaces: true});
  report(search.status === 200 && Array.isArray(search.response?.data) && search.response.data.length > 0,
      'search without an account', `HTTP ${search.status}`);

  if (!name || !password) {
    lines.push('not checked: the sign-in (no OPENSUBTITLES_USERNAME and OPENSUBTITLES_PASSWORD secrets)');
    return {failed, lines};
  }
  const login = await apiRequest('login', null, version, {method: 'POST', data: JSON.stringify({username: name, password})});
  const token = login.response?.token;
  const signedIn = login.status === 200 && typeof token === 'string' && token !== '';
  report(signedIn, 'sign-in', signedIn ? `the token lasts ${lifetime(token)}` : refusalReason(login) ?? 'no answer');
  if (!signedIn) return {failed, lines};

  const account = {username: name, token, host: assignedHost(login.response.base_url)};
  const left = await apiRequest('infos/user', account, version);
  const data = left.response?.data;
  report(left.status === 200 && Number.isFinite(Number(data?.remaining_downloads)) && Number.isFinite(Number(data?.allowed_downloads)),
      'downloads left', `HTTP ${left.status}`);
  const out = await apiRequest('logout', account, version, {method: 'DELETE'});
  report(out.status === 200, 'sign-out', `HTTP ${out.status}`);
  // A token OpenSubtitles no longer takes is answered 401: what "Stay signed in" waits for.
  const dead = await apiRequest('infos/user', account, version);
  report(dead.status === 401, 'the signed-out token is refused with 401', `HTTP ${dead.status}`);
  return {failed, lines};
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const {failed, lines} = await liveCheck(
      {username: process.env.OPENSUBTITLES_USERNAME, password: process.env.OPENSUBTITLES_PASSWORD}, version);
  for (const line of lines) console.log(line);
  if (lines.some((line) => line.startsWith('not checked'))) {
    console.log('::warning::No OpenSubtitles account in the secrets: the sign-in was not checked');
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## OpenSubtitles live check\n\n${lines.map((line) => `- ${line}`).join('\n')}\n`);
  }
  process.exitCode = failed ? 1 : 0;
}
