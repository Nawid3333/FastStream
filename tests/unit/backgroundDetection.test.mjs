import {afterEach, describe, expect, it} from 'vitest';

import {PIECE_LENGTH} from '../../chrome/player/utils/StreamLength.mjs';
import {hlsPlaylist, loadBackground, response} from './backgroundHarness.mjs';

// What the background detects from a page's requests (onBeforeSendHeaders, then
// onHeadersReceived), and what it keeps of it, driven through its real listeners.

const PAGE = 'https://site.test/watch/1';
const PLAYER = 'moz-extension://bg-test/player/index.html';
// A player in the page's frame names the page that opened it (content.js adds ?opener=),
// or the background takes no parent frame from it.
const PLAYER_IN_PAGE = PLAYER + '?opener=page-1';

let bg;

afterEach(() => {
  bg?.unload();
  bg = null;
});

/**
 * A player that opened in frame 5, inside the page's frame 0, asks for the page's streams.
 * @return {Promise<Array<Object>>} The sources the background sent it.
 */
async function sourcesForPlayer() {
  await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE, parentFrameId: 0}, {tabId: 1, frameId: 5});
  bg.sentToTabs.length = 0;
  await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
  await bg.wait(3000);
  const sent = bg.sent('SOURCES').filter((m) => m.frameId === 5);
  expect(sent).toHaveLength(1);
  return sent[0].message.sources;
}

// A player opened in a tab of its own lists the streams the other tabs' pages asked for
// (sendSourcesToMainFramePlayers), with their requests' headers.
describe('the streams a player tab lists from other tabs', () => {
  /**
   * Opens the player page in a tab of its own.
   * @param {number} tabId - The tab.
   * @return {Promise<void>}
   */
  async function openPlayerTab(tabId) {
    await bg.navigated(tabId, PLAYER);
    await bg.message({type: 'PLAYER_LOADED', url: PLAYER}, {tabId, frameId: 0});
    bg.sentToTabs.length = 0;
  }

  /**
   * The streams a player tab was sent from elsewhere.
   * @param {number} tabId - The player's tab.
   * @return {Array<string>} Their URLs, from the latest list it got.
   */
  function listed(tabId) {
    const lists = bg.sent('SOURCES').filter((m) => m.tabId === tabId && m.message.autoSetSource === false);
    return lists.length ? lists[lists.length - 1].message.sources.map((s) => s.url) : [];
  }

  it('include a stream a page in another tab asked for', async () => {
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}, {id: 2, url: PLAYER}]});
    await openPlayerTab(2);
    await bg.request({tabId: 1, url: 'https://cdn.test/v/master.m3u8'});
    expect(listed(2)).toEqual(['https://cdn.test/v/master.m3u8']);
  });

  it('leave out what was found before the player tab cleared its list', async () => {
    // "Clear Sources" emptied the player tab's own frames only: the next stream another tab
    // found sent that tab's whole list again, the cleared ones with it.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}, {id: 2, url: PLAYER}]});
    await openPlayerTab(2);
    await bg.request({tabId: 1, url: 'https://cdn.test/v/one.m3u8'});
    expect(listed(2)).toEqual(['https://cdn.test/v/one.m3u8']);
    await bg.wait(10);
    await bg.message({type: 'CLEAR_SOURCES'}, {tabId: 2, frameId: 0});
    await bg.wait(10);
    await bg.request({tabId: 1, url: 'https://cdn.test/v/two.m3u8'});
    expect(listed(2)).toEqual(['https://cdn.test/v/two.m3u8']);
  });

  it('leave out a local-network address a public page reports, but not one a local page does', async () => {
    // Streams from a page's own report (recoverFrameSources) are not read when they name a local
    // address (a public page).
    const local = [
      'http://192.168.1.1/a.m3u8',
      'http://10.0.0.2/b.m3u8',
      'http://172.20.0.3/c.m3u8',
      'http://127.0.0.1:8080/d.m3u8',
      'http://localhost/e.m3u8',
      'http://[::1]/f.m3u8',
      'http://nas/g.m3u8',
      'http://media.local/h.m3u8',
      'http://169.254.0.9/i.m3u8',
      'http://[fd00::5]/j.m3u8',
    ];
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}, {id: 2, url: PLAYER}]});
    await openPlayerTab(2);
    await bg.message({type: 'LOADED_MEDIA', url: PAGE, resources: [
      ...local.map((url) => ({url, time: Date.now()})),
      {url: 'https://cdn.test/v/ok.m3u8', time: Date.now()},
      {url: 'http://172.32.0.1/public.m3u8', time: Date.now()},
    ]}, {tabId: 1, frameId: 0, url: PAGE});
    await bg.wait(10);
    expect(listed(2)).toEqual(['https://cdn.test/v/ok.m3u8', 'http://172.32.0.1/public.m3u8']);
    bg.unload();

    const NAS = 'http://192.168.1.20/watch';
    bg = await loadBackground({tabs: [{id: 1, url: NAS}, {id: 2, url: PLAYER}]});
    await openPlayerTab(2);
    await bg.message({type: 'LOADED_MEDIA', url: NAS, resources: [
      {url: 'http://192.168.1.20/v/film.m3u8', time: Date.now()},
    ]}, {tabId: 1, frameId: 0, url: NAS});
    await bg.wait(10);
    expect(listed(2)).toEqual(['http://192.168.1.20/v/film.m3u8']);
  });

  it('include a stream found after the clear that the page asked for before it', async () => {
    // A page's report keeps its request's time; a stream learned of after the clear is not filtered
    // out.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}, {id: 2, url: PLAYER}]});
    await openPlayerTab(2);
    const before = Date.now() - 60000;
    await bg.message({type: 'CLEAR_SOURCES'}, {tabId: 2, frameId: 0});
    await bg.message({type: 'LOADED_MEDIA', url: PAGE, resources: [
      {url: 'https://cdn.test/v/old.m3u8', time: before},
    ]}, {tabId: 1, frameId: 0, url: PAGE});
    await bg.wait(10);
    expect(listed(2)).toEqual(['https://cdn.test/v/old.m3u8']);
  });

  it('leave out what was fetched outside any tab', async () => {
    // Service worker requests (tab -1) are kept bounded and not sent to every player tab.
    bg = await loadBackground({tabs: [{id: 2, url: PLAYER}]});
    await openPlayerTab(2);
    await bg.request({tabId: -1, url: 'https://cdn.test/sw/master.m3u8'});
    expect(listed(2)).toEqual([]);
  });

  it('stay on their side of private browsing', async () => {
    bg = await loadBackground({tabs: [
      {id: 1, url: PAGE, incognito: true},
      {id: 2, url: PLAYER, incognito: false},
      {id: 3, url: PLAYER, incognito: true},
    ]});
    await openPlayerTab(2);
    await openPlayerTab(3);
    await bg.request({tabId: 1, url: 'https://cdn.test/private/master.m3u8'});
    expect(listed(2)).toEqual([]);
    expect(listed(3)).toEqual(['https://cdn.test/private/master.m3u8']);
  });

  // One container's streams, with its cookies, went to another container's player tab.

  it('stay in their container', async () => {
    bg = await loadBackground({tabs: [
      {id: 1, url: PAGE, cookieStoreId: 'firefox-container-1'},
      {id: 2, url: PLAYER, cookieStoreId: 'firefox-default'},
      {id: 3, url: PLAYER, cookieStoreId: 'firefox-container-1'},
    ]});
    await openPlayerTab(2);
    await openPlayerTab(3);
    await bg.request({tabId: 1, url: 'https://cdn.test/work/master.m3u8'});
    expect(listed(2)).toEqual([]);
    expect(listed(3)).toEqual(['https://cdn.test/work/master.m3u8']);
  });
});

// "Reload Frame" gets what it was handed, but not after the sources browser's Clear.
describe('what a player was handed', () => {
  /**
   * A page that detected one stream, with a player in frame 5 that was handed it.
   * @return {Promise<void>}
   */
  async function playerHandedAStream() {
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, url: 'https://cdn.test/v/master.m3u8'});
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => s.url)).toEqual(['https://cdn.test/v/master.m3u8']);
  }

  /**
   * The player in frame 5 asks for its sources again.
   * @return {Promise<Array<string>>} The URLs it was sent.
   */
  async function askAgain() {
    bg.sentToTabs.length = 0;
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
    await bg.wait(3000);
    const sent = bg.sent('SOURCES').filter((m) => m.frameId === 5);
    expect(sent).toHaveLength(1);
    return sent[0].message.sources.map((s) => s.url);
  }

  it('is sent again when the player asks again', async () => {
    await playerHandedAStream();
    expect(await askAgain()).toEqual(['https://cdn.test/v/master.m3u8']);
  });

  it('is not sent again after the player\'s list was cleared', async () => {
    await playerHandedAStream();
    await bg.message({type: 'CLEAR_SOURCES'}, {tabId: 1, frameId: 5});
    expect(await askAgain()).toEqual([]);
  });

  it('is sent again after a content script asked for the list to be cleared', async () => {
    // Only the player's "Clear Sources" button clears it (MessageSenders).
    await playerHandedAStream();
    await bg.message({type: 'CLEAR_SOURCES'}, {tabId: 1, frameId: 5, url: 'https://site.test/watch'});
    expect(await askAgain()).toEqual(['https://cdn.test/v/master.m3u8']);
  });
});

describe('a page that is never left', () => {
  it('keeps its manifest and a bounded number of its stream\'s pieces', async () => {
    // Shaka Packager names a DASH stream's pieces .mp4 and its subtitle pieces .vtt: each
    // is a source or a subtitle of its own (source-length.e2e.mjs), thousands in an evening.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, url: 'https://cdn.test/v/manifest.mpd'});
    for (let n = 1; n <= 60; n++) {
      await bg.request({tabId: 1, url: `https://cdn.test/v/video-${n}.mp4`});
      await bg.request({tabId: 1, url: `https://cdn.test/v/text-${n}.vtt`});
    }
    await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE, parentFrameId: 0}, {tabId: 1, frameId: 5});
    bg.sentToTabs.length = 0;
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
    await bg.wait(3000);
    const {sources, subtitles} = bg.sent('SOURCES').find((m) => m.frameId === 5).message;
    expect(sources.map((s) => s.url)).toEqual([
      'https://cdn.test/v/manifest.mpd',
      'https://cdn.test/v/video-1.mp4',
      ...Array.from({length: 19}, (_, i) => `https://cdn.test/v/video-${42 + i}.mp4`),
    ]);
    expect(subtitles).toHaveLength(20);
  });
});

// Stream pieces named .mp4 are not each read for a length nor asked for captions (thousands an
// evening).
describe('a page whose own player fetches a stream\'s pieces', () => {
  const MANIFEST = 'https://cdn.test/v/manifest.mpd';
  const piece = (n) => `https://cdn.test/v/seg-${n}.mp4`;
  const MP4 = {responseHeaders: [{name: 'Content-Type', value: 'video/mp4'}]};

  /**
   * The start of a media segment, as the background's read gets it: a styp box, then a moof.
   * @return {Uint8Array} Its bytes.
   */
  function segmentBytes() {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 24);
    bytes.set(new TextEncoder().encode('stypmsdh'), 4);
    view.setUint32(24, 8);
    bytes.set(new TextEncoder().encode('moof'), 28);
    return bytes;
  }

  /**
   * An auto-enabled page (its tab on) whose reads are answered as the CDN would, and counted.
   * @param {Object} [setup] - More for loadBackground (onTabMessage).
   * @return {Promise<Array<string>>} The URLs the background fetched, as it goes on.
   */
  async function onPage(setup = {}) {
    const fetched = [];
    bg = await loadBackground({
      options: {autoEnableURLs: ['https://site.test/']},
      tabs: [{id: 1, url: PAGE}],
      fetch: async (url) => {
        fetched.push(url);
        return url === MANIFEST ? response('<MPD type="static" mediaPresentationDuration="PT20M"></MPD>') :
          response(segmentBytes(), 206, 'video/mp4');
      },
      ...setup,
    });
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    return fetched;
  }

  it('reads one piece\'s length, not each one\'s, and counts the rest as pieces', async () => {
    const fetched = await onPage();
    await bg.request({tabId: 1, url: MANIFEST});
    for (let n = 1; n <= 20; n++) {
      await bg.request({tabId: 1, url: piece(n)}, MP4);
    }
    expect(fetched).toEqual([MANIFEST, piece(1)]);
    expect(bg.sessionRuleUpdates.filter((update) => update.addRules?.length)).toHaveLength(2);
    // The player gets the film's manifest and pieces of a stream, as when each was read.
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => s.duration)).toEqual([1200, ...Array(20).fill(PIECE_LENGTH)]);
  });

  it('asks its page for the captions once for them, and again for another stream', async () => {
    await onPage();
    for (let n = 1; n <= 20; n++) {
      await bg.request({tabId: 1, url: piece(n)}, MP4);
    }
    expect(bg.sent('SCRAPE_CAPTIONS')).toHaveLength(1);
    // A stream of another shape: its page may have added tracks for it meanwhile.
    await bg.request({tabId: 1, url: 'https://cdn.test/v/film.mp4'}, MP4);
    expect(bg.sent('SCRAPE_CAPTIONS')).toHaveLength(2);
    // The next page in the frame.
    await bg.frameAdded(1, 0, PAGE, 'page-2');
    await bg.request({tabId: 1, url: piece(21)}, MP4);
    await bg.request({tabId: 1, url: piece(22)}, MP4);
    expect(bg.sent('SCRAPE_CAPTIONS')).toHaveLength(3);
  });

  it('asks again for a file like the last that comes long after it, its length not known', async () => {
    await onPage({fetch: async () => response('', 404)});
    // A stream's pieces, one every six seconds for two minutes: asked once.
    for (let n = 1; n <= 20; n++) {
      await bg.request({tabId: 1, url: piece(n)}, MP4);
      await bg.wait(6000);
    }
    expect(bg.sent('SCRAPE_CAPTIONS')).toHaveLength(1);
    // A minute later the page plays another file named alike: the next video of a page that
    // changes its video without loading again, its own captions on the page by now.
    await bg.wait(60000);
    await bg.request({tabId: 1, url: piece(21)}, MP4);
    expect(bg.sent('SCRAPE_CAPTIONS')).toHaveLength(2);
  });

  it('asks again for each film of a page whose films are named alike', async () => {
    // lesson-1.mp4, then lesson-2.mp4: each read as a film with a length, not as a piece.
    const film = new Uint8Array(8 + 8 + 100);
    const view = new DataView(film.buffer);
    view.setUint32(0, film.length);
    film.set(new TextEncoder().encode('moov'), 4);
    view.setUint32(8, 108);
    film.set(new TextEncoder().encode('mvhd'), 12);
    view.setUint32(16 + 12, 1000);
    view.setUint32(16 + 16, 600 * 1000);
    const lesson = (n) => `https://cdn.test/course/lesson-${n}.mp4`;
    bg = await loadBackground({
      options: {autoEnableURLs: ['https://site.test/']},
      tabs: [{id: 1, url: PAGE}],
      fetch: async () => response(film, 206, 'video/mp4'),
    });
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, url: lesson(1)}, MP4);
    await bg.wait(100);
    expect(bg.sent('SCRAPE_CAPTIONS')).toHaveLength(1);
    // The next lesson, clicked at once: the page has put its captions in.
    await bg.request({tabId: 1, url: lesson(2)}, MP4);
    await bg.wait(100);
    expect(bg.sent('SCRAPE_CAPTIONS')).toHaveLength(2);
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => s.duration)).toEqual([600, 600]);
  });

  it('opens the player once for them, not held back by the page\'s captions', async () => {
    const track = {data: 'WEBVTT\n', source: 'https://site.test/en.vtt', label: 'English', language: 'en'};
    await onPage({onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ?
      new Promise((resolve) => setTimeout(() => resolve([track]), 2000)) : undefined});
    await bg.request({tabId: 1, url: piece(1)}, MP4);
    await bg.request({tabId: 1, url: piece(2)}, MP4);
    await bg.wait(400);
    expect(bg.sent('OPEN_PLAYER')).toEqual([]);
    // Past the opening delay (replaceDelay, 500 ms), before the captions' answer.
    await bg.wait(200);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
    await bg.wait(2000);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
    expect(bg.sent('SCRAPE_CAPTIONS')).toHaveLength(1);
  });
});

describe('the captions of a page', () => {
  const EN = {data: 'WEBVTT\n\n00:01.000 --> 00:02.000\nHello\n', source: 'https://site.test/en.vtt', label: 'English', language: 'en'};
  const DE = {...EN, source: 'https://site.test/de.vtt', label: 'Deutsch', language: 'de'};
  const STREAM = 'https://cdn.test/v/film.mp4';
  const MP4 = {responseHeaders: [{name: 'Content-Type', value: 'video/mp4'}]};
  let listed;

  /** A page with FastStream off, whose content script answers with `listed`. */
  async function offPage() {
    listed = [EN];
    bg = await loadBackground({
      tabs: [{id: 1, url: PAGE}],
      // As content.js: the page's whole list, without the text the background has.
      onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ? listed.map(({data, ...sub}) => ({...sub, ...(data && !message.known.includes(sub.source) ? {data} : {})})) : undefined,
    });
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, url: STREAM}, MP4);
    await bg.wait(2000);
  }

  it('are not asked for while FastStream is off, and are at the moment it is switched on, beside the opening', async () => {
    await offPage();
    expect(bg.sent('SCRAPE_CAPTIONS')).toEqual([]);
    await bg.click(1);
    await bg.wait(200);
    expect(bg.sent('SCRAPE_CAPTIONS').map(({message}) => message)).toEqual([{type: 'SCRAPE_CAPTIONS', known: [], playing: [STREAM], language: 'en', names: ['english'], withinMs: 900}]);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
    await sourcesForPlayer();
    expect(bg.sent('SOURCES')[0].message.subtitles).toMatchObject([EN]);
  });

  it('that the page lists only once its video runs reach the open player, each once, and a player loading again', async () => {
    await offPage();
    await bg.click(1);
    await bg.wait(200);
    await sourcesForPlayer();
    // Its first look found nothing new.
    expect(bg.sent('LATE_SUBTITLES')).toEqual([]);
    listed = [EN, DE];
    await bg.wait(12000);
    // The page tells by late that it must still have the video of the opening.
    expect(bg.sent('SCRAPE_CAPTIONS').at(-1).message).toMatchObject({late: true, known: [EN.source], playing: [STREAM]});
    expect(bg.sent('LATE_SUBTITLES').map(({message, frameId}) => ({frameId, subtitles: message.subtitles}))).toEqual([{frameId: 5, subtitles: [{...DE, frameId: 0}]}]);
    bg.sentToTabs.length = 0;
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
    await bg.wait(100);
    expect(bg.sent('SOURCES')[0].message.subtitles.map((sub) => sub.label)).toEqual(['English', 'Deutsch']);
  });

  it('never hold the player back: it opens at once, and they follow when the page has answered', async () => {
    const slow = {onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ? new Promise((resolve) => setTimeout(() => resolve([EN]), 900)) : undefined};
    // Opened by the stream.
    bg = await loadBackground({options: {autoEnableURLs: ['https://site.test/'], replaceDelay: 0}, tabs: [{id: 1, url: PAGE}], ...slow});
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, url: STREAM}, MP4);
    await bg.wait(50);
    expect(bg.sent('SCRAPE_CAPTIONS')).toHaveLength(1);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);

    // Switched on by the user.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}], ...slow});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, url: STREAM}, MP4);
    await bg.wait(2000);
    await bg.click(1);
    await bg.wait(50);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
    await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE, parentFrameId: 0}, {tabId: 1, frameId: 5});
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
    await bg.wait(100);
    expect(bg.sent('SOURCES')[0].message.subtitles).toEqual([]);
    await bg.wait(1000);
    expect(bg.sent('LATE_SUBTITLES').map(({message}) => message.subtitles)).toEqual([[{...EN, frameId: 0}]]);
    bg.sentToTabs.length = 0;
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
    await bg.wait(100);
    expect(bg.sent('SOURCES')[0].message.subtitles.map((sub) => sub.label)).toEqual(['English']);
  });

  it('come along when the page itself becomes the player, without those only named: nobody can read them', async () => {
    const NAMED = {source: 'https://site.test/fi.vtt', label: 'Suomi', language: 'fi', unread: true};
    bg = await loadBackground({
      options: {autoEnableURLs: ['https://site.test/'], replaceDelay: 0},
      tabs: [{id: 1, url: PAGE}],
      onTabMessage: ({message, frameId}) => frameId !== 5 ? undefined : message.type === 'SCRAPE_CAPTIONS' ? [NAMED] :
        message.type === 'OPEN_PLAYER' ? new Promise((resolve) => setTimeout(() => resolve({opened: 'redirect', subtitles: [EN, NAMED]}), 500)) : undefined,
    });
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.frameAdded(1, 5, 'https://site.test/embed', 'embed-1');
    await bg.request({tabId: 1, frameId: 5, parentFrameId: 0, url: STREAM}, MP4);
    await bg.wait(1000);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
    await sourcesForPlayer();
    expect(bg.sent('SOURCES')[0].message.subtitles).toMatchObject([EN]);
  });

  it('are the network\'s too after the page was loaded again, though the page listed that file before', async () => {
    await offPage();
    await bg.click(1);
    await bg.wait(200);
    listed = [];
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-2');
    await bg.request({tabId: 1, url: EN.source}, {responseHeaders: [{name: 'Content-Type', value: 'text/vtt'}]});
    await bg.request({tabId: 1, url: STREAM}, MP4);
    await bg.wait(200);
    await bg.message({type: 'PLAYER_LOADED', url: PLAYER + '?opener=page-2', parentFrameId: 0}, {tabId: 1, frameId: 6});
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 6});
    await bg.wait(100);
    expect(bg.sent('SOURCES').at(-1).message.subtitles.map(({source}) => source)).toEqual([EN.source]);
  });

  it('go by the page\'s names, also a file the network saw that the page is still reading as the player opens', async () => {
    const sent = [];
    bg = await loadBackground({
      options: {autoEnableURLs: ['https://site.test/'], replaceDelay: 0},
      tabs: [{id: 1, url: PAGE}],
      onTabMessage: ({message}) => {
        if (message.type === 'SOURCES') sent.push(message.subtitles.length);
        return message.type === 'SCRAPE_CAPTIONS' ? new Promise((resolve) => setTimeout(() => resolve([{...EN, data: undefined}]), 900)) : undefined;
      },
    });
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, url: EN.source}, {responseHeaders: [{name: 'Content-Type', value: 'text/vtt'}]});
    await bg.request({tabId: 1, url: STREAM}, MP4);
    await sourcesForPlayer();
    expect(sent).toEqual([0]);
    // Named, for the player to read.
    expect(bg.sent('LATE_SUBTITLES').map(({message}) => message.subtitles)).toMatchObject([[{source: EN.source, label: 'English', language: 'en'}]]);
  });

  it('are those of the video the page has now, not of the one before in the same page', async () => {
    bg = await loadBackground({
      tabs: [{id: 1, url: PAGE}],
      options: {autoEnableURLs: ['https://site.test/'], replaceDelay: 60000},
      onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ? listed : undefined,
    });
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const {Tabs} = await import('../../chrome/background/background.mjs');
    const kept = () => Tabs.getTab(1).getFrame(0).getSubtitles().map((sub) => sub.label);
    const vtt = {responseHeaders: [{name: 'Content-Type', value: 'text/vtt'}]};
    // Asked for by the page's own player too, and one its player lists nowhere.
    await bg.request({tabId: 1, url: EN.source}, vtt);
    await bg.request({tabId: 1, url: 'https://site.test/seen.vtt'}, vtt);
    listed = [EN, DE];
    await bg.request({tabId: 1, url: STREAM}, MP4);
    await bg.wait(200);
    expect(kept()).toEqual(['English', 'seen', 'Deutsch']);
    // A look at which the page could not read one of its own: still its.
    listed = [{...EN, data: undefined}, DE];
    await bg.request({tabId: 1, url: 'https://cdn.test/v/film-de.m3u8'}, {responseHeaders: [{name: 'Content-Type', value: 'application/vnd.apple.mpegurl'}]});
    await bg.wait(200);
    expect(kept()).toEqual(['English', 'seen', 'Deutsch']);
    listed = [{...EN, source: 'https://site.test/2/en.vtt', label: 'English 2'}];
    await bg.request({tabId: 1, url: 'https://cdn.test/v/another.m3u8'}, {responseHeaders: [{name: 'Content-Type', value: 'application/vnd.apple.mpegurl'}]});
    await bg.wait(200);
    expect(kept()).toEqual(['seen', 'English 2']);
  });

  it('of the video before go to no player of the next: they wait for the page\'s answer, and what only the network saw is out', async () => {
    const labels = (message) => message.subtitles.map((sub) => sub.label);
    const sent = [];
    let answer = (resolve) => resolve([EN]);
    bg = await loadBackground({
      tabs: [{id: 1, url: PAGE}],
      options: {autoEnableURLs: ['https://site.test/'], replaceDelay: 3000},
      onTabMessage: ({message}) => {
        // As sent: the background adds the late ones to its list.
        if (message.type === 'SOURCES') sent.push(labels(message));
        return message.type === 'SCRAPE_CAPTIONS' ? new Promise((resolve) => answer(resolve)) : undefined;
      },
    });
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const vtt = (time) => ({timeStamp: time, responseHeaders: [{name: 'Content-Type', value: 'text/vtt'}]});
    await bg.request({tabId: 1, url: 'https://site.test/seen.vtt'}, vtt(Date.now()));
    await bg.request({tabId: 1, url: STREAM}, MP4);
    await bg.wait(2000);
    // The next video in place, its list slow to come.
    await bg.navigated(1, 'https://site.test/watch/another');
    answer = (resolve) => setTimeout(() => resolve([DE]), 800);
    await bg.request({tabId: 1, url: 'https://site.test/seen-2.vtt'}, vtt(Date.now()));
    await bg.request({tabId: 1, url: 'https://cdn.test/v/another.m3u8'}, {responseHeaders: [{name: 'Content-Type', value: 'application/vnd.apple.mpegurl'}]});
    await sourcesForPlayer();
    expect(sent).toEqual([[]]);
    expect(bg.sent('LATE_SUBTITLES').map(({message}) => labels(message))).toEqual([['seen-2', 'Deutsch']]);
  });

  it('are the next video\'s when a late look for the video before is answered after them', async () => {
    let answer = (resolve) => resolve([EN]);
    bg = await loadBackground({
      tabs: [{id: 1, url: PAGE}],
      options: {autoEnableURLs: ['https://site.test/'], replaceDelay: 3000},
      onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ? new Promise((resolve) => answer(resolve)) : undefined,
    });
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, url: STREAM}, MP4);
    await sourcesForPlayer();
    answer = (resolve) => setTimeout(() => resolve([EN]), 2000);
    await bg.wait(7500);
    expect(bg.sent('SCRAPE_CAPTIONS').at(-1).message.late).toBe(true);
    // The next video in place, its list there at once.
    answer = (resolve) => resolve([DE]);
    await bg.navigated(1, 'https://site.test/watch/another');
    await bg.message({type: 'FRAME_REMOVED'}, {tabId: 1, frameId: 5});
    await bg.request({tabId: 1, url: 'https://cdn.test/v/another.m3u8'}, {responseHeaders: [{name: 'Content-Type', value: 'application/vnd.apple.mpegurl'}]});
    await bg.wait(200);
    const {Tabs} = await import('../../chrome/background/background.mjs');
    const kept = () => Tabs.getTab(1).getFrame(0).getSubtitles().map((sub) => sub.label);
    expect(kept()).toEqual(['Deutsch']);
    await bg.wait(2500);
    expect(kept()).toEqual(['Deutsch']);
  });

  it('name a file the network saw, while the page is still reading it, and no address only the page names', async () => {
    await offPage();
    await bg.request({tabId: 1, url: 'https://cdn.test/s/slow.vtt'}, {responseHeaders: [{name: 'Content-Type', value: 'text/vtt'}]});
    const slow = {source: 'https://cdn.test/s/slow.vtt', label: 'Español', language: 'es', chosen: true};
    listed = [slow, {...slow, source: 'https://router.test/x.vtt'}];
    await bg.click(1);
    await bg.wait(200);
    await sourcesForPlayer();
    expect(bg.sent('SOURCES')[0].message.subtitles).toEqual([expect.objectContaining(slow)]);
    expect(bg.sent('SOURCES')[0].message.subtitles[0].headers).toBeDefined();
  });

  it('of a long list go by their names, and the page reads one the user picks', async () => {
    await offPage();
    const unread = {source: 'https://api.test/file/7', label: 'Suomi', language: '', chosen: false, unread: true};
    listed = [EN, unread];
    await bg.click(1);
    await bg.wait(200);
    await sourcesForPlayer();
    expect(bg.sent('SOURCES')[0].message.subtitles).toMatchObject([EN, {...unread, frameId: 0}]);
    // Its later looks bring it no second time.
    await bg.wait(12000);
    expect(bg.sent('LATE_SUBTITLES')).toEqual([]);

    const pick = {type: 'READ_SUBTITLE', url: unread.source, frameId: 0};
    await bg.message(pick, {tabId: 1, frameId: 5});
    expect(bg.sent('READ_SUBTITLE')).toEqual([{tabId: 1, frameId: 0, message: {type: 'READ_SUBTITLE', url: unread.source}}]);
    // For a player in a tab of its own: the page's tab.
    await bg.message({...pick, tabId: 1}, {tabId: 9, frameId: 0});
    expect(bg.sent('READ_SUBTITLE').at(-1)).toMatchObject({tabId: 1, frameId: 0});
    bg.sentToTabs.length = 0;
    // Only for FastStream's own pages, and only by a page's frame.
    await bg.message({...pick, frameId: 5}, {tabId: 1, frameId: 5});
    await bg.message(pick, {tabId: 1, frameId: 0, url: PAGE});
    expect(bg.sent('READ_SUBTITLE')).toEqual([]);
  });

  it('of a long list that the page asks for itself is the one it shows', async () => {
    await offPage();
    listed = [EN, {source: 'https://cdn.test/s/fi.vtt', label: 'Suomi', language: 'fi', chosen: false, unread: true}];
    await bg.click(1);
    await bg.wait(200);
    await bg.request({tabId: 1, url: 'https://cdn.test/s/fi.vtt'}, {responseHeaders: [{name: 'Content-Type', value: 'text/vtt'}]});
    await sourcesForPlayer();
    expect(bg.sent('SOURCES')[0].message.subtitles[1]).toMatchObject({label: 'Suomi', chosen: true, unread: false});
  });

  it('are not asked for again once the page went on to another', async () => {
    await offPage();
    await bg.click(1);
    await bg.wait(200);
    await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE, parentFrameId: 0}, {tabId: 1, frameId: 5});
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
    await bg.wait(100);
    listed = [EN, DE];
    await bg.frameAdded(1, 0, PAGE, 'page-2');
    bg.sentToTabs.length = 0;
    await bg.wait(12000);
    expect(bg.sent('SCRAPE_CAPTIONS')).toEqual([]);
    expect(bg.sent('LATE_SUBTITLES')).toEqual([]);
  });
});

// Firefox hands a background it had unloaded the requests it missed first, then the pages' messages: a page's stream
// comes before the page's name, and before the leave of the page it replaced.
describe('a page\'s stream that comes before the page\'s name', () => {
  const EMBED = 'https://embed.test/e/2';
  const STREAM = 'https://cdn.test/v/master.m3u8';

  /** @return {Promise<number>} When the page in the frame started: a second before its stream was asked for. */
  async function woken() {
    bg = await loadBackground({options: {autoEnableURLs: ['https://site.test/']}, tabs: [{id: 1, url: PAGE}]});
    await bg.navigated(1, PAGE);
    const started = Date.now();
    await bg.wait(1000);
    return started;
  }

  it('opens the player in the frame that changed its page', async () => {
    const started = await woken();
    await bg.request({tabId: 1, frameId: 3, parentFrameId: 0, url: STREAM});
    await bg.message({type: 'FRAME_REMOVED', document: 'embed-1', time: started - 10}, {tabId: 1, frameId: 3});
    await bg.frameAdded(1, 3, EMBED, 'embed-2', started);
    await bg.wait(2000);
    expect(bg.sent('OPEN_PLAYER').map((m) => m.frameId)).toEqual([3]);
  });

  it('opens the player in a frame whose whole page was loaded again', async () => {
    const started = await woken();
    await bg.request({tabId: 1, frameId: 3, parentFrameId: 0, url: STREAM});
    await bg.frameAdded(1, 0, PAGE, 'page-1', started);
    await bg.frameAdded(1, 3, EMBED, 'embed-1', started + 500);
    await bg.wait(2000);
    expect(bg.sent('OPEN_PLAYER').map((m) => m.frameId)).toEqual([3]);
  });

  it('opens none for a stream of the page before', async () => {
    await woken();
    await bg.request({tabId: 1, frameId: 3, parentFrameId: 0, url: STREAM});
    await bg.wait(100);
    await bg.frameAdded(1, 3, EMBED, 'embed-2');
    await bg.wait(2000);
    expect(bg.sent('OPEN_PLAYER')).toEqual([]);
  });

  it('keeps the page\'s subtitle file too, not one the page before got', async () => {
    const started = await woken();
    await bg.request({tabId: 1, url: 'https://cdn.test/old/en.vtt'}, {timeStamp: started - 10});
    await bg.request({tabId: 1, url: 'https://cdn.test/v/en.vtt'});
    await bg.request({tabId: 1, url: STREAM});
    await bg.frameAdded(1, 0, PAGE, 'page-1', started);
    await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE, parentFrameId: 0}, {tabId: 1, frameId: 5});
    await bg.message({type: 'REQUEST_SOURCES'}, {tabId: 1, frameId: 5});
    await bg.wait(3000);
    const {message} = bg.sent('SOURCES').filter((m) => m.frameId === 5).at(-1);
    expect(message.sources.map((s) => s.url)).toEqual([STREAM]);
    expect(message.subtitles.map((s) => s.source)).toEqual(['https://cdn.test/v/en.vtt']);
  });
});

describe('request headers', () => {
  it('keeps those of a request the page sent before it named itself', async () => {
    // A preload's response after the page's FRAME_ADDED keeps its headers (Referer) for the player.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    const manifest = bg.requestSent({tabId: 1, url: 'https://cdn.test/v/master.m3u8'});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.responded(manifest);

    const sources = await sourcesForPlayer();
    expect(sources.map((s) => s.url)).toEqual(['https://cdn.test/v/master.m3u8']);
    expect(sources[0].headers).toEqual([{name: 'Referer', value: 'https://site.test/'}]);
  });

  it('keeps them across the reset when the tab goes to another site', async () => {
    bg = await loadBackground({tabs: [{id: 1, url: 'https://old.test/'}]});
    await bg.navigated(1, 'https://old.test/');
    const manifest = bg.requestSent({tabId: 1, url: 'https://cdn.test/v/master.m3u8'});
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.responded(manifest);

    const sources = await sourcesForPlayer();
    expect(sources[0].headers).toEqual([{name: 'Referer', value: 'https://site.test/'}]);
  });
});

describe('a stream named in a request\'s query', () => {
  it('is no stream from a tracking pixel or a script, and one through a proxy', async () => {
    // Only stream-like requests reach the query fallback: an analytics pixel naming the media URL
    // is no stream.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, type: 'image', url: 'https://analytics.test/pixel?c=1&v=https://cdn.test/x/master.m3u8'},
        {responseHeaders: [{name: 'Content-Type', value: 'image/gif'}]});
    await bg.request({tabId: 1, type: 'script', url: 'https://analytics.test/watch.js?src=https://cdn.test/y/master.m3u8'},
        {responseHeaders: [{name: 'Content-Type', value: 'text/javascript'}]});
    await bg.request({tabId: 1, type: 'xmlhttprequest', url: 'https://cdn.test/proxy?url=https://cdn.test/z/index.m3u8'},
        {responseHeaders: [{name: 'Content-Type', value: 'application/octet-stream'}]});
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => s.url)).toEqual(['https://cdn.test/proxy?url=https://cdn.test/z/index.m3u8']);
  });
});

// Through a redirect the stream is the response at its end, not the redirect's
// (ext-specs/redirected-source).
describe('a stream reached through a redirect', () => {
  const LINK = 'https://hoster.test/go/7/clip.mp4';
  const CDN = 'https://cdn.test/v/7?tok=1';

  it('is the CDN\'s address, which the link led to, once', async () => {
    // the redirect's own response is no stream
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const sent = bg.requestSent({tabId: 1, type: 'media', url: LINK});
    await bg.responded(bg.redirected(sent, CDN), {statusCode: 206, responseHeaders: [{name: 'Content-Type', value: 'video/mp4'}]});
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => s.url)).toEqual([CDN]);
    expect(sources[0].headers).toEqual([{name: 'Referer', value: 'https://site.test/'}]);
  });

  it('waits for a CDN slower than the player\'s opening', async () => {
    // the player opens at the CDN's answer, not on the redirect
    bg = await loadBackground({options: {autoEnableURLs: ['https://site.test/']}, tabs: [{id: 1, url: PAGE}]});
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const atCdn = bg.redirected(bg.requestSent({tabId: 1, type: 'media', url: LINK}), CDN);
    // Past the opening delay (replaceDelay, 500 ms) and the wait for the stream's length.
    await bg.wait(3000);
    expect(bg.sent('OPEN_PLAYER')).toEqual([]);
    await bg.responded(atCdn, {statusCode: 206, responseHeaders: [{name: 'Content-Type', value: 'video/mp4'}]});
    await bg.wait(3000);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => s.url)).toEqual([CDN]);
  });

  it('is the file a 3xx without a Location is', async () => {
    // Firefox follows no redirect there: the response is the file.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, type: 'media', url: LINK},
        {statusCode: 302, responseHeaders: [{name: 'Content-Type', value: 'video/mp4'}]});
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => s.url)).toEqual([LINK]);
  });

  it('goes by the query of a proxy link redirected to an address that names nothing', async () => {
    const proxy = 'https://proxy.test/get?url=https%3A%2F%2Fcdn.test%2Fv%2Findex.m3u8';
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const sent = bg.requestSent({tabId: 1, url: proxy});
    await bg.responded(bg.redirected(sent, CDN), {responseHeaders: [{name: 'Content-Type', value: 'application/octet-stream'}]});
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => [s.url, s.mode])).toEqual([[CDN, 'accelerated_hls']]);
  });

  it('goes by the type a link opened in the tab named', async () => {
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const sent = bg.requestSent({tabId: 1, type: 'main_frame', url: 'https://hoster.test/go/7/master.m3u8'});
    await bg.responded(bg.redirected(sent, CDN), {responseHeaders: [{name: 'Content-Type', value: 'application/octet-stream'}]});
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => [s.url, s.mode])).toEqual([[CDN, 'accelerated_hls']]);
  });

  it('goes by the type the link named, when the CDN\'s address names none', async () => {
    // hls.js fetches the manifest; the CDN calls it application/octet-stream.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const sent = bg.requestSent({tabId: 1, url: 'https://hoster.test/go/7/master.m3u8'});
    await bg.responded(bg.redirected(sent, CDN), {responseHeaders: [{name: 'Content-Type', value: 'application/octet-stream'}]});
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => [s.url, s.mode])).toEqual([[CDN, 'accelerated_hls']]);
  });

  it('is none when the link led to a page', async () => {
    // A link run out, sent to the hoster's "expired" page: the player opened on it.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const sent = bg.requestSent({tabId: 1, type: 'media', url: LINK});
    await bg.responded(bg.redirected(sent, 'https://hoster.test/expired'),
        {responseHeaders: [{name: 'Content-Type', value: 'text/html; charset=utf-8'}]});
    expect(await sourcesForPlayer()).toEqual([]);
  });

  it('is none when the link\'s own address answers with a page', async () => {
    // The "expired" page at …/clip.mp4 itself: the .mp4 named it a video, in a <video> and
    // opened in a frame or the tab alike.
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    for (const type of ['media', 'sub_frame', 'main_frame']) {
      await bg.request({tabId: 1, type, url: LINK}, {responseHeaders: [{name: 'Content-Type', value: 'text/html'}]});
    }
    expect(await sourcesForPlayer()).toEqual([]);
  });
});

describe('a stream fetched with a header of the page\'s own', () => {
  it('has the fetch\'s headers, not its preflight\'s or a HEAD\'s', async () => {
    // the CORS preflight (OPTIONS) does not give the stream its headers
    const url = 'https://api.test/live/master.m3u8';
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}]});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.request({tabId: 1, url, method: 'OPTIONS', requestHeaders: [
      {name: 'Access-Control-Request-Method', value: 'GET'},
      {name: 'Access-Control-Request-Headers', value: 'x-token'},
    ]});
    await bg.request({tabId: 1, url, method: 'HEAD', requestHeaders: [{name: 'Referer', value: 'https://site.test/'}]});
    await bg.request({tabId: 1, url, method: 'GET', requestHeaders: [
      {name: 'Referer', value: 'https://site.test/'},
      {name: 'X-Token', value: 'abc'},
    ]});
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => s.url)).toEqual([url]);
    expect(sources[0].headers).toEqual([{name: 'Referer', value: 'https://site.test/'}, {name: 'X-Token', value: 'abc'}]);
  });
});

// A copy-protected (DRM) video stays in the page's player: the variant's keys tell, from the length
// read.
describe('a copy-protected video', () => {
  const FILM = 'https://cdn.test/film/master.m3u8';
  const TRAILER = 'https://cdn.test/trailer/master.m3u8';
  const AD = 'https://ads.test/ad/index.m3u8';
  const WIDEVINE = '#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="data:text/plain;base64,AAAANHBzc2g=",' +
    'KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"';
  const master = (dir) => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080\nhttps://cdn.test/${dir}/1080.m3u8\n`;
  const drm = (seconds) => hlsPlaylist(seconds).replace('#EXT-X-VERSION:3', `#EXT-X-VERSION:3\n${WIDEVINE}`);

  /**
   * An auto-enabled page that asks for these streams, one after another.
   * @param {Object<string, string>} network - The playlists by URL.
   * @param {string[]} streams - What the page asks for.
   * @param {number} [delayMs] - How long the background's reads take.
   */
  async function page(network, streams, delayMs = 0) {
    bg = await loadBackground({
      options: {autoEnableURLs: ['https://site.test/']},
      tabs: [{id: 1, url: PAGE}],
      fetch: (url) => new Promise((resolve) => setTimeout(() =>
        resolve(network[url] === undefined ? response('', 404) : response(network[url])), delayMs)),
    });
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    for (const url of streams) {
      const type = url.endsWith('.mpd') ? 'application/dash+xml' : 'application/vnd.apple.mpegurl';
      await bg.request({tabId: 1, type: 'xmlhttprequest', url}, {responseHeaders: [{name: 'Content-Type', value: type}]});
    }
    // Past the opening delay and the wait for the lengths.
    await bg.wait(3000);
  }

  it('opens no player in place of the page\'s, and the toolbar button says why', async () => {
    await page({[FILM]: master('film'), 'https://cdn.test/film/1080.m3u8': drm(1400)}, [FILM]);
    expect(bg.sent('OPEN_PLAYER')).toEqual([]);
    expect(bg.badges.get(1)).toBe('DRM');
    expect(bg.titles.get(1)).toContain('copy-protected');
  });

  it('nor for the page\'s clear ad: the film is what the player would play', async () => {
    // Left out of the pick, the copy-protected film let the ad win it, and the ad played.
    await page({
      [AD]: hlsPlaylist(30),
      [FILM]: master('film'),
      'https://cdn.test/film/1080.m3u8': drm(1400),
    }, [AD, FILM]);
    expect(bg.sent('OPEN_PLAYER')).toEqual([]);
  });

  it('is a copy-protected trailer beside a clear film, which opens', async () => {
    await page({
      [TRAILER]: master('trailer'),
      'https://cdn.test/trailer/1080.m3u8': drm(120),
      [FILM]: master('film'),
      'https://cdn.test/film/1080.m3u8': hlsPlaylist(1400),
    }, [TRAILER, FILM]);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
    expect(bg.badges.get(1)).toBe('On');
  });

  it('opens the player for an AES-128 stream, which FastStream decrypts itself', async () => {
    const aes = hlsPlaylist(1400).replace('#EXT-X-VERSION:3', '#EXT-X-VERSION:3\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"');
    await page({[FILM]: master('film'), 'https://cdn.test/film/1080.m3u8': aes}, [FILM]);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
  });

  it('is a DASH stream too, its manifest read slower than the opening delay', async () => {
    // The read answers after replaceDelay (500 ms), within the wait for the lengths: not
    // waited for, the stream counted as clear, and the player opened on it.
    const mpd = '<MPD type="static" mediaPresentationDuration="PT24M"><Period><AdaptationSet contentType="video">' +
      '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>' +
      '<Representation id="1" width="1920"/></AdaptationSet></Period></MPD>';
    await page({'https://cdn.test/film/manifest.mpd': mpd}, ['https://cdn.test/film/manifest.mpd'], 1200);
    expect(bg.sent('OPEN_PLAYER')).toEqual([]);
    expect(bg.badges.get(1)).toBe('DRM');
  });

  it('says nothing over FastStream\'s player when another frame asks for a copy-protected stream', async () => {
    // A frame with a player takes no more streams (onHeadersReceived), another frame does: an
    // embed's copy-protected trailer gets no player, and no "DRM" over the film FastStream plays.
    await page({
      [FILM]: master('film'),
      'https://cdn.test/film/1080.m3u8': hlsPlaylist(1400),
      [TRAILER]: master('trailer'),
      'https://cdn.test/trailer/1080.m3u8': drm(3000),
    }, [FILM]);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
    await bg.message({type: 'PLAYER_LOADED', url: PLAYER_IN_PAGE, parentFrameId: 0}, {tabId: 1, frameId: 5});
    await bg.frameAdded(1, 7, 'https://embed.test/e/1', 'embed-1');
    await bg.request({tabId: 1, frameId: 7, parentFrameId: 0, type: 'xmlhttprequest', url: TRAILER},
        {responseHeaders: [{name: 'Content-Type', value: 'application/vnd.apple.mpegurl'}]});
    await bg.wait(3000);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(1);
    expect(bg.badges.get(1)).toBe('On');
  });

  it('says nothing either when another frame\'s clear video opens a player', async () => {
    bg = await loadBackground({
      options: {autoEnableURLs: ['https://site.test/']},
      tabs: [{id: 1, url: PAGE}],
      fetch: async (url) => {
        const network = {
          [FILM]: master('film'),
          'https://cdn.test/film/1080.m3u8': drm(1400),
          [TRAILER]: master('trailer'),
          'https://cdn.test/trailer/1080.m3u8': hlsPlaylist(1400),
        };
        return network[url] === undefined ? response('', 404) : response(network[url]);
      },
    });
    await bg.navigated(1, PAGE);
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    await bg.frameAdded(1, 7, 'https://embed.test/e/1', 'embed-1');
    const hls = {responseHeaders: [{name: 'Content-Type', value: 'application/vnd.apple.mpegurl'}]};
    await bg.request({tabId: 1, type: 'xmlhttprequest', url: FILM}, hls);
    await bg.request({tabId: 1, frameId: 7, parentFrameId: 0, type: 'xmlhttprequest', url: TRAILER}, hls);
    await bg.wait(3000);
    expect(bg.sent('OPEN_PLAYER').map((m) => m.frameId)).toEqual([7]);
    expect(bg.badges.get(1)).toBe('On');
  });

  it('is forgotten on the next page', async () => {
    await page({[FILM]: master('film'), 'https://cdn.test/film/1080.m3u8': drm(1400)}, [FILM]);
    expect(bg.badges.get(1)).toBe('DRM');
    await bg.navigated(1, 'https://site.test/watch/2');
    expect(bg.badges.get(1)).toBe('On');
  });
});

// a page's <track> texts are kept bounded
describe('a frame\'s read <track> files', () => {
  /** @param {number} n @param {number} length @return {Object} A read track. */
  const track = (n, length) => ({data: 'x'.repeat(length), source: `https://site.test/${n}.vtt`, label: String(n), language: 'en'});

  it('keep at most 64M characters, the oldest going first', async () => {
    bg = await loadBackground();
    const {takeScrapedCaptions, ScrapedCaptionsKeptMax} = await import('../../chrome/background/background.mjs');
    const subtitles = [{source: 'https://site.test/seen.vtt'}];
    const frame = /** @type {*} */ ({getSubtitles: () => subtitles});
    const size = 20 * 1024 * 1024;
    // The page's list grows: those read before are named only.
    const named = (n) => ({...track(n, 0), data: undefined});
    for (let n = 1; n <= 6; n++) takeScrapedCaptions(frame, [...Array.from({length: n - 1}, (_, i) => named(i + 1)), track(n, size)]);
    // The address the frame was seen to load has no text, and stays.
    expect(subtitles.map((s) => s.source)).toEqual(['https://site.test/seen.vtt', ...[4, 5, 6].map((n) => `https://site.test/${n}.vtt`)]);
    // 3 x 20M characters: under the bound, a fourth would be over it.
    expect(ScrapedCaptionsKeptMax).toBe(64 * 1024 * 1024);
  });

  it('keep the tracks just read, before older ones', async () => {
    bg = await loadBackground();
    const {takeScrapedCaptions} = await import('../../chrome/background/background.mjs');
    const subtitles = [];
    const frame = /** @type {*} */ ({getSubtitles: () => subtitles});
    const size = 30 * 1024 * 1024;
    takeScrapedCaptions(frame, [track(1, size), track(2, size)]);
    // The page has tracks 1 and 3 now: track 1, read again, keeps its place before 2.
    takeScrapedCaptions(frame, [track(1, size), track(3, size)]);
    expect(subtitles.map((s) => s.label)).toEqual(['1', '3']);
  });

  it('keep a track read again in its place, as its latest copy', async () => {
    bg = await loadBackground();
    const {takeScrapedCaptions} = await import('../../chrome/background/background.mjs');
    const subtitles = [];
    const frame = /** @type {*} */ ({getSubtitles: () => subtitles});
    takeScrapedCaptions(frame, [track(1, 3), track(2, 3)]);
    takeScrapedCaptions(frame, [track(1, 5), {...track(2, 0), data: undefined}]);
    expect(subtitles.map((s) => [s.label, s.data.length])).toEqual([['1', 5], ['2', 3]]);
  });
});

// A playlist at an address that names no type, which its server calls text/plain: told by its first
// bytes, read through Firefox's StreamFilter as they pass on to the page (ManifestSniffer).
describe('a manifest only its first bytes tell', () => {
  /** StreamFilters by request id, each answering with the body it is given. */
  function filters() {
    const opened = new Map();
    const open = (requestId) => {
      const filter = {
        written: [],
        disconnected: false,
        write(d) {
          this.written.push(d);
        },
        disconnect() {
          this.disconnected = true;
        },
        close() {},
      };
      opened.set(requestId, filter);
      return filter;
    };
    return {open, opened};
  }

  const TEXT = {responseHeaders: [{name: 'Content-Type', value: 'text/plain; charset=utf-8'}]};

  it('is a stream when its first bytes are an HLS playlist, with the request\'s headers', async () => {
    const {open, opened} = filters();
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}], filterResponseData: open});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const sent = await bg.request({tabId: 1, url: 'https://cdn.test/pl/7?token=a'}, TEXT);
    const filter = opened.get(sent.requestId);
    const body = new TextEncoder().encode('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/pl/7/a\n').buffer;
    filter.ondata({data: body});
    await bg.wait(10);
    // The page gets its bytes as they came, and the rest without the filter.
    expect(filter.written).toEqual([body]);
    expect(filter.disconnected).toBe(true);
    const sources = await sourcesForPlayer();
    expect(sources.map((s) => [s.url, s.mode])).toEqual([['https://cdn.test/pl/7?token=a', 'accelerated_hls']]);
    expect(sources[0].headers).toEqual([{name: 'Referer', value: 'https://site.test/'}]);
  });

  it('is nothing when its first bytes are not, and nothing is read of a segment or a named stream', async () => {
    const {open, opened} = filters();
    bg = await loadBackground({tabs: [{id: 1, url: PAGE}], filterResponseData: open});
    await bg.frameAdded(1, 0, PAGE, 'page-1');
    const api = await bg.request({tabId: 1, url: 'https://cdn.test/api/7'}, TEXT);
    opened.get(api.requestId).ondata({data: new TextEncoder().encode('{"ok":true}').buffer});
    await bg.request({tabId: 1, url: 'https://cdn.test/v/seg-1.ts'}, TEXT);
    await bg.request({tabId: 1, url: 'https://cdn.test/v/master.m3u8'}, TEXT);
    expect([...opened.keys()]).toEqual([api.requestId]);
    await bg.wait(10);
    expect((await sourcesForPlayer()).map((s) => s.url)).toEqual(['https://cdn.test/v/master.m3u8']);
  });
});
