// The settings' OpenSubtitles sign-in (OpenSubtitlesSignIn.mjs) in a real Firefox, with the
// manifest's optional authenticationInfo data permission: a click on "Sign in" asks for it in the
// user's action (Firefox refuses a request outside one; its prompt is off in this profile, so the
// request grants it), the password is sent and not kept, and "Sign out" gives the permission
// back. OpenSubtitles' API is stubbed in the page (window.fetch): nothing leaves the machine.
// The settings of a player framed in a web page have no permissions API: there the row sends
// the user to the settings page, and a withdrawn consent makes the background forget the account.

import http from 'node:http';

import {browser, expect} from '@wdio/globals';

import {openExtensionPage} from '../extension-page.mjs';
import {EXTENSION_UUID} from '../wdio.extension.conf.mjs';

const PLAYER = `moz-extension://${EXTENSION_UUID}/player/index.html`;
const SITE_PORT = 41943;
const SITE = `http://127.0.0.1:${SITE_PORT}`;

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
      url: address,
      method: init.method || 'GET',
      body: typeof init.body === 'string' ? init.body : null,
      auth: init.headers instanceof Headers ? init.headers.get('Authorization') : null,
    });
    const json = (body) => new Response(JSON.stringify(body), {status: 200, headers: {'Content-Type': 'application/json'}});
    if (address.endsWith('/login')) {
      if (JSON.parse(String(init.body)).username === 'e2e-refused') {
        return new Response(JSON.stringify({message: 'Error, invalid username/password', status: 401}),
            {status: 401, headers: {'Content-Type': 'application/json'}});
      }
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

/** @param {string[]} selectors - The frames to go into, outermost first. */
async function intoFrames(selectors) {
  await browser.switchFrame(null);
  for (const selector of selectors) {
    const frame = await browser.$(selector);
    await frame.waitForExist({timeout: 15000});
    await browser.switchFrame(frame);
  }
}

describe('the OpenSubtitles sign-in in the settings', () => {
  let siteServer;

  after(async () => {
    await browser.switchFrame(null);
    await new Promise((resolve) => siteServer ? siteServer.close(resolve) : resolve());
  });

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
    expect(kept[ACCOUNT_KEY]).toEqual({username: 'e2e-user', token: 'e2e.token', host: 'api.opensubtitles.com'});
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

  it('gives the permission back when OpenSubtitles refuses the sign-in', async () => {
    expect(await consented()).toBe(false);
    await (await browser.$('#osusername')).setValue('e2e-refused');
    await (await browser.$('#ospassword')).setValue(PASSWORD);
    await (await browser.$('#ossigninbutton')).click();
    const refused = await message('options_opensubtitles_wrong');
    await browser.waitUntil(async () => (await browser.execute(() => document.getElementById('osresult').textContent)).startsWith(refused),
        {timeout: 10000, timeoutMsg: 'the refusal was not shown'});
    expect(await consented()).toBe(false);
    expect(await stored()).toEqual({});
    expect(await shown('ossignin')).toBe(true);
  });

  it('keeps the password with "Stay signed in", ticked from its text, until sign-out', async () => {
    await (await browser.$('#osusername')).setValue('e2e-user');
    await (await browser.$('#ospassword')).setValue(PASSWORD);
    await (await browser.$('#osrememberbox span')).click();
    expect(await browser.execute(() => document.getElementById('osremember').checked)).toBe(true);
    await (await browser.$('#ossigninbutton')).click();

    const expected = [
      await message('options_opensubtitles_signedin', ['e2e-user']),
      await message('options_opensubtitles_staying'),
      await message('options_opensubtitles_left', ['19', '20']),
    ].join(' ');
    await browser.waitUntil(async () => (await browser.execute(() => document.getElementById('osstatus').textContent)) === expected,
        {timeout: 10000, timeoutMsg: 'not signed in, or "Stays signed in" not shown'});
    expect((await stored())[ACCOUNT_KEY]).toEqual({username: 'e2e-user', token: 'e2e.token', host: 'api.opensubtitles.com', password: PASSWORD});
    expect(await browser.execute(() => document.getElementById('osremember').checked)).toBe(false);

    await (await browser.$('#ossignout')).click();
    await browser.waitUntil(() => shown('ossignin'), {timeout: 10000, timeoutMsg: 'the form did not come back'});
    expect(await stored()).toEqual({});
  });

  it('forgets the account in the background when the consent is withdrawn', async () => {
    await (await browser.$('#osusername')).setValue('e2e-user');
    await (await browser.$('#ospassword')).setValue(PASSWORD);
    await (await browser.$('#ossigninbutton')).click();
    await browser.waitUntil(async () => !!(await stored())[ACCOUNT_KEY], {timeout: 10000, timeoutMsg: 'not signed in again'});
    // As about:addons' "Permissions and data" does it.
    await browser.execute(() => chrome.permissions.remove({data_collection: ['authenticationInfo']}));
    await browser.waitUntil(async () => !(await stored())[ACCOUNT_KEY],
        {timeout: 10000, timeoutMsg: 'the background kept the account without the consent'});
    await browser.waitUntil(() => shown('ossignin'), {timeout: 10000, timeoutMsg: 'the form did not come back'});
  });

  it('framed in a player in a page, has no permissions API and opens the settings page', async () => {
    siteServer = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(`<!doctype html><title>frames the player</title>
        <iframe id="player" src="${PLAYER}" style="width: 900px; height: 600px"></iframe>`);
    });
    await new Promise((resolve, reject) => {
      siteServer.on('error', reject);
      siteServer.listen(SITE_PORT, '127.0.0.1', resolve);
    });
    await browser.switchFrame(null);
    await browser.url(`${SITE}/frames-player`);
    await intoFrames(['#player']);
    await browser.waitUntil(() => browser.execute(() => !!window.fastStream?.interfaceController),
        {timeout: 30000, timeoutMsg: 'the framed player never started'});
    await browser.execute(() => window.fastStream.interfaceController.optionsWindow.openUI());
    await intoFrames(['#player', '.options_frame']);
    await browser.waitUntil(() => browser.execute(() => document.documentElement.dataset.optionsLoaded === 'true'),
        {timeout: 20000, timeoutMsg: 'the settings never loaded'});
    expect(await browser.execute(() => typeof chrome.permissions)).toBe('undefined');
    expect(await shown('ossignin')).toBe(false);
    expect(await shown('oselsewhere')).toBe(true);

    const before = await browser.getWindowHandles();
    await (await browser.$('#osopenpage')).click();
    let opened;
    await browser.waitUntil(async () => {
      opened = (await browser.getWindowHandles()).find((handle) => !before.includes(handle));
      return !!opened;
    }, {timeout: 10000, timeoutMsg: 'the settings page did not open'});
    await browser.switchToWindow(opened);
    expect(await browser.getUrl()).toBe('about:addons');
    await browser.closeWindow();
    await browser.switchToWindow(before[0]);
  });
});
