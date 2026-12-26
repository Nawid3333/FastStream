import {afterEach, describe, expect, it} from 'vitest';

import {ipcCommandRefusal} from '../../native-host/faststream-mpv-host.mjs';
import {loadBackground} from './backgroundHarness.mjs';

// Qualities only the page player's menu knows, in mpv's quality menu (MpvMenuQuality.mjs): the ones without a file go to
// mpv with a key; the one picked there is switched to in the page, and mpv gets the file the page loads.

const HOSTER = 'https://hoster.test/embed/1/';
const PLAYER = 'moz-extension://bg-test/player/index.html?opener=page-1';
const file = (quality) => `https://hoster.test/v/1_${quality}.mp4`;
const MP4 = {statusCode: 206, responseHeaders: [{name: 'Content-Type', value: 'video/mp4'}]};
const MENU = {id: 3, width: 640, height: 360, choices: [
  {label: '360p', height: 360, auto: false, selected: true},
  {label: '480p', height: 480, auto: false, selected: false},
  {label: '1080p', height: 1080, auto: false, selected: false},
]};
const FILES = [
  {url: file('360p'), width: 640, height: 360, changed: true},
  {url: file('480p'), width: 854, height: 480, changed: true},
  {url: file('1080p'), width: 1920, height: 1080, changed: true},
];

let bg;

afterEach(() => {
  bg?.unload();
  bg = null;
});

/**
 * The hoster's page handed to mpv by the MPV allowlist: its 1080p file.
 * @param {Object} [page]
 * @param {function(number): *} [page.select] - The switch's answer, by the entry's index.
 * @param {Object} [page.menu]
 * @param {Object} [options]
 * @return {Promise<{port: Object, list: Array<Object>}>} The window's relay, and the list mpv got.
 */
async function inMpv({select = (index) => FILES[index], menu = MENU} = {}, options = {}) {
  bg = await loadBackground({
    options: {mpvMode: true, mpvSingleInstance: true, mpvPausePage: true, mpvAllowlist: ['https://hoster.test/'], ...options},
    tabs: [{id: 1, url: HOSTER}],
    onTabMessage: ({message}) => {
      if (message.type === 'GET_PAGE_QUALITIES') return [];
      if (message.type === 'PAGE_QUALITY_PROBE') return menu;
      if (message.type === 'PAGE_QUALITY_SELECT') return select(message.index);
      return undefined;
    },
  });
  await bg.navigated(1, HOSTER);
  await bg.frameAdded(1, 0, HOSTER, 'page-1');
  await bg.request({tabId: 1, url: file('360p'), type: 'media'}, MP4);
  await bg.wait(100);
  const port = bg.ports.at(-1);
  port.emit({type: 'relaying'});
  bg.sentToTabs.length = 0;
  return {port, list: listOf(bg.played()[0].target)};
}

/** The list in a target's fragment, as faststream-quality.lua reads it. */
const listOf = (target) => JSON.parse(decodeURIComponent(/#.*fs-quality=([^#&]*)/.exec(target)[1]));
const pickOf = (list, label) => list.find((entry) => entry.label === label).pick;
const picks = (port, pick) => port.emit({type: 'mpv', data: {event: 'client-message', args: ['faststream-quality-pick', pick]}});
const commands = (port) => port.sent.filter((m) => m.type === 'mpv').map((m) => m.command);
const answers = (port) => commands(port).filter((c) => c[1] === 'faststream-quality-file').map((c) => c.slice(2));
const notices = (port) => commands(port).filter((c) => c[0] === 'script-message-to' && c[2] === 'show').map((c) => c.slice(4, 6));

describe('a page menu\'s qualities in mpv\'s quality menu', () => {
  it('go with the stream, a key in place of the file for each the page has yet to switch to', async () => {
    const {list} = await inMpv();
    expect(bg.toMpv()).toEqual([file('1080p')]);
    expect(list).toEqual([
      {label: '360p', height: 360, url: file('360p')},
      {label: '480p', height: 480, pick: expect.stringMatching(/^[0-9a-f]{8}-\d+-1$/)},
      {label: '1080p', height: 1080, url: file('1080p')},
    ]);
  });

  it('one picked in mpv is switched to in the page, and mpv gets its file', async () => {
    const {port, list} = await inMpv();
    picks(port, pickOf(list, '480p'));
    await bg.wait(100);
    expect(bg.sent('PAGE_QUALITY_SELECT')).toEqual([{tabId: 1, frameId: 0, message: {
      type: 'PAGE_QUALITY_SELECT',
      id: 3,
      index: 1,
      // The files of this video: a player that went on to another is not switched.
      playing: expect.arrayContaining([file('360p'), file('1080p')]),
      hold: true,
    }}]);
    expect(answers(port)).toEqual([[pickOf(list, '480p'), file('480p')]]);
    expect(notices(port).at(-1)[0]).toBe('480p');
    // The helper lets all of it through.
    expect(commands(port).map(ipcCommandRefusal).filter(Boolean)).toEqual([]);
    // One play message only: mpv loads the file itself, with the position.
    expect(bg.played()).toHaveLength(1);
  });

  it('keeps the page\'s player paused through its switch, and lets go after it', async () => {
    const {PageHoldMs} = await import('../../chrome/background/MpvMenuQuality.mjs');
    const {port, list} = await inMpv();
    picks(port, pickOf(list, '480p'));
    await bg.wait(100);
    const holds = () => bg.sentToTabs.filter((m) => ['HOLD_PAGE_MEDIA', 'PAGE_QUALITY_SELECT'].includes(m.message.type))
        .map(({message}) => [message.type, message.hold]);
    // The page pauses it itself, once it is on the video meant.
    expect(holds()).toEqual([['PAGE_QUALITY_SELECT', true]]);
    await bg.wait(PageHoldMs);
    expect(holds()).toEqual([['PAGE_QUALITY_SELECT', true], ['HOLD_PAGE_MEDIA', false]]);
  });

  it('leaves it playing where the user has the page play on', async () => {
    const {PageHoldMs} = await import('../../chrome/background/MpvMenuQuality.mjs');
    const {port, list} = await inMpv({}, {mpvPausePage: false});
    picks(port, pickOf(list, '480p'));
    await bg.wait(PageHoldMs + 100);
    expect(bg.sent('PAGE_QUALITY_SELECT').map((m) => m.message.hold)).toEqual([undefined]);
    expect(bg.sent('HOLD_PAGE_MEDIA')).toEqual([]);
  });

  it('lets go of it after the option was switched off and another picked meanwhile', async () => {
    const {PageHoldMs} = await import('../../chrome/background/MpvMenuQuality.mjs');
    const {port, list} = await inMpv();
    picks(port, pickOf(list, '480p'));
    await bg.wait(100);
    bg.options.mpvPausePage = false;
    await bg.message({type: 'LOAD_OPTIONS', time: 7}, {tabId: 1, url: 'moz-extension://bg-test/player/index.html'});
    await bg.wait(100);
    picks(port, pickOf(list, '480p'));
    await bg.wait(PageHoldMs + 100);
    expect(bg.sent('PAGE_QUALITY_SELECT').map((m) => m.message.hold)).toEqual([true, undefined]);
    expect(bg.sent('HOLD_PAGE_MEDIA').map((m) => m.message.hold)).toEqual([false]);
  });

  it('asks the page anew for one that did not open: a new address, and the old one stays the stream sent', async () => {
    const signed = (n) => `${file('480p')}?sign=${n}`;
    let switches = 0;
    const {port, list} = await inMpv({select: (index) => index === 2 ? FILES[2] : switches < 2 ?
      {...FILES[1], url: signed(++switches) + '#t=0.1'} : {changed: false, error: 'another video'}}, {mpvAutoplayNext: true, autoplayCountdown: 0});
    const pick = pickOf(list, '480p');
    for (let i = 0; i < 3; i++) {
      picks(port, pick);
      await bg.wait(100);
    }
    // The third time the page cannot: no old address, which would end the video mpv plays.
    expect(answers(port)).toEqual([[pick, signed(1)], [pick, signed(2)], [pick, '']]);
    // mpv plays on with the first address meanwhile: its end is the stream's.
    port.emit({type: 'mpv', data: {event: 'property-change', id: 1, name: 'path', data: signed(1) + '#fs-id=x'}});
    port.emit({type: 'mpv', data: {event: 'end-file', reason: 'eof'}});
    await bg.wait(500);
    expect(bg.sent('PLAYLIST_NAVIGATION').length).toBeGreaterThan(0);
  });

  it('switches the page to one at a time: a second pick waits, and each gets its own file', async () => {
    const {PageHoldMs} = await import('../../chrome/background/MpvMenuQuality.mjs');
    const choices = [...MENU.choices, {label: '720p', height: 720, auto: false, selected: false}];
    const files = [...FILES, {url: file('720p'), width: 1280, height: 720, changed: true}];
    const {port, list} = await inMpv({
      menu: {...MENU, choices},
      select: (index) => index === 2 ? files[2] : new Promise((resolve) => setTimeout(() => resolve(files[index]), 300)),
    });
    picks(port, pickOf(list, '480p'));
    await bg.wait(100);
    picks(port, pickOf(list, '720p'));
    await bg.wait(100);
    expect(bg.sent('PAGE_QUALITY_SELECT').map((m) => m.message.index)).toEqual([1]);
    await bg.wait(500);
    expect(bg.sent('PAGE_QUALITY_SELECT').map((m) => m.message.index)).toEqual([1, 3]);
    expect(answers(port)).toEqual([[pickOf(list, '480p'), file('480p')], [pickOf(list, '720p'), file('720p')]]);
    // Paused until the second is done too.
    await bg.wait(PageHoldMs);
    expect(bg.sent('HOLD_PAGE_MEDIA').map((m) => m.message.hold)).toEqual([false]);
  });

  it('leaves the page alone for a pick still waiting when mpv closed', async () => {
    const {port, list} = await inMpv({
      menu: {...MENU, choices: [...MENU.choices, {label: '720p', height: 720, auto: false, selected: false}]},
      select: (index) => index === 2 ? FILES[2] : new Promise((resolve) => setTimeout(() => resolve(FILES[index]), 300)),
    });
    picks(port, pickOf(list, '480p'));
    picks(port, pickOf(list, '720p'));
    await bg.wait(100);
    port.emit({type: 'closed', reason: 'mpv closed'});
    await bg.wait(1000);
    expect(bg.sent('PAGE_QUALITY_SELECT').map((m) => m.message.index)).toEqual([1]);
  });

  it('the file switched to is the stream sent: its end goes on to the next episode', async () => {
    const {port, list} = await inMpv({}, {mpvAutoplayNext: true, autoplayCountdown: 0});
    picks(port, pickOf(list, '480p'));
    await bg.wait(100);
    // The page's request for it is no new stream either.
    await bg.request({tabId: 1, url: file('480p'), type: 'media'}, MP4);
    port.emit({type: 'mpv', data: {event: 'property-change', id: 1, name: 'path', data: file('480p') + '#fs-quality=x'}});
    port.emit({type: 'mpv', data: {event: 'end-file', reason: 'eof'}});
    await bg.wait(500);
    expect(bg.sent('PLAYLIST_NAVIGATION').length).toBeGreaterThan(0);
    expect(bg.sent('PAGE_QUALITY_PROBE')).toEqual([]);
  });

  it('answers empty, and says so, when the page does not switch or brings a file from elsewhere', async () => {
    for (const answer of [
      {changed: false},
      null,
      {url: 'https://elsewhere.test/480.mp4', width: 854, height: 480, changed: true},
      {url: 'file:///C:/film.mp4', width: 854, height: 480, changed: true},
      {url: file('480p') + '?' + 'x'.repeat(2048), width: 854, height: 480, changed: true},
    ]) {
      const {port, list} = await inMpv({select: (index) => (index === 1 ? answer : FILES[index])});
      picks(port, pickOf(list, '480p'));
      await bg.wait(100);
      expect(answers(port)).toEqual([[pickOf(list, '480p'), '']]);
      expect(notices(port)).toHaveLength(2);
      bg.unload();
    }
  });

  it('answers empty for a page that went, and for a key it did not send', async () => {
    const {port, list} = await inMpv();
    for (const pick of ['', 'x', `${pickOf(list, '480p')}9`, '00000000-1-1']) picks(port, pick);
    await bg.wait(100);
    expect(answers(port).map((answer) => answer[1])).toEqual(['', '', '']);
    await bg.navigated(1, 'https://hoster.test/embed/2/');
    await bg.frameAdded(1, 0, 'https://hoster.test/embed/2/', 'page-2');
    bg.sentToTabs.length = 0;
    picks(port, pickOf(list, '480p'));
    await bg.wait(100);
    expect(answers(port).at(-1)).toEqual([pickOf(list, '480p'), '']);
    expect(bg.sent('PAGE_QUALITY_SELECT')).toEqual([]);
  });

  it('go with the player\'s mpv button too, from the page the player is in', async () => {
    bg = await loadBackground({
      options: {mpvSingleInstance: true, autoEnableURLs: ['https://hoster.test/']},
      tabs: [{id: 1, url: HOSTER}],
      onTabMessage: ({message}) => (message.type === 'PAGE_QUALITY_SELECT' ? FILES[message.index] : undefined),
    });
    await bg.navigated(1, HOSTER);
    await bg.frameAdded(1, 0, HOSTER, 'page-1');
    await bg.request({tabId: 1, url: file('360p'), type: 'media'}, MP4);
    await bg.message({type: 'PLAYER_LOADED', url: PLAYER, parentFrameId: 0}, {tabId: 1, frameId: 5});
    await bg.frameAdded(1, 9, 'https://ads.test/banner', 'ad-1');
    const qualities = MENU.choices.map(({label, height}, index) =>
      ({url: index === 0 ? file('360p') : null, label, height, control: {id: 3, index}}));
    // Never of another frame's page.
    for (const [pageFrameId, sent] of [[9, false], [undefined, false], [0, true]]) {
      await bg.message({type: 'MPV_OPEN', url: `${file('360p')}?${pageFrameId}`, headers: [], qualities, pageFrameId},
          {tabId: 1, frameId: 5, url: PLAYER});
      await bg.wait(100);
      expect([pageFrameId, bg.played().at(-1).target.includes('fs-quality=')]).toEqual([pageFrameId, sent]);
    }
    const list = listOf(bg.played().at(-1).target);
    expect(list.map((entry) => [entry.label, !!entry.url, !!entry.pick]))
        .toEqual([['360p', true, false], ['480p', false, true], ['1080p', false, true]]);
    const port = bg.ports.at(-1);
    port.emit({type: 'relaying'});
    picks(port, pickOf(list, '1080p'));
    await bg.wait(100);
    expect(answers(port)).toEqual([[pickOf(list, '1080p'), file('1080p')]]);
  });
});
