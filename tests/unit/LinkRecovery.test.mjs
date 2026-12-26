import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {Localize} from '../../chrome/player/modules/Localize.mjs';
import {resumesIn} from '../../chrome/player/utils/ReloadedVideo.mjs';

// A playing video whose link the site refuses: after Firefox VPN went on or off it plays on with a new link, or its page
// loads again by itself; where that cannot be, a red message asks for the click (docs/notes/player.md, "Firefox VPN").
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {}}));
const {LinkRecovery} = await import('../../chrome/player/ui/LinkRecovery.mjs');

const LINK = 'https://cdn.example/v.m3u8?ip=1';
const MOVED = {moved: true};

/** What RELOAD_PAGE is answered with. */
let reloads;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Localize, 'getMessage').mockImplementation((key) => key);
  reloads = true;
  const window = {};
  window.top = {};
  vi.stubGlobal('window', window);
  vi.stubGlobal('chrome', {runtime: {sendMessage: vi.fn(async () => reloads)}});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A player of LINK, playing at 100 s. */
function watching() {
  const client = {
    source: {url: LINK, identifier: 'video'},
    player: {},
    paused: false,
    currentTime: 100,
    startTime: 0,
    pastSeeks: [],
    duration: 1440,
    state: {playing: true, buffering: false},
    linkRenewals: {asking: false, times: []},
    downloadManager: {cameSince: vi.fn(() => false), failingHostWorkedSince: vi.fn(() => false)},
    interfaceController: {failed: false, setStatusMessage: vi.fn(), showControlBarTemporarily: vi.fn(), hideFailedParts: vi.fn(), saveManager: {makingDownload: false}},
    isLive: () => false,
    getFullscreenState: () => 'none',
    resetFailed: vi.fn(),
    renewSourceLink: vi.fn(async () => false),
  };
  const recovery = new LinkRecovery(/** @type {*} */ (client));
  recovery.setSource(client.source);
  recovery.tick();
  vi.advanceTimersByTime(1000);
  return {client, recovery, said: () => client.interfaceController.setStatusMessage.mock.calls.map(([, text, type]) => [text, type])};
}

const asked = () => chrome.runtime.sendMessage.mock.calls.map(([message]) => message);
const inRed = (key) => [[key, 'error']];

describe('LinkRecovery after Firefox VPN was switched', () => {
  it('takes the failed parts\' button away with its message, not a second later', async () => {
    const {client, recovery, said} = watching();
    client.interfaceController.saveManager.makingDownload = true;
    recovery.note(MOVED);
    expect(client.interfaceController.hideFailedParts).not.toHaveBeenCalled();
    await recovery.afterSwitch(true);
    expect(said()).toEqual(inRed('player_error_vpn_reload'));
    expect(client.interfaceController.hideFailedParts).toHaveBeenCalledTimes(1);
  });

  it('plays on with the page\'s new link, loading nothing again', async () => {
    const {client, recovery, said} = watching();
    client.renewSourceLink.mockResolvedValue(true);
    recovery.note(MOVED);
    expect(recovery.failsForSwitch()).toBe(true);
    expect(await recovery.afterSwitch(true)).toBe(false);
    expect(asked()).toEqual([]);
    expect(said()).toEqual([]);
  });

  it('loads the page again without a new link, the video going on where it was', async () => {
    const {recovery, said} = watching();
    recovery.note(MOVED);
    await recovery.afterSwitch(true);
    expect(asked()).toEqual([{type: 'RELOAD_PAGE', byItself: true, continuationOptions: {
      autoPlay: true,
      fullscreenState: 'none',
      resume: {url: LINK, time: 100, duration: 1440},
    }}]);
    expect(said()).toEqual([['player_reloading_page', 'warning']]);
  });

  it('asks the page for no link again once it had none', async () => {
    const {client, recovery} = watching();
    recovery.note(MOVED);
    expect(recovery.lost()).toBe(true);
    expect(recovery.lost()).toBe(false);
    await recovery.afterSwitch(true);
    expect(client.renewSourceLink).not.toHaveBeenCalled();
    expect(asked()).toHaveLength(1);
  });

  it('loads nothing again for a video the user left while the page was asked', async () => {
    const {client, recovery} = watching();
    client.sourceRequests = 1;
    client.renewSourceLink.mockImplementation(async () => {
      client.sourceRequests++;
      return false;
    });
    recovery.note(MOVED);
    expect(await recovery.afterSwitch(true)).toBe(false);
    expect(asked()).toEqual([]);
    expect(recovery.lostAt).toBe(0);
  });

  it('keeps the place of a player built anew that has shown nothing yet', async () => {
    const {client, recovery} = watching();
    recovery.note(MOVED);
    client.source = {url: LINK + '&new=1', identifier: 'video'};
    recovery.setSource(client.source);
    Object.assign(client, {currentTime: 0, paused: true});
    client.state.playing = false;
    recovery.tick();
    expect(recovery.failsForSwitch()).toBe(true);
    await recovery.afterSwitch(true);
    expect(asked()[0].continuationOptions).toMatchObject({autoPlay: true, resume: {time: 100}});
  });

  it('keeps the time a video was to start at that has shown nothing yet', () => {
    const {client, recovery} = watching();
    recovery.setSource({identifier: 'next'});
    Object.assign(client, {currentTime: 0, startTime: 600});
    recovery.tick();
    expect(recovery.continuation().resume).toEqual({url: LINK, time: 600, duration: 1440});
    expect(recovery.continuation().autoPlay).toBe(true);
    Object.assign(client, {paused: true, state: {playing: false}});
    expect(recovery.continuation().autoPlay).toBe(false);
    // No player, no length: the address alone tells the video then.
    client.duration = 0;
    const {resume} = recovery.continuation();
    expect(resume).toEqual({url: LINK, time: 600, duration: NaN});
    expect(resumesIn(resume, {url: LINK + '&new', duration: 1440})).toBe(true);
    expect(resumesIn(resume, {url: 'https://cdn.example/other.m3u8', duration: 1440})).toBe(false);
    client.isLive = () => true;
    expect(recovery.continuation().resume).toBeUndefined();
  });

  it('goes by the user\'s seek to the start, and the pause there, not by the place before', async () => {
    const {client, recovery} = watching();
    recovery.note(MOVED);
    client.renewSourceLink.mockImplementation(async () => {
      Object.assign(client, {currentTime: 0, pastSeeks: [100], paused: true, state: {playing: false}});
      return false;
    });
    expect(await recovery.afterSwitch(true)).toBe(true);
    expect(asked()).toEqual([]);
    expect(recovery.continuation()).toEqual({autoPlay: false, fullscreenState: 'none'});
  });

  it('gives a live stream no place to go on at: it joins at its edge', async () => {
    const {client, recovery} = watching();
    client.isLive = () => true;
    recovery.note(MOVED);
    await recovery.afterSwitch(true);
    expect(asked()[0].continuationOptions).toEqual({autoPlay: true, fullscreenState: 'none'});
  });

  it('waits with a paused video\'s page until it plays', async () => {
    const {client, recovery} = watching();
    client.paused = true;
    client.state.playing = false;
    recovery.tick();
    recovery.note(MOVED);
    expect(await recovery.afterSwitch(true)).toBe(true);
    expect(client.renewSourceLink).toHaveBeenCalledTimes(1);
    expect(await recovery.afterSwitch(true)).toBe(true);
    expect(client.renewSourceLink).toHaveBeenCalledTimes(1);
    expect(asked()).toEqual([]);
    client.state.playing = true;
    expect(await recovery.afterSwitch(true)).toBe(false);
    expect(asked()).toHaveLength(1);
  });

  it('leaves the page alone when the user paused while it was asked for a new link', async () => {
    const {client, recovery} = watching();
    client.renewSourceLink.mockImplementation(async () => {
      // Less than a second before the answer: no tick saw it.
      client.paused = true;
      client.state.playing = false;
      return false;
    });
    recovery.note(MOVED);
    expect(await recovery.afterSwitch(true)).toBe(true);
    expect(asked()).toEqual([]);
  });

  it('says it in red while a save runs, or right after the last reload, and a click loads the page again', async () => {
    const saving = watching();
    saving.client.interfaceController.saveManager.makingDownload = true;
    const reloaded = watching();
    reloads = false;
    for (const {client, recovery, said} of [saving, reloaded]) {
      recovery.note(MOVED);
      await recovery.afterSwitch(true);
      expect(said()).toEqual(inRed('player_error_vpn_reload'));
      reloads = true;
      chrome.runtime.sendMessage.mockClear();
      await client.interfaceController.setStatusMessage.mock.calls[0][4]();
      expect(asked()).toMatchObject([{type: 'RELOAD_PAGE', byItself: false}]);
      reloads = false;
    }
  });

  it('asks for the reload again when it was too soon after the last one, saying it once; not after a save', async () => {
    const {client, recovery, said} = watching();
    reloads = false;
    recovery.note(MOVED);
    expect(await recovery.afterSwitch(true)).toBe(true);
    expect(await recovery.afterSwitch(true)).toBe(true);
    expect(said()).toEqual(inRed('player_error_vpn_reload'));
    // A save's file is still being written as the save ends: a click decides.
    client.interfaceController.saveManager.makingDownload = true;
    expect(await recovery.afterSwitch(true)).toBe(false);
    client.interfaceController.saveManager.makingDownload = false;
    reloads = true;
    expect(await recovery.afterSwitch(true)).toBe(false);
    expect(asked()).toHaveLength(3);
    expect(said().at(-1)).toEqual(['player_reloading_page', 'warning']);
  });

  it('says it in red when the page does not tell its way, after a few tries', async () => {
    const {recovery, said} = watching();
    recovery.note(MOVED);
    expect(await recovery.afterSwitch(false)).toBe(true);
    expect(await recovery.afterSwitch(false)).toBe(true);
    expect(said()).toEqual([]);
    expect(await recovery.afterSwitch(false)).toBe(false);
    expect(said()).toEqual(inRed('player_error_vpn_reload'));
    expect(asked()).toEqual([]);
  });

  it('asks a player in a tab of its own to be opened again: its page is another tab\'s', async () => {
    window.top = window;
    const {recovery, said} = watching();
    recovery.note(MOVED);
    await recovery.afterSwitch(true);
    expect(asked()).toEqual([]);
    expect(said()).toEqual(inRed('player_error_link_reopen'));
  });

  it('asks for the failed parts again once the VPN is switched back, and takes the next switch for a new one', () => {
    const {client, recovery} = watching();
    recovery.note(MOVED);
    recovery.lost();
    recovery.note({moved: false});
    expect(client.resetFailed).toHaveBeenCalledTimes(1);
    expect(recovery.failsForSwitch()).toBe(false);
    vi.advanceTimersByTime(60000);
    recovery.note(MOVED);
    recovery.failsForSwitch();
    expect(client.downloadManager.failingHostWorkedSince).toHaveBeenLastCalledWith(performance.now() + 1000);
    expect(recovery.lost()).toBe(true);
  });

  it('is the cause though a file asked for as it was switched still came the old way', () => {
    const {client, recovery} = watching();
    let asked = performance.now() + 500;
    client.downloadManager.failingHostWorkedSince.mockImplementation((time) => asked > time);
    recovery.note(MOVED);
    expect(recovery.failsForSwitch()).toBe(true);
    asked += 1000;
    expect(recovery.failsForSwitch()).toBe(false);
  });

  it('is the cause though a stray file came the old way after it, once the video stands still', () => {
    const {client, recovery} = watching();
    recovery.note(MOVED);
    const {switchedAt} = recovery;
    vi.advanceTimersByTime(3000);
    client.downloadManager.failingHostWorkedSince.mockImplementation((time) => time < switchedAt + 500);
    recovery.lost();
    recovery.tick();
    // There is video left to play: perhaps one refused part of many.
    expect(recovery.failsForSwitch()).toBe(false);
    client.state.buffering = true;
    expect(recovery.failsForSwitch()).toBe(true);
    // It came after the refusal: the link works.
    client.downloadManager.failingHostWorkedSince.mockReturnValue(true);
    expect(recovery.failsForSwitch()).toBe(false);
  });

  it('is not the cause of what fails after files came for two minutes', () => {
    const {client, recovery} = watching();
    recovery.note(MOVED);
    client.downloadManager.cameSince.mockReturnValue(true);
    vi.advanceTimersByTime(119000);
    recovery.tick();
    expect(recovery.failsForSwitch()).toBe(true);
    vi.advanceTimersByTime(3000);
    recovery.tick();
    expect(recovery.failsForSwitch()).toBe(false);
    // Still the link made for the other way: no new switch.
    recovery.note(MOVED);
    expect(recovery.failsForSwitch()).toBe(false);
  });

  it('starts over with another video', () => {
    const {client, recovery} = watching();
    recovery.note(MOVED);
    Object.assign(client, {source: {url: 'https://cdn.example/next.m3u8', identifier: 'next'}, player: null, currentTime: 0, paused: true, state: {playing: false}});
    recovery.setSource(client.source);
    expect(recovery.failsForSwitch()).toBe(false);
    expect(recovery.continuation()).toEqual({autoPlay: false, fullscreenState: 'none'});
  });
});

describe('LinkRecovery with no switch known', () => {
  it('says in red that the link is refused once the video is out of what it had, and loads nothing by itself', () => {
    const {client, recovery, said} = watching();
    recovery.tellIfDead();
    recovery.lost();
    recovery.tellIfDead();
    expect(said()).toEqual([]);
    client.state.buffering = true;
    recovery.tellIfDead();
    recovery.tellIfDead();
    expect(said()).toEqual(inRed('player_error_link_refused'));
    expect(asked()).toEqual([]);
    // It stands in the control bar, which stays up for it.
    const {showControlBarTemporarily} = client.interfaceController;
    expect(showControlBarTemporarily).toHaveBeenCalledTimes(1);
    recovery.tick();
    expect(showControlBarTemporarily).toHaveBeenCalledTimes(2);
    client.state.buffering = false;
    recovery.tick();
    expect(showControlBarTemporarily).toHaveBeenCalledTimes(2);
  });

  it('leaves one refused part of many alone, and takes its message back once files come', () => {
    const {client, recovery, said} = watching();
    recovery.lost();
    client.state.buffering = true;
    client.downloadManager.failingHostWorkedSince.mockReturnValue(true);
    recovery.tellIfDead();
    expect(said()).toEqual([]);
    client.downloadManager.failingHostWorkedSince.mockReturnValue(false);
    recovery.tellIfDead();
    client.downloadManager.failingHostWorkedSince.mockReturnValue(true);
    recovery.tick();
    expect(said()).toEqual([['player_error_link_refused', 'error'], [null, 'error']]);
  });

  it('says it for a later refusal too, after files came again', () => {
    const {client, recovery, said} = watching();
    recovery.lost();
    client.downloadManager.failingHostWorkedSince.mockReturnValue(true);
    recovery.tick();
    expect(recovery.lost()).toBe(true);
    client.downloadManager.failingHostWorkedSince.mockReturnValue(false);
    client.state.buffering = true;
    recovery.tellIfDead();
    expect(said()).toEqual(inRed('player_error_link_refused'));
  });

  it('leaves a video that never played to its own load error', () => {
    const {client, recovery, said} = watching();
    Object.assign(client, {source: {url: 'https://cdn.example/next.m3u8', identifier: 'next'}, player: null, currentTime: 0, paused: true, state: {playing: false}});
    recovery.setSource(client.source);
    recovery.lost();
    client.interfaceController.failed = true;
    recovery.tellIfDead();
    expect(said()).toEqual([]);
  });
});
