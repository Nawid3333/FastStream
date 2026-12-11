import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Localize} from '../../chrome/player/modules/Localize.mjs';
import {EnvUtils} from '../../chrome/player/utils/EnvUtils.mjs';
import {WebUtils} from '../../chrome/player/utils/WebUtils.mjs';

// The player's "Play through Firefox VPN" button: offered only when a video fails, its source having come
// through the VPN (docs/notes/player.md, "Firefox VPN").
const button = {style: {display: 'none'}, textContent: '', title: '', ariaLabel: '', addEventListener: () => {}};
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {vpnButton: button}}));
const {VpnPrompt} = await import('../../chrome/player/ui/VpnPrompt.mjs');

const THROUGH_VPN = {proxied: true, copyable: true, permitted: false, stopped: false};

/** The background's answers to VPN_STATUS, each settled by the test. */
let answers;

beforeEach(() => {
  button.style.display = 'none';
  answers = [];
  vi.spyOn(EnvUtils, 'isExtension').mockReturnValue(true);
  vi.spyOn(Localize, 'getMessage').mockImplementation((key) => key);
  vi.spyOn(WebUtils, 'setupTabIndex').mockImplementation(() => {});
  globalThis.chrome = {runtime: {sendMessage: vi.fn(() => new Promise((resolve) => answers.push(resolve)))}};
});

afterEach(() => {
  vi.restoreAllMocks();
  delete globalThis.chrome;
});

const shown = () => button.style.display !== 'none';
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('VpnPrompt', () => {
  it('allows page fallback only with permission or an observed non-VPN route for the relay frame', async () => {
    const {PageFetch} = await import('../../chrome/player/network/PageFetch.mjs');
    new VpnPrompt(/** @type {*} */ ({}));
    const url = 'https://cdn.example/seg-1.ts';
    try {
      for (const [status, open] of [
        [{...THROUGH_VPN, vpn: true, pageRoute: 'vpn'}, false],
        [{...THROUGH_VPN, vpn: true, pageRoute: 'vpn', permitted: true}, true],
        [{vpn: false, permitted: false, pageRoute: 'non-vpn'}, true],
        [{vpn: false, permitted: false, pageRoute: 'unknown'}, false],
        [{vpn: false, permitted: true, pageRoute: 'unknown'}, true],
        [null, false],
      ]) {
        PageFetch.configure({tabId: 1, frameId: 7});
        answers = [];
        const answer = PageFetch.allows(url);
        expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({type: 'VPN_STATUS', url, pageFrameId: 7});
        answers[0](status);
        expect(await answer).toBe(open);
      }
      PageFetch.configure({tabId: 1, frameId: 7});
      chrome.runtime.sendMessage.mockRejectedValueOnce(new Error('No background response'));
      expect(await PageFetch.allows(url)).toBe(false);
    } finally {
      PageFetch.configure(null);
      PageFetch.setGate(null);
    }
  });

  it('asks about a new source at once, which registers its host, and shows nothing for it', async () => {
    const prompt = new VpnPrompt(/** @type {*} */ ({}));
    prompt.setSource({url: 'https://cdn.example/v.m3u8'});
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({type: 'VPN_STATUS', url: 'https://cdn.example/v.m3u8'});
    answers[0](THROUGH_VPN);
    await settle();
    expect(shown()).toBe(false);
  });

  it('offers the permission when a source that came through the VPN fails', async () => {
    const prompt = new VpnPrompt(/** @type {*} */ ({}));
    prompt.setSource({url: 'https://cdn.example/v.m3u8'});
    answers[0](THROUGH_VPN);
    const check = prompt.checkFailure();
    answers[1](THROUGH_VPN);
    await check;
    expect(shown()).toBe(true);
    expect(button.textContent).toBe('player_vpn_allow');

    // Permitted, or a source the VPN did not carry: nothing to offer.
    for (const status of [{...THROUGH_VPN, permitted: true}, {...THROUGH_VPN, proxied: false}]) {
      const other = new VpnPrompt(/** @type {*} */ ({}));
      button.style.display = 'none';
      answers = [];
      other.setSource({url: 'https://cdn.example/w.m3u8'});
      const failed = other.checkFailure();
      answers[1](status);
      await failed;
      expect(shown()).toBe(false);
    }
  });

  it('offers the permission for a Firefox VPN proxy it cannot copy: the permission opens the page to it', async () => {
    for (const [status, offered] of [
      [{...THROUGH_VPN, vpn: true, copyable: false}, true],
      // A SOCKS proxy of a PAC file: the permission would change nothing.
      [{...THROUGH_VPN, vpn: false, copyable: false}, false],
    ]) {
      const prompt = new VpnPrompt(/** @type {*} */ ({}));
      button.style.display = 'none';
      answers = [];
      prompt.setSource({url: 'https://cdn.example/m.m3u8'});
      const failed = prompt.checkFailure();
      answers[1](status);
      await failed;
      expect(shown()).toBe(offered);
    }
  });

  it('drops a check still waiting when the same source is set again, as onAllowed does', async () => {
    const prompt = new VpnPrompt(/** @type {*} */ ({}));
    const source = {url: 'https://cdn.example/v.m3u8'};
    prompt.setSource(source);
    const check = prompt.checkFailure();
    // The permission given meanwhile: the player loads the same source again.
    prompt.setSource(source);
    answers[1](THROUGH_VPN);
    await check;
    expect(shown()).toBe(false);
  });
});
