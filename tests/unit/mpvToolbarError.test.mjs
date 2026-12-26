import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

// A failed MPV hand-off shows "!" and the reason in the button's tooltip until a hand-off works or
// the page changes.

let BackgroundUtils;
let calls;

beforeAll(async () => {
  // BackgroundUtils reads the player URL when it loads.
  globalThis.chrome = {runtime: {getURL: (file) => 'moz-extension://test/' + file}};
  ({BackgroundUtils} = await import('../../chrome/background/BackgroundUtils.mjs'));
});

beforeEach(() => {
  calls = {};
  const record = (name) => (details) => {
    calls[name] = details;
  };
  globalThis.chrome = {
    runtime: {getURL: (file) => 'moz-extension://test/' + file},
    // No translations here: the English fallbacks in the code are what shows.
    i18n: {getMessage: () => ''},
    action: {
      setBadgeText: record('badge'),
      setTitle: record('title'),
      setIcon: record('icon'),
    },
  };
  vi.stubGlobal('navigator', {platform: 'Win32'});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the toolbar button of an off tab', () => {
  it('is told Off once, and any other look on every page, as a new page takes it back', () => {
    const count = () => {
      const asked = Object.keys(calls);
      calls = {};
      return asked;
    };
    const all = ['title', 'icon', 'badge'];
    const tab = {tabId: 7, isOn: false};
    BackgroundUtils.updateTabIcon(tab, true);
    expect(count()).toEqual(all);
    BackgroundUtils.updateTabIcon(tab, true);
    expect(count()).toEqual([]);
    tab.isOn = true;
    for (let page = 0; page < 2; page++) {
      BackgroundUtils.updateTabIcon(tab, true);
      expect(count()).toHaveLength(3);
    }
    tab.isOn = false;
    BackgroundUtils.updateTabIcon(tab, true);
    expect(count()).toEqual(all);
  });

  it('loses the "Off" badge a second later, or with the next page before that', () => {
    vi.useFakeTimers();
    try {
      for (const wait of [0, 1000]) {
        const tab = {tabId: 7, isOn: false, iconOff: true};
        BackgroundUtils.updateTabIcon(tab);
        expect(calls.badge.text).toBe('Off');
        vi.advanceTimersByTime(wait);
        BackgroundUtils.updateTabIcon(tab, true);
        expect(calls.badge.text).toBe('');
        calls = {};
        BackgroundUtils.updateTabIcon(tab, true);
        expect(calls).toEqual({});
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the toolbar button in MPV mode', () => {
  it('shows "!" and the reason after a failed hand-off', () => {
    BackgroundUtils.updateTabIcon({tabId: 7, isOn: true, isMpv: true, mpvError: 'mpv executable not found'});
    expect(calls.badge).toEqual({text: '!', tabId: 7});
    expect(calls.title).toEqual({title: 'FastStream - MPV - the stream did not open: mpv executable not found', tabId: 7});
    expect(calls.icon).toEqual({path: '/icon3_128.png', tabId: 7});
  });

  // A host older than MpvBackend's RequiredHostVersion gets no stream: the send failed with what to run, and the
  // copy on the PC wants installing again.
  const outdated = 'The mpv helper on this computer is out of date: run "Update mpv" from the Start menu (in a FastStream checkout: update-local.cmd or native-host\\install.ps1).';

  it('shows "!" and what to run after a send refused for an outdated host', () => {
    BackgroundUtils.updateTabIcon({tabId: 7, isOn: true, isMpv: true, mpvError: outdated, mpvHostOutdated: true});
    expect(calls.badge).toEqual({text: '!', tabId: 7});
    expect(calls.title).toEqual({
      title: 'FastStream - MPV - the mpv helper on this computer is out of date: ' +
      'run "Update mpv" from the Start menu (in a FastStream checkout: update-local.cmd or native-host\\install.ps1)',
      tabId: 7,
    });
  });

  // On Linux and macOS there is no Start menu entry: the manifest names the host file.
  it('names the Linux and macOS steps there', () => {
    vi.stubGlobal('navigator', {platform: 'Linux x86_64'});
    BackgroundUtils.updateTabIcon({tabId: 7, isOn: true, isMpv: true, mpvError: outdated, mpvHostOutdated: true});
    expect(calls.title).toEqual({
      title: 'FastStream - MPV - the mpv helper on this computer is out of date: ' +
      'update the faststream-mpv-host.mjs that your native messaging manifest points to ' +
      '(git pull in your FastStream checkout; see native-host/README.md)',
      tabId: 7,
    });
  });

  // Firefox's word (EnvUtils.os) over navigator.platform, which says "Win32" on every system
  // with privacy.resistFingerprinting on.
  it('names them on Linux where navigator.platform says Windows', async () => {
    const {EnvUtils} = await import('../../chrome/player/utils/EnvUtils.mjs');
    EnvUtils.knownOs = 'linux';
    try {
      BackgroundUtils.updateTabIcon({tabId: 7, isOn: true, isMpv: true, mpvError: outdated, mpvHostOutdated: true});
      expect(calls.title.title).toContain('update the faststream-mpv-host.mjs');
    } finally {
      EnvUtils.knownOs = null;
    }
  });

  it('says nothing of an outdated host once a send failed for another reason, or none failed', () => {
    BackgroundUtils.updateTabIcon({
      tabId: 7,
      isOn: true,
      isMpv: true,
      mpvError: 'mpv executable not found',
      mpvHostOutdated: false,
    });
    expect(calls.badge).toEqual({text: '!', tabId: 7});
    expect(calls.title).toEqual({title: 'FastStream - MPV - the stream did not open: mpv executable not found', tabId: 7});
    // A tab state kept from before (an outdated helper used to play the stream).
    BackgroundUtils.updateTabIcon({tabId: 7, isOn: true, isMpv: true, mpvError: null, mpvHostOutdated: true});
    expect(calls.badge).toEqual({text: '', tabId: 7});
    expect(calls.title).toEqual({title: 'FastStream - Playing in MPV', tabId: 7});
  });

  it('is the plain purple icon otherwise', () => {
    BackgroundUtils.updateTabIcon({tabId: 7, isOn: true, isMpv: true, mpvError: null, mpvHostOutdated: false});
    expect(calls.badge).toEqual({text: '', tabId: 7});
    expect(calls.title).toEqual({title: 'FastStream - Playing in MPV', tabId: 7});
  });
});
