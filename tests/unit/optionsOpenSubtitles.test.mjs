import fs from 'node:fs';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {loadPage} from './helpers/fakeDom.mjs';

// The settings' OpenSubtitles account row (OpenSubtitlesSignIn.mjs) on the options page's own
// elements: the user's consent is asked in the click itself; the password leaves the field when
// it is sent and is stored only with "Stay signed in"; signed in, the row says who and the downloads left; a sign-in
// found expired, or ended, shows the form again.

vi.mock('../../chrome/player/utils/RequestUtils.mjs', () => ({RequestUtils: {request: vi.fn()}}));

const root = path.resolve(import.meta.dirname, '..', '..');
const english = JSON.parse(fs.readFileSync(path.join(root, 'chrome/_locales/en/messages.json'), 'utf8'));
const message = (key, subs = []) => english[key].message.replace(/\$(\d)/g, (m, n) => subs[n - 1]);

const {RequestUtils} = await import('../../chrome/player/utils/RequestUtils.mjs');
const {ACCOUNT_KEY, RESET_KEY} = await import('../../chrome/player/utils/OpenSubtitlesAccount.mjs');
const {OpenSubtitlesSignIn} = await import('../../chrome/player/options/OpenSubtitlesSignIn.mjs');

const PASSWORD = 'correct horse battery staple';
const account = {username: 'someone', token: 'jwt.token', host: 'api.opensubtitles.com'};

const settle = async () => {
  for (let round = 0; round < 8; round++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * The row on a fresh options page, in a stand-in extension.
 * @param {?Object} stored - The account kept, or none.
 * @param {{framed?: boolean, consentOn?: boolean}} [setup] - consentOn: the consent stands (with an account, by default).
 */
async function openRow(stored = null, {framed = false, consentOn = !!stored} = {}) {
  const data = stored ? {[ACCOUNT_KEY]: structuredClone(stored)} : {};
  const failSet = {refuse: false};
  const consent = {granted: consentOn, answer: true};
  const permissions = {
    request: vi.fn(async () => {
      if (consent.answer) consent.granted = true;
      return consent.answer;
    }),
    contains: vi.fn(async () => consent.granted),
    remove: vi.fn(async () => {
      consent.granted = false;
      return true;
    }),
  };
  const listeners = [];
  const changed = (oldValue, newValue) => {
    for (const fn of listeners) fn({[ACCOUNT_KEY]: {oldValue, newValue}}, 'local');
  };
  vi.stubGlobal('chrome', {
    extension: {},
    ...(framed ? {} : {permissions}),
    i18n: {getMessage: (key, subs) => message(key, subs), getUILanguage: () => 'en'},
    storage: {local: {
      get: (key, callback) => setTimeout(() => callback(Object.hasOwn(data, key) ? {[key]: structuredClone(data[key])} : {}), 0),
      set: async (items) => {
        if (failSet.refuse) throw new Error('QuotaExceededError');
        const before = data[ACCOUNT_KEY];
        Object.assign(data, structuredClone(items));
        changed(before, data[ACCOUNT_KEY]);
      },
      remove: async (key) => {
        const before = data[key];
        delete data[key];
        changed(before, undefined);
      },
    }},
  });
  const doc = loadPage('chrome/player/options/index.html');
  const openSettings = vi.fn();
  const byId = (id) => doc.getElementById(id);
  const row = new OpenSubtitlesSignIn({
    box: byId('osaccount'),
    form: byId('ossignin'),
    username: byId('osusername'),
    password: byId('ospassword'),
    remember: byId('osremember'),
    signInButton: byId('ossigninbutton'),
    signedIn: byId('ossignedin'),
    status: byId('osstatus'),
    signOutButton: byId('ossignout'),
    result: byId('osresult'),
    elsewhere: byId('oselsewhere'),
    openPageButton: byId('osopenpage'),
  }, {available: true, canAsk: !framed, openSettings, version: '1.3.82.0', onChanged: {addListener: (fn) => listeners.push(fn)}});
  await settle();
  return {
    data,
    row,
    byId,
    changed,
    consent,
    permissions,
    openSettings,
    failSet,
    signedIn: () => !byId('ossignedin').hidden && byId('ossignin').hidden,
    signedOut: () => byId('ossignedin').hidden && !byId('ossignin').hidden,
    status: () => byId('osstatus').textContent,
    result: () => byId('osresult').textContent,
    signIn: async (username, password, keep = false) => {
      byId('osusername').value = username;
      byId('ospassword').value = password;
      byId('osremember').checked = keep;
      const event = byId('ossignin').fire('submit');
      // The consent is asked in the user's action, before anything is awaited.
      event.askedAtOnce = permissions.request.mock.calls.length > 0;
      await settle();
      return event;
    },
  };
}

const sentTo = (n) => RequestUtils.request.mock.calls[n]?.[0];

beforeEach(() => {
  RequestUtils.request.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the OpenSubtitles account row', () => {
  it('signs in, empties the password field and keeps no password', async () => {
    const page = await openRow();
    expect(page.signedOut()).toBe(true);
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {token: 'jwt.token', base_url: 'api.opensubtitles.com', user: {allowed_downloads: 20, vip: false}}});
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 17}}});

    const event = await page.signIn(' someone ', PASSWORD);

    // Not a form post: the page stays.
    expect(event.defaultPrevented).toBe(true);
    expect(event.askedAtOnce).toBe(true);
    expect(JSON.parse(sentTo(0).data)).toEqual({username: 'someone', password: PASSWORD});
    expect(sentTo(1).url).toBe('https://api.opensubtitles.com/api/v1/infos/user');
    expect(page.byId('ospassword').value).toBe('');
    expect(JSON.stringify(page.data)).not.toContain(PASSWORD);
    expect(page.data[ACCOUNT_KEY]).toEqual(account);
    expect(page.signedIn()).toBe(true);
    expect(page.status()).toBe(message('options_opensubtitles_signedin', ['someone']) + ' ' + message('options_opensubtitles_left', ['17', '20']));
    expect(page.result()).toBe('');
  });

  it('says why a sign-in failed, and keeps the form', async () => {
    // With OpenSubtitles' own words, when it answered: a refusal of a right password says why.
    const cases = [
      [
        {status: 401, response: {message: 'Error, invalid username/password', status: 401}},
        'options_opensubtitles_wrong',
        ' (OpenSubtitles: Error, invalid username/password; HTTP 401)',
      ],
      [{status: 400, response: {}}, 'options_opensubtitles_email', ' (HTTP 400)', 'me@example.com'],
      [{status: 429, response: {}}, 'options_opensubtitles_busy', ' (HTTP 429)'],
      [{status: 0, response: null}, 'player_opensubtitles_error_down', ''],
    ];
    for (const [answer, key, why, username = 'someone'] of cases) {
      const page = await openRow();
      RequestUtils.request.mockResolvedValueOnce(answer);
      await page.signIn(username, PASSWORD);
      expect(page.result(), key).toBe(message(key) + why);
      expect(page.signedOut()).toBe(true);
      expect(page.byId('ospassword').value).toBe('');
      expect(page.byId('ossigninbutton').disabled).toBe(false);
      expect(page.data).toEqual({});
    }
  });

  it('sends nothing when the user does not consent', async () => {
    const page = await openRow();
    page.consent.answer = false;
    await page.signIn('someone', PASSWORD);
    expect(RequestUtils.request).not.toHaveBeenCalled();
    expect(page.result()).toBe(message('options_opensubtitles_consent'));
    expect(page.byId('ospassword').value).toBe('');
    expect(page.signedOut()).toBe(true);
    expect(page.data).toEqual({});
  });

  it('sends nothing without a username and a password', async () => {
    const page = await openRow();
    await page.signIn('', PASSWORD);
    await page.signIn('   ', PASSWORD);
    await page.signIn('someone', '');
    expect(RequestUtils.request).not.toHaveBeenCalled();
    expect(page.permissions.request).not.toHaveBeenCalled();
  });

  it('keeps the password only with "Stay signed in", off by default, and says so', async () => {
    const page = await openRow();
    expect(page.byId('osremember').checked).toBe(false);
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {token: 'jwt.token', base_url: 'api.opensubtitles.com', user: {allowed_downloads: 20, vip: false}}});
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 17}}});

    await page.signIn('someone', PASSWORD, true);

    expect(page.data[ACCOUNT_KEY]).toEqual({...account, password: PASSWORD});
    expect(page.byId('ospassword').value).toBe('');
    expect(page.byId('osremember').checked).toBe(false);
    expect(page.status()).toBe([
      message('options_opensubtitles_signedin', ['someone']),
      message('options_opensubtitles_staying'),
      message('options_opensubtitles_left', ['17', '20']),
    ].join(' '));
  });

  it('signs in again when the page finds the sign-in ended, with the password kept', async () => {
    const page = await openRow({...account, password: PASSWORD});
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {errors: ['Invalid token'], status: 401}});
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {token: 'fresh.token', base_url: 'api.opensubtitles.com', user: {allowed_downloads: 20, vip: false}}});
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 20}}});

    await page.row.pageSeen();
    await settle();

    expect(sentTo(1).url).toBe('https://api.opensubtitles.com/api/v1/login');
    expect(sentTo(2).headers.Authorization).toBe('Bearer fresh.token');
    expect(page.data[ACCOUNT_KEY].token).toBe('fresh.token');
    expect(page.signedIn()).toBe(true);
    expect(page.status()).toBe([
      message('options_opensubtitles_signedin', ['someone']),
      message('options_opensubtitles_staying'),
      message('options_opensubtitles_left', ['20', '20']),
    ].join(' '));
    expect(page.result()).toBe('');
  });

  it('says when the downloads come back, in local time, from the last download answer', async () => {
    const at = Date.now() + 3 * 3600e3;
    const time = new Date(Math.ceil(at / 60000) * 60000).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
    const page = await openRow(account);
    page.data[RESET_KEY] = at;
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 18}}});
    await page.row.pageSeen();
    expect(page.status()).toBe([
      message('options_opensubtitles_signedin', ['someone']),
      message('options_opensubtitles_left', ['18', '20']),
      message('options_opensubtitles_newat', [time]),
    ].join(' '));
  });

  it('shows the account kept, and its downloads left once the page is seen', async () => {
    const page = await openRow(account);
    expect(page.signedIn()).toBe(true);
    expect(page.status()).toBe(message('options_opensubtitles_signedin', ['someone']));
    expect(RequestUtils.request).not.toHaveBeenCalled();

    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 3}}});
    await page.row.pageSeen();
    expect(page.status()).toContain(message('options_opensubtitles_left', ['3', '20']));
    // Seen again at once: not asked again.
    await page.row.pageSeen();
    expect(RequestUtils.request).toHaveBeenCalledTimes(1);
  });

  it('shows the form again for a sign-in found expired', async () => {
    const page = await openRow(account);
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {errors: ['Invalid token'], status: 401}});
    await page.row.pageSeen();
    await settle();
    expect(page.signedOut()).toBe(true);
    expect(page.result()).toBe(message('options_opensubtitles_expired'));
    expect(page.data).toEqual({});
  });

  it('follows a sign-in the player forgot', async () => {
    const page = await openRow(account);
    delete page.data[ACCOUNT_KEY];
    page.changed(account, undefined);
    await settle();
    expect(page.signedOut()).toBe(true);
  });

  it('framed in a player, shows the account and sends to the settings page to sign in or out', async () => {
    const out = await openRow(null, {framed: true});
    expect(out.byId('ossignin').hidden).toBe(true);
    expect(out.byId('oselsewhere').hidden).toBe(false);
    out.byId('osopenpage').fire('click');
    expect(out.openSettings).toHaveBeenCalledTimes(1);

    const signed = await openRow(account, {framed: true});
    expect(signed.byId('ossignin').hidden).toBe(true);
    expect(signed.byId('ossignedin').hidden).toBe(false);
    expect(signed.byId('ossignout').hidden).toBe(true);
    expect(signed.byId('oselsewhere').hidden).toBe(false);
    expect(signed.status()).toBe(message('options_opensubtitles_signedin', ['someone']));
  });

  it('in the settings page, has no detour', async () => {
    const page = await openRow();
    expect(page.byId('oselsewhere').hidden).toBe(true);
    expect(page.byId('ossignout').hidden).toBe(false);
  });

  it('says why when keeping the sign-in failed, not "Signing in..."', async () => {
    const page = await openRow();
    page.failSet.refuse = true;
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {token: 'jwt.token', base_url: 'api.opensubtitles.com', user: {}}});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await page.signIn('someone', PASSWORD);
    expect(page.result()).toBe(message('player_opensubtitles_error_down'));
    expect(page.byId('ossigninbutton').disabled).toBe(false);
  });

  it('drops a password typed here when another page signs in', async () => {
    const page = await openRow();
    page.byId('ospassword').value = PASSWORD;
    page.data[ACCOUNT_KEY] = structuredClone(account);
    page.consent.granted = true;
    page.changed(undefined, account);
    await settle();
    expect(page.signedIn()).toBe(true);
    expect(page.byId('ospassword').value).toBe('');
  });

  it('stays signed out when the downloads left come after a sign-out', async () => {
    const page = await openRow(account);
    let answerInfo;
    RequestUtils.request.mockImplementationOnce(() => new Promise((resolve) => {
      answerInfo = resolve;
    }));
    const seen = page.row.pageSeen();
    await settle();
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: null});
    page.byId('ossignout').fire('click');
    await settle();
    expect(page.signedOut()).toBe(true);
    answerInfo({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 3}}});
    await seen;
    await settle();
    expect(page.signedOut()).toBe(true);
    expect(page.status()).toBe('');
  });

  it('signs out', async () => {
    const page = await openRow(account);
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: null});
    page.byId('ossignout').fire('click');
    await settle();
    expect(page.data).toEqual({});
    expect(sentTo(0)).toMatchObject({method: 'DELETE', url: 'https://api.opensubtitles.com/api/v1/logout'});
    expect(page.signedOut()).toBe(true);
    expect(page.consent.granted).toBe(false);
  });

  it('switches the consent off as it opens with nobody signed in', async () => {
    // A sign-in that ended in a player framed in a page left it on in about:addons.
    const page = await openRow(null, {consentOn: true});
    expect(page.consent.granted).toBe(false);
    expect(page.signedOut()).toBe(true);
    const kept = await openRow(account);
    expect(kept.consent.granted).toBe(true);
    expect(kept.permissions.remove).not.toHaveBeenCalled();
  });

  it('a failed sign-in switches the consent off again', async () => {
    const page = await openRow();
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {message: 'Error, invalid username/password'}});
    await page.signIn('someone', PASSWORD);
    expect(page.permissions.request).toHaveBeenCalledTimes(1);
    expect(page.consent.granted).toBe(false);
    expect(page.signedOut()).toBe(true);
  });
});
