import {afterEach, describe, expect, it, vi} from 'vitest';

import {installFakeDom} from './fakeCueDom.mjs';
import {hlsPlaylist, loadBackground, response} from './backgroundHarness.mjs';

// MPV mode sends the page's subtitles with its stream, as the in-page player shows them:
// the subtitle files the page asked for and its <track> elements. MPV mode sent the stream
// alone. Its own file: the subtitle parser needs the stand-in DOM, which the other
// background tests do without.

installFakeDom();

const PAGE = 'https://site.test/watch/1';
const EPISODE = 'https://cdn.test/episode/master.m3u8';
const SUB = 'https://cdn.test/subs/episode-en.vtt';
const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nHello\n';
const SRT = '1\n00:00:01,000 --> 00:00:02,500\nHello';

let bg;

afterEach(() => {
  bg?.unload();
  bg = null;
  vi.restoreAllMocks();
});

/**
 * A background with MPV mode on for site.test (its allowlist), and the page loaded.
 * @param {Object} [setup] - loadBackground's, over these.
 * @return {Promise<void>}
 */
async function allowlistedPage(setup = {}) {
  bg = await loadBackground({
    options: {mpvMode: true, mpvAllowlist: ['https://site.test/']},
    tabs: [{id: 1, url: PAGE}],
    fetch: (url) => {
      if (url === SUB) return response(VTT);
      if (url === EPISODE) return response(hlsPlaylist(1400));
      return response('', 404);
    },
    ...setup,
  });
  // The parser, which MpvSubtitles imports when first needed, loaded into the fresh module
  // registry (loadBackground resets it): its file is read from disk, which the fake timers'
  // waits (bg.wait) do not wait for.
  await import('../../chrome/player/SubtitleTrack.mjs');
  await bg.navigated(1, PAGE);
  await bg.frameAdded(1, 0, PAGE, 'page');
}

/** @return {Array<Object>} The streams the host got (play messages, read back). */
const opens = () => bg.played();

describe('MPV mode and the page\'s subtitles', () => {
  it('sends a subtitle file the page asked for with the stream the allowlist hands to mpv', async () => {
    await allowlistedPage();
    await bg.request({tabId: 1, url: SUB});
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(1000);
    expect(opens()).toHaveLength(1);
    expect(opens()[0]).toMatchObject({url: EPISODE, subtitles: [{label: 'episode-en', srt: SRT}]});
  });

  it('sends the page\'s <track> elements, as content.js reads them', async () => {
    await allowlistedPage({onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ?
      [{data: VTT, source: 'https://site.test/subs/de.vtt', label: 'Deutsch', language: 'de'}] : undefined});
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(1000);
    expect(opens()[0]).toMatchObject({url: EPISODE, subtitles: [{label: 'Deutsch', srt: SRT}]});
  });

  it('sends what the page\'s player lists, of more than mpv takes the shown one and the user\'s language', async () => {
    const listed = (label, language, chosen = false) => ({
      data: VTT.replace('Hello', label),
      source: `https://site.test/subs/${label}.vtt`,
      label,
      language,
      chosen,
    });
    await allowlistedPage({
      onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ?
        [...Array.from({length: 20}, (_, i) => listed(`Other ${i}`, 'ar')), listed('Deutsch', 'de'), listed('Suomi', 'fi', true)] : undefined,
    });
    bg.local.subtitlesSettings = JSON.stringify({defaultLanguage: 'de'});
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(1000);
    expect(opens()).toHaveLength(1);
    expect(opens()[0].subtitles).toHaveLength(8);
    expect(opens()[0].subtitles.slice(0, 3)).toEqual(['Suomi', 'Deutsch', 'Other 0'].map((label) => ({label, srt: SRT.replace('Hello', label)})));
    // Asked to answer before the hand-off's own deadline.
    expect(bg.sent('SCRAPE_CAPTIONS')[0].message.withinMs).toBe(900);
  });

  it('sends a subtitle file the page asked for while the hand-off still read the stream', async () => {
    await allowlistedPage({fetch: (url) => {
      if (url === SUB) return response(VTT);
      if (url === EPISODE) return new Promise((resolve) => setTimeout(() => resolve(response(hlsPlaylist(1400))), 800));
      return response('', 404);
    }});
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(300);
    expect(opens()).toHaveLength(0);
    await bg.request({tabId: 1, url: SUB});
    await bg.wait(1500);
    expect(opens()).toHaveLength(1);
    expect(opens()[0]).toMatchObject({url: EPISODE, subtitles: [{label: 'episode-en', srt: SRT}]});
  });

  it('sends a <track> element the page added while the hand-off still read the stream', async () => {
    let added = false;
    await allowlistedPage({
      fetch: (url) => url === EPISODE ?
        new Promise((resolve) => setTimeout(() => resolve(response(hlsPlaylist(1400))), 800)) : response('', 404),
      onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ?
        (added ? [{data: VTT, source: 'https://site.test/subs/de.vtt', label: 'Deutsch', language: 'de'}] : []) :
        undefined,
    });
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(300);
    added = true;
    await bg.wait(1500);
    expect(opens()[0]).toMatchObject({url: EPISODE, subtitles: [{label: 'Deutsch', srt: SRT}]});
  });

  it('sends the stream with the subtitles it had when asking the frames again fails', async () => {
    let asked = 0;
    await allowlistedPage({
      fetch: (url) => url === EPISODE ?
        new Promise((resolve) => setTimeout(() => resolve(response(hlsPlaylist(1400))), 800)) : response('', 404),
      onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ?
        (++asked === 1 ? [{data: VTT, source: 'https://site.test/subs/de.vtt', label: 'Deutsch', language: 'de'}] : [null]) :
        undefined,
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(1800);
    expect(asked).toBe(2);
    expect(opens()).toHaveLength(1);
    expect(opens()[0]).toMatchObject({url: EPISODE, subtitles: [{label: 'Deutsch', srt: SRT}]});
  });

  it('sends a file the page took long to read: read on meanwhile, and handed over at the second look', async () => {
    let looks = 0;
    const slow = {source: 'https://site.test/subs/slow.vtt', label: 'Suomi', language: 'fi', chosen: true};
    await allowlistedPage({
      // The page's own player asks for it too: refused without the page's cookies.
      fetch: (url) => url === EPISODE ?
        new Promise((resolve) => setTimeout(() => resolve(response(hlsPlaylist(1400))), 1400)) : response('', 403),
      onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ?
        (++looks === 1 ? new Promise((resolve) => setTimeout(() => resolve([slow]), 900)) : [{...slow, data: VTT}]) : undefined,
    });
    await bg.request({tabId: 1, url: slow.source}, {responseHeaders: [{name: 'Content-Type', value: 'text/vtt'}]});
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(2500);
    expect(opens()).toHaveLength(1);
    expect(opens()[0].subtitles).toEqual([{label: 'Suomi', srt: SRT}]);
  });

  it('sends only what the page has for its video now, not what it had for the one before', async () => {
    const of = (n, count) => Array.from({length: count}, (_, i) => ({
      data: VTT.replace('Hello', `${n}.${i}`),
      source: `https://site.test/${n}/${i}.vtt`,
      label: `${n}.${i}`,
      language: '',
    }));
    let listed = of(1, 8);
    await allowlistedPage({
      onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ? listed : undefined,
      fetch: async (url) => response(url.endsWith('.vtt') ? VTT : ''),
    });
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(1500);
    await bg.request({tabId: 1, url: 'https://site.test/subs/seen.vtt'}, {timeStamp: Date.now() - 5000, responseHeaders: [{name: 'Content-Type', value: 'text/vtt'}]});
    await bg.navigated(1, `${PAGE}/2`);
    listed = of(2, 5);
    const {openInMpv} = await import('../../chrome/background/MpvMode.mjs');
    await Promise.all([openInMpv(1, 'https://cdn.test/v/episode-2.mp4'), bg.wait(3000)]);
    expect(opens().at(-1).subtitles.map((sub) => sub.label)).toEqual(['2.0', '2.1', '2.2', '2.3', '2.4']);
  });

  it('sends those read of a long list, and asks for none of the others', async () => {
    const fetched = [];
    await allowlistedPage({
      fetch: (url) => {
        fetched.push(url);
        return url === EPISODE ? response(hlsPlaylist(1400)) : response('', 404);
      },
      onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ? [
        {data: VTT, source: 'https://api.test/file/1', label: 'English 1', language: '', chosen: false},
        ...Array.from({length: 30}, (_, i) => ({source: `https://api.test/file/${i + 2}`, label: `Other ${i}`, language: '', chosen: false, unread: true})),
      ] : undefined,
    });
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(1800);
    expect(opens()[0].subtitles).toEqual([{label: 'English 1', srt: SRT}]);
    expect(fetched.filter((url) => url.startsWith('https://api.test/'))).toEqual([]);
  });

  it('sends a stream whose page has no subtitles as before', async () => {
    await allowlistedPage();
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(1000);
    expect(opens()).toHaveLength(1);
    expect(opens()[0].url).toBe(EPISODE);
    expect(opens()[0]).not.toHaveProperty('subtitles');
  });

  it('does not wait for a page that never tells its <track> elements', async () => {
    // A page busy with its own scripts: content.js does not answer. The stream goes after
    // CaptionScrapeWaitMs (1 s), with the subtitle file the page asked for.
    await allowlistedPage({onTabMessage: ({message}) => message.type === 'SCRAPE_CAPTIONS' ?
      new Promise(() => {}) : undefined});
    await bg.request({tabId: 1, url: SUB});
    await bg.request({tabId: 1, url: EPISODE});
    await bg.wait(500);
    expect(opens()).toHaveLength(0);
    await bg.wait(1000);
    expect(opens()[0]).toMatchObject({url: EPISODE, subtitles: [{label: 'episode-en', srt: SRT}]});
  });

  it('leaves the player\'s button its own choice: the tracks it shows, none included', async () => {
    const fetched = [];
    await allowlistedPage({
      options: {mpvMode: false},
      fetch: (url) => {
        fetched.push(url);
        return url === SUB ? response(VTT) : response('', 404);
      },
    });
    await bg.request({tabId: 1, url: SUB});
    fetched.length = 0;
    // None shown: none sent, and the page's are not read.
    await bg.message({type: 'MPV_OPEN', url: EPISODE, headers: [], subtitles: undefined}, {tabId: 1, url: 'moz-extension://bg-test/player/index.html'});
    expect(opens()).toHaveLength(1);
    expect(opens()[0]).not.toHaveProperty('subtitles');
    expect(fetched).not.toContain(SUB);
    // Its own: those, not the page's (another stream, so not a repeat click).
    const mine = [{label: 'Mine', srt: '1\n00:00:05,000 --> 00:00:06,000\nMine'}];
    await bg.message({type: 'MPV_OPEN', url: EPISODE + '?2', headers: [], subtitles: mine}, {tabId: 1, url: 'moz-extension://bg-test/player/index.html'});
    expect(opens()).toHaveLength(2);
    expect(opens()[1].subtitles).toEqual(mine);
    expect(fetched).not.toContain(SUB);
  });

  it.each([
    {incognito: true, privateTarget: true},
    {incognito: false, privateTarget: false},
    {incognito: undefined, privateTarget: true},
  ])('sends the button\'s stream as a private window\'s unless the tab says it is not (incognito: $incognito), the tab gone', async ({
    incognito,
    privateTarget,
  }) => {
    await allowlistedPage({options: {mpvMode: false}});
    const tab = {id: 1, url: PAGE, incognito};
    vi.spyOn(chrome.tabs, 'get').mockRejectedValue(new Error('No tab with id 1'));

    await bg.message({type: 'MPV_OPEN', url: EPISODE, headers: [], subtitles: [{label: 'English', srt: SRT}]}, {tab});

    expect(opens()).toHaveLength(1);
    expect(opens()[0].subtitles).toEqual([{label: 'English', srt: SRT}]);
    expect(new URL(opens()[0].target).hash.slice(1).split('&').includes('fs-private=1')).toBe(privateTarget);
  });
});
