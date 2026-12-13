// Firefox VPN for real, signed in to the test account (wdio.vpn.conf.mjs): Mozilla's servers carry
// the page's requests, and with the "proxy" permission FastStream's own (VpnProxyMirror.mjs). The
// stand-in (ext-specs/firefox-vpn.e2e.mjs) covers FastStream's side; this one what only Mozilla's
// side shows, such as a proxy type FastStream cannot copy. No address is printed: a request went
// through the VPN when the echo service saw another address than this test's own (from Node, never
// through the VPN), and FastStream's requests for the video are read in Firefox with their proxy.
// The site is a public one: Firefox VPN leaves a page on a local address alone.

import {browser, expect} from '@wdio/globals';

import {inChrome} from '../classic-helpers.mjs';
import {inExtensionPage} from '../extension-page.mjs';
import {EXTENSION_ID} from '../wdio.extension.conf.mjs';

const SITE = 'https://example.com/';
// 1.1 MB, from Mozilla, with CORS and byte ranges: each run takes little of the account's data.
const VIDEO = 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4';
const ECHO = 'https://api.ipify.org/';


/**
 * Firefox VPN's state, enrolled first if the account has not been on this profile. Ends before
 * the script timeout (30 s), which would only say "timed out": the error names the step instead.
 * @return {Promise<{signedIn: string, service: string, proxy: string, error?: string}>}
 */
const vpn = (action) => inChrome((action, done) => {
  let step = 'asking Mozilla whether the sign-in still holds';
  const run = async () => {
    const {getFxAccountsSingleton} = ChromeUtils.importESModule('resource://gre/modules/FxAccounts.sys.mjs');
    const {UIState} = ChromeUtils.importESModule('resource://services-sync/UIState.sys.mjs');
    const {IPProtectionService} = ChromeUtils.importESModule(
        'moz-src:///toolkit/components/ipprotection/IPProtectionService.sys.mjs');
    const {IPPProxyManager} = ChromeUtils.importESModule(
        'moz-src:///toolkit/components/ipprotection/IPPProxyManager.sys.mjs');
    const {IPPFxaActivateAuthProvider: auth} = ChromeUtils.importESModule(
        'moz-src:///toolkit/components/ipprotection/fxa/IPPFxaActivateAuthProvider.sys.mjs');
    const until = async (check, ms) => {
      for (const end = Date.now() + ms; !check() && Date.now() < end;) await new Promise((r) => setTimeout(r, 250));
    };
    if (action === 'start') {
      if (!(await getFxAccountsSingleton().checkAccountStatus())) {
        return {error: 'the test account is signed out: docs/maintenance.md, "firefox-vpn", says how to renew it'};
      }
      step = 'waiting for Firefox to be signed in';
      await until(() => UIState.get().status === 'signed_in' && IPProtectionService.state !== 'uninitialized', 30000);
      step = 'enrolling the account in the VPN';
      if (!auth.isReady) await auth.enroll();
      await until(() => auth.isReady, 30000);
      step = 'starting the VPN';
      await IPPProxyManager.start(true);
      await until(() => IPPProxyManager.state === 'active', 30000);
    } else if (action === 'stop') {
      step = 'stopping the VPN';
      await IPPProxyManager.stop(true);
    }
    return {signedIn: UIState.get().status, service: IPProtectionService.state, proxy: IPPProxyManager.state};
  };
  setTimeout(() => done({error: `no end after 25 s: ${step}`}), 25000);
  run().then(done, (e) => done({error: `${step}: ${e.error?.message || e}`}));
}, action);

const grantProxy = () => inChrome((id, done) => {
  (async () => {
    const {ExtensionPermissions} = ChromeUtils.importESModule('resource://gre/modules/ExtensionPermissions.sys.mjs');
    await ExtensionPermissions.add(id, {permissions: ['proxy'], origins: []}, WebExtensionPolicy.getByID(id).extension);
  })().then(() => done(true), (e) => done(String(e)));
}, EXTENSION_ID);

/** @return {Promise<string>} The address the echo service sees without the VPN, now. */
const directAddress = async () => (await (await fetch(ECHO, {cache: 'no-store'})).text()).trim();

/**
 * Starts listing, in Firefox, the proxy of each of FastStream's own requests for the video: its
 * type, or 'direct'.
 */
const watchVideoRequests = () => inChrome((id, host, done) => {
  const win = Services.wm.getMostRecentWindow('navigator:browser');
  if (!win.fastStreamVideoRequests) {
    win.fastStreamVideoRequests = [];
    Services.obs.addObserver({
      observe(subject) {
        // instanceof casts an XPCOM object to the interface.
        if (!(subject instanceof Ci.nsIHttpChannel) || !(subject instanceof Ci.nsIProxiedChannel)) return;
        if (subject.URI.host !== host || subject.loadInfo.triggeringPrincipal.addonId !== id) return;
        win.fastStreamVideoRequests.push(subject.proxyInfo ? subject.proxyInfo.type : 'direct');
      },
    }, 'http-on-examine-response');
  }
  win.fastStreamVideoRequests.length = 0;
  done(true);
}, EXTENSION_ID, new URL(VIDEO).host);

const videoRequests = () => inChrome((done) =>
  done(Services.wm.getMostRecentWindow('navigator:browser').fastStreamVideoRequests.slice()));

async function enterPlayer() {
  await browser.switchFrame(null);
  const frame = await browser.$('iframe[src*="player/index.html"]');
  await frame.waitForExist({timeout: 30000, timeoutMsg: 'FastStream never opened its player'});
  await browser.switchFrame(frame);
  await browser.waitUntil(() => browser.execute(() => !!window.fastStream?.source),
      {timeout: 30000, timeoutMsg: 'the player never got its source'});
}

/**
 * In the player: what the background says of a URL, and the address the echo service sees for
 * the player's own request (its host first made one that follows the page, as a source's is).
 * @return {Promise<{echo: {proxied: boolean, copyable: boolean, permitted: boolean}, video: Object, address: string}>}
 */
const fromPlayer = (echo, video) => browser.execute(async (echo, video) => {
  const status = (url) => chrome.runtime.sendMessage({type: 'VPN_STATUS', url});
  const result = {echo: await status(echo), video: await status(video)};
  try {
    result.address = (await (await fetch(echo, {cache: 'no-store'})).text()).trim();
  } catch (e) {
    result.address = `failed: ${e}`;
  }
  return result;
}, echo, video);

const playerState = () => browser.execute(() => {
  const client = window.fastStream;
  const video = client?.player?.getVideo?.();
  return {
    failed: !!client?.interfaceController?.failed,
    readyState: video ? video.readyState : -1,
    width: video ? video.videoWidth : 0,
    time: client ? client.currentTime : 0,
  };
});

/**
 * The site's page rewritten to a video, its player's request for it (its first bytes only) and its
 * own request to the echo service: FastStream takes the source from that request, as on a site.
 * @param {number} visit - Makes each visit's URL its own.
 */
async function openSite(visit) {
  await browser.switchFrame(null);
  await browser.url(`${SITE}?visit=${visit}`);
  await browser.execute((video, echo) => {
    document.open();
    document.write(`<!doctype html><title>VPN site</title>
      <video muted style="width: 640px; height: 360px"></video>
      <script>
        fetch(${JSON.stringify(video)}, {headers: {Range: 'bytes=0-1023'}});
        fetch(${JSON.stringify(echo)}, {cache: 'no-store'}).then((r) => r.text())
            .then((address) => document.documentElement.dataset.address = address.trim());
      <\/script>`);
    document.close();
  }, VIDEO, ECHO);
}

const pageAddress = () => browser.waitUntil(
    () => browser.execute(() => document.documentElement.dataset.address || ''),
    {timeout: 30000, timeoutMsg: 'the page never heard back from the echo service'});

describe('Firefox VPN, live', function() {
  before(async function() {
    await inExtensionPage((site, done) => {
      chrome.storage.local.set({options: JSON.stringify({autoEnableURLs: [site]})}, () => {
        chrome.runtime.sendMessage({type: 'LOAD_OPTIONS'}, () => {
          void chrome.runtime.lastError;
          setTimeout(() => done(true), 500);
        });
      });
    }, SITE);

    expect(await directAddress()).toMatch(/\S/);
    const state = await vpn('start');
    expect(state).toEqual({signedIn: 'signed_in', service: 'ready', proxy: 'active'});
  });

  after(async function() {
    await browser.switchFrame(null);
    await vpn('stop');
  });

  it('carries the page through Mozilla\'s servers, on a proxy FastStream can follow', async function() {
    await watchVideoRequests();
    await openSite(1);
    expect((await pageAddress()) !== (await directAddress())).toBe(true);
    await enterPlayer();
    const seen = await fromPlayer(ECHO, VIDEO);
    expect(seen.video).toMatchObject({proxied: true, vpn: true, copyable: true, permitted: false});
    // Firefox never routes an extension's requests itself.
    expect(seen.address === (await directAddress())).toBe(true);
    await browser.waitUntil(async () => (await videoRequests()).length > 0,
        {timeout: 30000, timeoutMsg: 'FastStream never asked for the video'});
    expect(new Set(await videoRequests())).toEqual(new Set(['direct']));
  });

  it('sends FastStream\'s own requests through them once allowed, and plays', async function() {
    expect(await grantProxy()).toBe(true);
    await watchVideoRequests();
    await openSite(2);
    await pageAddress();
    await enterPlayer();
    await browser.waitUntil(async () => (await fromPlayer(ECHO, VIDEO)).video.permitted,
        {timeout: 10000, timeoutMsg: 'the background never saw the permission'});
    const seen = await fromPlayer(ECHO, VIDEO);
    expect(seen.echo).toMatchObject({proxied: true, copyable: true, permitted: true});
    expect(seen.address).not.toMatch(/^failed/);
    expect(seen.address === (await directAddress())).toBe(false);

    let state;
    await browser.waitUntil(async () => (state = await playerState()).readyState >= 3 && state.width > 0,
        {timeout: 30000, timeoutMsg: 'never became playable'}).catch(() => {
      throw new Error(`never became playable: ${JSON.stringify(state)}`);
    });
    expect(state.failed).toBe(false);
    await browser.execute(() => window.fastStream.play());
    await browser.waitUntil(async () => (await playerState()).time > 1,
        {timeout: 20000, timeoutMsg: 'playback did not advance'});
    const requests = await videoRequests();
    console.log(`      FastStream's requests for the video, by proxy: ${JSON.stringify(requests)}`);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests).not.toContain('direct');
  });
});
