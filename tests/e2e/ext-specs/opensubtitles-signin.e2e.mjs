// The settings' OpenSubtitles sign-in (OpenSubtitlesSignIn.mjs) in a real Firefox, with the
// manifest's optional authenticationInfo data permission: a click on "Sign in" asks for it in the
// user's action (Firefox refuses a request outside one; its prompt is off in this profile, so the
// request grants it), the password is sent and not kept, and "Sign out" gives the permission
// back. OpenSubtitles' API is stubbed in the page (window.fetch): nothing leaves the machine.

import {browser, expect} from '@wdio/globals';

import {openExtensionPage} from '../extension-page.mjs';

const PASSWORD = 'e2e-not-a-real-password';
const ACCOUNT_KEY = 'openSubtitlesAccount';

async function openOptionsPage() {
  await openExtensionPage('/player/options/index.html');
  await browser.waitUntil(
      async () => browser.execute(() => document.documentElement.dataset.optionsLoaded === 'true'),
      {timeout: 15000, timeoutMsg: 'the options page never loaded its options'});
}

/** Answers the API's sign-in, user info and sign-out, and records what was asked. */
const stubApi = () => browser.execute(() => {
  window.__osRequests = [];
  const realFetch = window.fetch;
  window.fetch = async (url, init = {}) => {
    const address = String(url);
    if (!address.startsWith('https://api.opensubtitles.com/')) return realFetch(url, init);
    window.__osRequests.push({
      url: address, method: init.method || 'GET', body: typeof init.body === 'string' ? init.body : null,
      auth: init.headers instanceof Headers ? init.headers.get('Authorization') : null,
    });
    const json = (body) => new Response(JSON.stringify(body), {status: 200, headers: {'Content-Type': 'application/json'}});
    if (address.endsWith('/login')) {
      return json({token: 'e2e.token', base_url: 'api.opensubtitles.com', status: 200, user: {allowed_downloads: 20, vip: false}});
    }
    if (address.endsWith('/infos/user')) return json({data: {allowed_downloads: 20, remaining_downloads: 19}});
    if (address.endsWith('/logout')) return json({message: 'token successfully destroyed', status: 200});
    return new Response('', {status: 404});
  };
});

const requests = () => browser.execute(() => window.__osRequests);
const consented = () => browser.execute(() => chrome.permissions.contains({data_collection: ['authenticationInfo']}));
const stored = () => browser.execute((key) => chrome.storage.local.get(key), ACCOUNT_KEY);
const shown = (id) => browser.execute((id) => !document.getElementById(id).hidden, id);
const message = (key, subs) => browser.execute((key, subs) => chrome.i18n.getMessage(key, subs), key, subs);

describe('the OpenSubtitles sign-in in the settings', () => {
  before(async () => {
    await openOptionsPage();
    await browser.execute((key) => Promise.all([
      chrome.storage.local.remove(key),
      chrome.permissions.remove({data_collection: ['authenticationInfo']}),
    ]), ACCOUNT_KEY);
    await stubApi();
  });

  it('asks for the data permission in the click, sends the password once and keeps only the token', async () => {
    expect(await consented()).toBe(false);
    expect(await shown('ossignin')).toBe(true);
    await (await browser.$('#osusername')).setValue('e2e-user');
    await (await browser.$('#ospassword')).setValue(PASSWORD);
    await (await browser.$('#ossigninbutton')).click();

    const expected = `${await message('options_opensubtitles_signedin', ['e2e-user'])} ${await message('options_opensubtitles_left', ['19', '20'])}`;
    await browser.waitUntil(async () => (await browser.execute(() => document.getElementById('osstatus').textContent)) === expected,
        {timeout: 10000, timeoutMsg: 'not signed in, or no downloads left shown'});

    expect(await consented()).toBe(true);
    expect(await shown('ossignin')).toBe(false);
    expect(await browser.execute(() => document.getElementById('ospassword').value)).toBe('');
    const sent = await requests();
    expect(sent[0].url).toBe('https://api.opensubtitles.com/api/v1/login');
    expect(JSON.parse(sent[0].body)).toEqual({username: 'e2e-user', password: PASSWORD});
    expect(sent[1]).toMatchObject({url: 'https://api.opensubtitles.com/api/v1/infos/user', auth: 'Bearer e2e.token'});
    const kept = await stored();
    expect(kept[ACCOUNT_KEY]).toEqual({username: 'e2e-user', token: 'e2e.token', host: 'api.opensubtitles.com', allowedDownloads: 20, vip: false});
    expect(JSON.stringify(kept)).not.toContain(PASSWORD);
  });

  it('signs out, ends the sign-in and gives the permission back', async () => {
    await (await browser.$('#ossignout')).click();
    await browser.waitUntil(() => shown('ossignin'), {timeout: 10000, timeoutMsg: 'the form did not come back'});
    expect(await stored()).toEqual({});
    expect(await consented()).toBe(false);
    const sent = await requests();
    expect(sent.at(-1)).toMatchObject({url: 'https://api.opensubtitles.com/api/v1/logout', method: 'DELETE', auth: 'Bearer e2e.token'});
  });
});
