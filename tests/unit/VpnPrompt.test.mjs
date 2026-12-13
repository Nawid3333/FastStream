import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Localize} from '../../chrome/player/modules/Localize.mjs';
import {PageFetch} from '../../chrome/player/network/PageFetch.mjs';
import {EnvUtils} from '../../chrome/player/utils/EnvUtils.mjs';
import {WebUtils} from '../../chrome/player/utils/WebUtils.mjs';

// The player's "Play through Firefox VPN" button: offered only when a video fails, its source having come
// through the VPN (docs/notes/player.md, "Firefox VPN").
const button = {style: {display: 'none'}, textContent: '', title: '', ariaLabel: '', addEventListener: () => {}};
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {vpnButton: button}}));
const {VpnPrompt} = await import('../../chrome/player/ui/VpnPrompt.mjs');

const THROUGH_VPN = {proxied: true, copyable: true, permitted: false, moved: false};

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

/** The player, its video playing. */
const playing = () => ({
  source: {url: 'https://cdn.example/v.m3u8', identifier: 'video'},
  paused: false,
  state: {playing: true},
  downloadManager: {runningCount: vi.fn(() => 0), failingHostWorkedSince: () => false, cameSince: () => false},
  interfaceController: {failed: false, setStatusMessage: vi.fn()},
});

const shown = () => button.style.display !== 'none';
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('VpnPrompt', () => {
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

  describe('the load error\'s text', () => {
    const failing = () => {
      const setStatusMessage = vi.fn();
      const prompt = new VpnPrompt(/** @type {*} */ ({interfaceController: {setStatusMessage}}));
      prompt.setSource({url: 'https://cdn.example/v.m3u8'});
      return {prompt, setStatusMessage};
    };

    it('names the missing permission for a failed request, and a click on it opens the permission', async () => {
      const {prompt, setStatusMessage} = failing();
      const check = prompt.checkFailure();
      prompt.explainFailure();
      expect(setStatusMessage).not.toHaveBeenCalled();
      answers[1]({...THROUGH_VPN, vpn: true});
      await check;
      expect(setStatusMessage).toHaveBeenCalledTimes(1);
      const [level, text, type, expiry, onClick] = setStatusMessage.mock.calls[0];
      expect([level, text, type, expiry]).toEqual(['error', 'player_error_vpn', 'error', 0]);
      onClick();
      expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({type: 'VPN_OPEN_PERMISSION'});
    });

    it('is explained at once when failed fragments showed the button before', async () => {
      const {prompt, setStatusMessage} = failing();
      const check = prompt.checkFailure();
      answers[1]({...THROUGH_VPN, vpn: true});
      await check;
      expect(shown()).toBe(true);
      expect(setStatusMessage).not.toHaveBeenCalled();
      prompt.explainFailure();
      expect(setStatusMessage).toHaveBeenCalledTimes(1);
    });

    it('stays as it is where the permission changes nothing', async () => {
      for (const status of [{...THROUGH_VPN, vpn: true, permitted: true}, {...THROUGH_VPN, proxied: false}, null]) {
        answers = [];
        const {prompt, setStatusMessage} = failing();
        const check = prompt.checkFailure();
        prompt.explainFailure();
        answers[1](status);
        await check;
        expect(setStatusMessage).not.toHaveBeenCalled();
      }
    });

    it('gives way to a later failure of another kind, such as DRM', async () => {
      const {prompt, setStatusMessage} = failing();
      prompt.loadFailed();
      prompt.explainFailure();
      prompt.loadFailed();
      answers[1]({...THROUGH_VPN, vpn: true});
      await settle();
      expect(shown()).toBe(true);
      expect(setStatusMessage).not.toHaveBeenCalled();
    });

    it('is the next source\'s own', async () => {
      const {prompt, setStatusMessage} = failing();
      prompt.explainFailure();
      prompt.setSource({url: 'https://cdn.example/next.m3u8'});
      const check = prompt.checkFailure();
      answers[2]({...THROUGH_VPN, vpn: true});
      await check;
      expect(shown()).toBe(true);
      expect(setStatusMessage).not.toHaveBeenCalled();
    });
  });

  describe('whether the downloads go through Firefox VPN', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('is true only with the permission, through Firefox VPN\'s proxy', async () => {
      const through = {...THROUGH_VPN, vpn: true, permitted: true};
      for (const [status, expected] of [
        [through, true],
        [{...through, permitted: false}, false],
        // A proxy of the network settings, and one FastStream cannot copy.
        [{...through, vpn: false}, false],
        [{...through, copyable: false}, false],
        [null, false],
      ]) {
        answers = [];
        const prompt = new VpnPrompt(/** @type {*} */ ({}));
        prompt.setSource({url: 'https://cdn.example/v.m3u8'});
        expect(prompt.downloadsThroughVpn()).toBe(false);
        answers[0](status);
        await settle();
        expect(prompt.downloadsThroughVpn()).toBe(expected);
      }
    });

    it('is true for a proxy FastStream cannot copy once the downloads go through the page', async () => {
      for (const routed of [true, false]) {
        answers = [];
        vi.spyOn(PageFetch, 'routes').mockReturnValue(routed);
        const prompt = new VpnPrompt(/** @type {*} */ ({}));
        prompt.setSource({url: 'https://cdn.example/v.m3u8'});
        answers[0]({...THROUGH_VPN, vpn: true, copyable: false, permitted: true});
        await settle();
        expect(prompt.downloadsThroughVpn()).toBe(routed);
      }
    });

    it('is asked again every few seconds of a video that plays or loads: the VPN may go, or the permission', async () => {
      const client = playing();
      const prompt = new VpnPrompt(/** @type {*} */ (client));
      prompt.setSource(client.source);
      answers[0]({...THROUGH_VPN, vpn: true, permitted: true});
      await settle();
      for (let i = 0; i < 4; i++) {
        vi.advanceTimersByTime(1000);
        prompt.tick();
      }
      expect(answers).toHaveLength(1);
      vi.advanceTimersByTime(1000);
      prompt.tick();
      expect(answers).toHaveLength(2);
      expect(prompt.downloadsThroughVpn()).toBe(true);
      answers[1]({...THROUGH_VPN, vpn: true});
      await settle();
      expect(prompt.downloadsThroughVpn()).toBe(false);

      // Paused and loaded: nothing of it goes any way, and the background may rest.
      client.paused = true;
      client.state.playing = false;
      vi.advanceTimersByTime(60000);
      prompt.tick();
      expect(answers).toHaveLength(2);
      client.downloadManager.runningCount.mockReturnValue(1);
      prompt.tick();
      expect(answers).toHaveLength(3);
    });
  });

  describe('a video Firefox VPN was switched under', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const SWITCHED = {...THROUGH_VPN, permitted: true, moved: true, sure: true};
    /** A player whose page went to the VPN, its parts failing. */
    function switched() {
      // performance.now() of a page is never 0.
      vi.advanceTimersByTime(1000);
      const client = playing();
      const prompt = new VpnPrompt(/** @type {*} */ (client));
      prompt.setSource(client.source);
      vi.spyOn(prompt.recovery, 'afterSwitch').mockResolvedValue(false);
      return {client, prompt, afterSwitch: prompt.recovery.afterSwitch};
    }

    it('gets a new link, not the permission\'s button, once parts of it fail', async () => {
      const {prompt, afterSwitch} = switched();
      const check = prompt.checkFailure();
      answers[1]({...SWITCHED, permitted: false});
      await check;
      expect(afterSwitch).toHaveBeenCalledExactlyOnceWith(true);
      expect(shown()).toBe(false);
    });

    it('is left alone while nothing of it fails', async () => {
      const {afterSwitch} = switched();
      answers[0](SWITCHED);
      await settle();
      expect(afterSwitch).not.toHaveBeenCalled();
    });

    it('is seen to when it had failed before the switch', async () => {
      const {client, afterSwitch} = switched();
      client.interfaceController.failed = true;
      answers[0](SWITCHED);
      await settle();
      answers[1](SWITCHED);
      await settle();
      expect(afterSwitch).toHaveBeenCalledTimes(1);
    });

    it('is looked at again later where that is asked for', async () => {
      const {prompt, afterSwitch} = switched();
      afterSwitch.mockResolvedValueOnce(true);
      prompt.checkFailure();
      answers[1]({...SWITCHED, sure: false});
      await settle();
      expect(afterSwitch).toHaveBeenLastCalledWith(false);
      vi.advanceTimersByTime(5000);
      answers[2](SWITCHED);
      await settle();
      expect(afterSwitch).toHaveBeenCalledTimes(2);
    });

    it('waits no more once the page had no new link', async () => {
      const {prompt, afterSwitch} = switched();
      prompt.checkFailure();
      answers[1]({...THROUGH_VPN, permitted: true});
      await settle();
      prompt.checkFailure();
      prompt.linkLost();
      expect(answers).toHaveLength(3);
      answers[2](SWITCHED);
      await settle();
      expect(afterSwitch).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(5000);
      expect(answers).toHaveLength(3);
    });
  });
});
