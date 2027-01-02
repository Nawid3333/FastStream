import * as fc from 'fast-check';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {keepMpvOnItsSite, websiteOf} from '../../chrome/background/MpvSite.mjs';
import {hlsPlaylist, loadBackground, response} from './backgroundHarness.mjs';

// Which pages a tab's MPV counts on (#1122), through the background's real listeners: the MPV Allowlist's on the
// pages it names, the user's on the website they turned it on for, in that tab.

const LISTED = 'https://series.test/';
const LISTED_EPISODE = 'https://series.test/show/1';
const LISTED_TOO = 'https://anime.test/';
const OTHER = 'https://movies.test/';
const OTHER_MOVIE = 'https://movies.test/movie/1';
const OTHER_HOST = 'https://www.movies.test/movie/2';
const THIRD = 'https://news.test/';
const STREAM = 'https://cdn.test/movie/master.m3u8';

const MPV_LIST = ['~series\\.(test|example) @movie', 'anime.test @anime'];
const EVERYWHERE = ['~^https?://'];

const OFF = {isOn: false, isMpv: false, mpvOnPlay: false};
const ON = {isOn: true, isMpv: false, mpvOnPlay: false};
const LIST_MPV = {isOn: true, isMpv: true, mpvOnPlay: false, regexMatched: true};
const OWN_MPV = {isOn: true, isMpv: true, mpvOnPlay: true};

let bg;

afterEach(() => {
  bg?.unload();
  bg = null;
  vi.restoreAllMocks();
});

const load = async (options = {}, session = undefined, tabs = [{id: 1, url: 'about:blank'}]) => {
  bg = await loadBackground({
    options: {mpvMode: true, mpvAllowlist: MPV_LIST, ...options},
    tabs,
    fetch: async () => response(hlsPlaylist(1400)),
    ...(session ? {session} : {}),
  });
};

const state = (tabId = 1) => bg.session[`tabState:${tabId}`];

/** The page asks for its film, and the user starts it. */
const playFilm = async (tabId) => {
  await bg.request({tabId, url: STREAM});
  await bg.wait(1000);
  await bg.message({type: 'MPV_USER_PLAY', src: 'blob:https://movies.test/1', video: {src: '', duration: 1400}}, {tabId, frameId: 0});
  await bg.wait(4000);
};

// What a page off the list gets, by the Auto-enable list.
describe.each([
  ['no Auto-enable list', {}, OFF],
  ['an Auto-enable list for every site', {autoEnableURLs: EVERYWHERE}, ON],
])('the MPV Allowlist\'s MPV, with %s', (_, options, elsewhere) => {
  it('ends when the same tab goes to a website off the list, and a film started there stays in the browser', async () => {
    await load(options);
    await bg.navigated(1, LISTED);
    expect(state()).toMatchObject(LIST_MPV);
    await bg.navigated(1, OTHER);
    expect(state()).toMatchObject(elsewhere);
    expect(bg.titles.get(1)).not.toContain('MPV');
    await bg.frameAdded(1, 0, OTHER, 'film');
    await playFilm(1);
    expect(bg.toMpv()).toEqual([]);
    expect(bg.sent('OPEN_PLAYER')).toHaveLength(elsewhere.isOn ? 1 : 0);
  });

  it('does not go along to a tab its page opens for a website off the list', async () => {
    await load(options);
    await bg.navigated(1, LISTED);
    await bg.opened({id: 2, openerTabId: 1});
    await bg.navigated(2, OTHER);
    expect(state(2)).toMatchObject(elsewhere);
    await bg.frameAdded(2, 0, OTHER, 'film');
    await playFilm(2);
    expect(bg.toMpv()).toEqual([]);
    expect(state(1)).toMatchObject(LIST_MPV);
  });

  it('is there in a tab its page opens for a listed page, whose first stream goes by itself', async () => {
    await load(options);
    await bg.navigated(1, LISTED);
    await bg.opened({id: 2, openerTabId: 1});
    await bg.navigated(2, LISTED_EPISODE);
    expect(state(2)).toMatchObject(LIST_MPV);
    await bg.frameAdded(2, 0, LISTED_EPISODE, 'episode');
    await bg.request({tabId: 2, url: STREAM});
    await bg.wait(1000);
    expect(bg.toMpv()).toEqual([STREAM]);
  });

  it('goes on from one listed website to another, and starts again on the way back from one off the list', async () => {
    await load(options);
    await bg.navigated(1, LISTED);
    await bg.navigated(1, LISTED_TOO);
    expect(state()).toMatchObject(LIST_MPV);
    await bg.navigated(1, OTHER);
    expect(state()).toMatchObject(elsewhere);
    await bg.navigated(1, LISTED_EPISODE);
    expect(state()).toMatchObject(LIST_MPV);
  });

  it('ends on a page of the same website that the list does not name', async () => {
    await load({...options, mpvAllowlist: ['https://series.test/show']});
    await bg.navigated(1, LISTED_EPISODE);
    expect(state()).toMatchObject(LIST_MPV);
    await bg.navigated(1, LISTED);
    expect(state()).toMatchObject(elsewhere);
    await bg.navigated(1, LISTED_EPISODE);
    expect(state()).toMatchObject(LIST_MPV);
  });

  it('still ends after Firefox unloaded the background', async () => {
    await load(options);
    await bg.navigated(1, LISTED);
    const session = bg.session;
    bg.unload();
    await load(options, session, [{id: 1, url: LISTED}]);
    await bg.opened({id: 2, openerTabId: 1});
    await bg.navigated(2, OTHER);
    await bg.navigated(1, OTHER);
    expect(state(1)).toMatchObject(elsewhere);
    expect(state(2)).toMatchObject(elsewhere);
  });
});

describe.each([
  ['no Auto-enable list', {}, OFF],
  ['an Auto-enable list for every site', {autoEnableURLs: EVERYWHERE}, ON],
])('MPV the user turned on, with %s', (_, options, elsewhere) => {
  /** The user's MPV on a page off the list. */
  const ownMpv = async () => {
    await load(options);
    await bg.navigated(1, OTHER);
    await bg.command('toggle_mpv', 1);
    expect(state()).toMatchObject(OWN_MPV);
  };

  it('stays on every page of its website, through a reload and an unloaded background', async () => {
    await ownMpv();
    await bg.tabChanged(1, {status: 'loading'});
    await bg.navigated(1, OTHER);
    await bg.navigated(1, OTHER_MOVIE);
    expect(state()).toMatchObject(OWN_MPV);
    // Another host of the same website.
    await bg.navigated(1, OTHER_HOST);
    expect(state()).toMatchObject(OWN_MPV);
    const session = bg.session;
    bg.unload();
    await load(options, session, [{id: 1, url: OTHER_HOST}]);
    await bg.navigated(1, OTHER);
    expect(state()).toMatchObject(OWN_MPV);
    await playFilm(1);
    expect(bg.toMpv()).toEqual([STREAM]);
  });

  it('ends on another website after Firefox unloaded the background as well', async () => {
    await ownMpv();
    const session = bg.session;
    bg.unload();
    await load(options, session, [{id: 1, url: OTHER}]);
    await bg.navigated(1, THIRD);
    expect(state()).toMatchObject(elsewhere);
  });

  it('ends when the tab goes to another website, and does not come back with the tab', async () => {
    await ownMpv();
    await bg.navigated(1, THIRD);
    expect(state()).toMatchObject(elsewhere);
    await bg.navigated(1, OTHER);
    expect(state()).toMatchObject(elsewhere);
  });

  it('goes along to a tab opened for a page of its website, not of another', async () => {
    await ownMpv();
    await bg.opened({id: 2, openerTabId: 1});
    await bg.navigated(2, OTHER_MOVIE);
    expect(state(2)).toMatchObject(OWN_MPV);
    await bg.opened({id: 3, openerTabId: 1});
    await bg.navigated(3, THIRD);
    expect(state(3)).toMatchObject(elsewhere);
    // The opened tab's MPV is for the same website.
    await bg.navigated(2, THIRD);
    expect(state(2)).toMatchObject(elsewhere);
  });

  it('armed in a blank tab, is for the first website opened there', async () => {
    await load(options);
    await bg.command('toggle_mpv', 1);
    await bg.navigated(1, OTHER);
    expect(state()).toMatchObject(OWN_MPV);
    await bg.navigated(1, 'about:blank');
    expect(state()).toMatchObject(OWN_MPV);
    await bg.navigated(1, THIRD);
    expect(state()).toMatchObject(elsewhere);
  });

  it('turned off and on again on a listed website, ends on a website off the list', async () => {
    await load(options);
    await bg.navigated(1, LISTED);
    for (const mode of [{isOn: false}, {isOn: true, isMpv: false}, {isOn: true, isMpv: true}]) {
      await bg.click(1);
      expect(state()).toMatchObject(mode);
    }
    await bg.opened({id: 2, openerTabId: 1});
    await bg.navigated(2, OTHER);
    expect(state(2)).toMatchObject(elsewhere);
    await bg.navigated(1, OTHER);
    expect(state()).toMatchObject(elsewhere);
  });

  it('turned on with the key on a listed website the user had turned it off on, stays the key\'s on its next page', async () => {
    await load(options);
    await bg.navigated(1, LISTED);
    await bg.command('toggle_mpv', 1);
    expect(state()).toMatchObject({isOn: false, isMpv: false});
    await bg.command('toggle_mpv', 1);
    await bg.navigated(1, LISTED_EPISODE);
    expect(state()).toMatchObject(OWN_MPV);
  });

  it('stays theirs across a part of its website the list names, and sends nothing by itself outside it', async () => {
    await load({...options, mpvAllowlist: ['https://series.test/show']});
    await bg.navigated(1, LISTED);
    await bg.command('toggle_mpv', 1);
    await bg.navigated(1, LISTED_EPISODE);
    expect(state()).toMatchObject({isOn: true, isMpv: true, mpvOnPlay: false, regexMatched: false});
    await bg.navigated(1, LISTED);
    expect(state()).toMatchObject(OWN_MPV);
    await bg.frameAdded(1, 0, LISTED, 'home');
    await bg.request({tabId: 1, url: STREAM});
    await bg.wait(1000);
    expect(bg.toMpv()).toEqual([]);
    // Back on the list, its automatic start counts again.
    await bg.navigated(1, LISTED_EPISODE);
    expect(state()).toMatchObject({isMpv: true, mpvOnPlay: false});
  });
});

describe('whatever the user does, a website off the list', () => {
  const PAGES = [LISTED, LISTED_EPISODE, LISTED_TOO, OTHER, OTHER_MOVIE, OTHER_HOST, THIRD, 'about:blank'];
  const action = fc.oneof(
      {weight: 5, arbitrary: fc.record({do: fc.constant('go'), tab: fc.nat(2), page: fc.constantFrom(...PAGES)})},
      {weight: 2, arbitrary: fc.record({do: fc.constantFrom('click', 'toggle_mpv', 'toggle_player'), tab: fc.nat(2)})},
      {weight: 2, arbitrary: fc.record({do: fc.constant('open'), tab: fc.nat(2), page: fc.constantFrom(...PAGES)})},
      {weight: 1, arbitrary: fc.constant({do: 'restart', tab: 0})},
  );
  const listed = (url) => url.startsWith(LISTED) || url.startsWith(LISTED_TOO);

  it('is in MPV only where the user turned it on, in that tab or the one that opened it', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(action, {minLength: 2, maxLength: 12}), async (everywhere, actions) => {
      const options = {autoEnableURLs: everywhere ? EVERYWHERE : []};
      await load(options);
      // By tab: its page, and the website the user turned MPV on for (undefined: not on; null: in a blank tab).
      const tabs = [{id: 1, url: 'about:blank', own: undefined}];
      for (const step of actions) {
        const tab = tabs[step.tab % tabs.length];
        const site = websiteOf(tab.url);
        if (step.do === 'go') {
          await bg.navigated(tab.id, step.page);
          tab.url = step.page;
        } else if (step.do === 'open') {
          const opened = {id: tabs.length + 1, url: step.page, own: tab.own};
          await bg.opened({id: opened.id, openerTabId: tab.id});
          await bg.navigated(opened.id, step.page);
          tabs.push(opened);
        } else if (step.do === 'restart') {
          const session = bg.session;
          bg.unload();
          await load(options, session, tabs.map(({id, url}) => ({id, url})));
        } else {
          // The toolbar on a blank tab opens the player's page instead.
          if (step.do !== 'toggle_mpv' && !site) continue;
          const was = !!state(tab.id)?.isMpv;
          if (step.do === 'click') await bg.click(tab.id);
          else await bg.command(step.do, tab.id);
          tab.own = state(tab.id).isMpv && !was ? site : undefined;
        }
        for (const one of tabs) {
          const now = websiteOf(one.url);
          if (one.own === null && now) one.own = now;
          if (now && one.own !== undefined && one.own !== now) one.own = undefined;
          if (!now || listed(one.url)) continue;
          expect(!!state(one.id)?.isMpv, `${one.url} in tab ${one.id}`).toBe(one.own === now);
        }
      }
      bg.unload();
    }), {numRuns: 150});
    bg = null;
  });
});

describe('websiteOf', () => {
  it.each([
    ['https://www.movies.test/a?b#c', 'movies.test'],
    ['http://m.movies.co.uk/', 'movies.co.uk'],
    ['https://one.github.io/', 'one.github.io'],
    ['http://127.0.0.1:8080/x', '127.0.0.1'],
    ['file:///video.html', 'file:'],
    ['about:newtab', null],
    ['', null],
    [undefined, null],
  ])('%s is %s', (url, website) => {
    expect(websiteOf(url)).toBe(website);
  });
});

it('leaves a tab alone that is not in MPV', () => {
  const tab = /** @type {*} */ ({isOn: true, isMpv: false, regexMatched: true, mpvMatched: true, url: OTHER});
  keepMpvOnItsSite(tab, false);
  expect(tab).toEqual({isOn: true, isMpv: false, regexMatched: true, mpvMatched: true, url: OTHER});
});
