import {describe, expect, it} from 'vitest';
import {loadContentScript} from './contentDom.mjs';

// Going on to the next episode in the page (content.js handlePlaylistNavigation): which link
// counts, and how it is followed. HTML matches target and rel keywords in any case, and a
// page's <base target> says where its links open.

/**
 * A page on site.example, its location.assign() and its links' clicks recorded.
 * @return {Object} The page, a way to add a link, and what was followed how.
 */
function episodePage() {
  const p = loadContentScript();
  const assigned = [];
  const clicked = [];
  p.window.location.assign = (url) => assigned.push(url);
  /**
   * A link in the page.
   * @param {string} href - Its address.
   * @param {string} text - What it says.
   * @param {Object<string, string>} [attributes] - target, rel...
   * @return {Object} The link.
   */
  const link = (href, text, attributes = {}) => {
    const a = p.document.createElement('a');
    a.href = href;
    a.textContent = text;
    for (const [name, value] of Object.entries(attributes)) a.setAttribute(name, value);
    a.click = () => clicked.push(href);
    p.document.body.appendChild(a);
    return a;
  };
  const base = (target) => {
    const b = p.document.createElement('base');
    b.setAttribute('target', target);
    p.document.head.appendChild(b);
  };
  const next = () => p.send({type: 'PLAYLIST_NAVIGATION', direction: 'next'});
  return {p, link, base, next, assigned, clicked};
}

describe('the episodes after and before mpv\'s, asked of a page that shows another', () => {
  const S = 'https://site.example/series/example-series';
  /** What the page at `here`, linking `hrefs`, says about the episode at `from`. */
  const ask = (here, hrefs, from) => {
    const {p, link} = episodePage();
    p.window.location.href = here;
    for (const href of hrefs) link(href, 'x');
    // What this page itself calls its next: never the answer for another episode.
    link('https://site.example/elsewhere', 'Next episode');
    return p.send({type: 'EPISODE_LINKS', from});
  };
  const season = (n, count) => Array.from({length: count}, (_, i) => `${S}/season-${n}/episode-${i + 1}`);

  it('are the ones its season list links', async () => {
    expect(await ask(`${S}/season-1/episode-9`, season(1, 12), `${S}/season-1/episode-4`))
        .toMatchObject({page: 'other', next: `${S}/season-1/episode-5`, previous: `${S}/season-1/episode-3`, seriesEnd: false});
  });

  it('can be the page itself, which need not link itself', async () => {
    const others = season(1, 12).filter((href) => !href.endsWith('-5'));
    expect(await ask(`${S}/season-1/episode-5`, others, `${S}/season-1/episode-4`))
        .toMatchObject({page: 'other', next: `${S}/season-1/episode-5`});
  });

  it('go over a season\'s end, and end with the series\' last episode, not with the page\'s', async () => {
    const seasons = [`${S}/season-1`, `${S}/season-2`];
    expect(await ask(`${S}/season-1/episode-3`, [...season(1, 12), ...seasons], `${S}/season-1/episode-12`))
        .toMatchObject({page: 'other', next: `${S}/season-2/episode-1`});
    expect(await ask(`${S}/season-1/episode-3`, season(1, 12), `${S}/season-1/episode-12`))
        .toMatchObject({page: 'other', next: null, previous: `${S}/season-1/episode-11`, seriesEnd: true});
    // The page is the next season's first, which nothing on it links.
    expect(await ask(`${S}/season-2/episode-1`, season(1, 12), `${S}/season-1/episode-12`))
        .toMatchObject({page: 'other', next: `${S}/season-2/episode-1`, seriesEnd: false});
    // mpv plays 11, the page is the last one, 12, and does not link itself.
    expect(await ask(`${S}/season-1/episode-12`, season(1, 11), `${S}/season-1/episode-11`))
        .toMatchObject({page: 'other', next: `${S}/season-1/episode-12`, seriesEnd: false});
  });

  it('are none on another series\' page', async () => {
    const other = 'https://site.example/series/other-series';
    expect(await ask(`${other}/season-1/episode-4`, [`${other}/season-1/episode-5`, `${other}/season-1/episode-3`],
        `${S}/season-1/episode-4`)).toMatchObject({page: 'other', next: null, previous: null, seriesEnd: false});
  });

  it('are the page\'s own on the same episode under another address', async () => {
    expect(await ask(`${S}/season-1/episode-04/hoster-2`, season(1, 12), `${S}/season-1/episode-4`))
        .toMatchObject({page: 'same'});
  });

  it('are not told by an address without numbers of a series', async () => {
    expect(await ask('https://site.example/watch/7', ['https://site.example/watch/6'], 'https://site.example/watch/5'))
        .toMatchObject({page: 'unknown'});
  });
});

describe('the next episode\'s link', () => {
  it('is followed by its address in this frame', async () => {
    const {link, next, assigned, clicked} = episodePage();
    link('https://site.example/watch/2', 'Next episode');
    expect(await next()).toBe('clicked');
    expect(assigned).toEqual(['https://site.example/watch/2']);
    expect(clicked).toEqual([]);
  });

  it('is not one into a new tab, in whatever case its target is written', async () => {
    const {link, next, assigned} = episodePage();
    link('https://site.example/ad', 'Next episode', {target: '_BLANK'});
    expect(await next()).toBe('no_button');
    expect(assigned).toEqual([]);
  });

  it('is no SVG link, whose href is no address', async () => {
    const {p, next, assigned} = episodePage();
    const a = p.document.createElement('a');
    a.href = {baseVal: '/watch/2', animVal: '/watch/2'};
    a.textContent = 'Next';
    p.document.body.appendChild(a);
    expect(await next()).toBe('no_button');
    expect(assigned).toEqual([]);
  });

  it('is none in an "Episode N" list that does not link this page', async () => {
    // The current episode shown as plain text: taken for the list's first, its neighbour
    // (episode 2) was followed from episode 12.
    const {p, next, assigned} = episodePage();
    const list = p.document.createElement('ul');
    p.document.body.appendChild(list);
    for (const n of [1, 2, 3]) {
      const item = p.document.createElement('li');
      const a = p.document.createElement('a');
      a.href = `https://site.example/watch/${n}`;
      a.textContent = `Episode ${n}`;
      item.appendChild(a);
      list.appendChild(item);
    }
    expect(await next()).toBe('no_button');
    expect(assigned).toEqual([]);
  });

  it('is found by rel="Next" as by rel="next"', async () => {
    const {link, next, assigned} = episodePage();
    link('https://site.example/list?p=2', 'Seite 2 von 9', {rel: 'Next'});
    expect(await next()).toBe('clicked');
    expect(assigned).toEqual(['https://site.example/list?p=2']);
  });

  it('keeps its click where the page\'s <base target> sends links to the whole tab', async () => {
    // A frame whose links open in the top page: its address in this frame would change only
    // the frame, and the page around it stayed.
    const {link, base, next, assigned, clicked} = episodePage();
    base('_top');
    link('https://site.example/watch/2', 'Next episode');
    expect(await next()).toBe('clicked');
    expect(assigned).toEqual([]);
    expect(clicked).toEqual(['https://site.example/watch/2']);
  });

  it('opens here where the page\'s <base target> would open a new tab', async () => {
    const {link, base, next, assigned, clicked} = episodePage();
    base('_blank');
    link('https://site.example/watch/2', 'Next episode');
    expect(await next()).toBe('clicked');
    expect(assigned).toEqual(['https://site.example/watch/2']);
    expect(clicked).toEqual([]);
  });

  it('keeps its own target over the page\'s <base target>', async () => {
    const {link, base, next, assigned} = episodePage();
    base('_top');
    link('https://site.example/watch/2', 'Next episode', {target: '_self'});
    expect(await next()).toBe('clicked');
    expect(assigned).toEqual(['https://site.example/watch/2']);
  });
});

// After a season's last episode the next stays in the series: its next season's first, or none.
describe('the next episode, within the series', () => {
  const SERIES = 'https://site.example/anime/stream/example-series';

  /**
   * A season's episode page as an anime site has it: the seasons, the season's episodes, and
   * other series after them (a "similar anime" list).
   * @param {number} season
   * @param {number} episode
   * @param {number} [seasons] - How many seasons the page links.
   * @return {Object} episodePage()'s page.
   */
  function seasonPage(season, episode, seasons = 3) {
    const page = episodePage();
    Object.assign(page.p.window.location, {
      href: `${SERIES}/staffel-${season}/episode-${episode}`,
      pathname: `/anime/stream/example-series/staffel-${season}/episode-${episode}`,
    });
    for (let s = 1; s <= seasons; s++) page.link(`${SERIES}/staffel-${s}`, `Staffel ${s}`);
    for (let e = 1; e <= 12; e++) page.link(`${SERIES}/staffel-${season}/episode-${e}`, String(e));
    page.link('https://site.example/anime/stream/another-series', 'ANOTHER SERIES');
    page.link('https://site.example/anime/stream/third-series', 'Third Series');
    return page;
  }

  it('goes on to the season\'s next episode', async () => {
    const {next, assigned} = seasonPage(3, 11);
    expect(await next()).toBe('clicked');
    expect(assigned).toEqual([`${SERIES}/staffel-3/episode-12`]);
  });

  it('goes on to the next season\'s first episode after a season\'s last', async () => {
    const {next, assigned} = seasonPage(2, 12);
    expect(await next()).toBe('clicked');
    expect(assigned).toEqual([`${SERIES}/staffel-3/episode-1`]);
  });

  it('clicks the next season\'s link it made outside the page, where the page sends links to the whole tab', async () => {
    // An <a> navigates out of the page too (HTML: only other elements cannot), with the
    // page's <base target>. Put in the page for the click, the page's own click listeners - a
    // hoster's ad script's - would have it, and so would FastStream's own.
    const page = seasonPage(2, 12);
    page.base('_top');
    const create = page.p.document.createElement.bind(page.p.document);
    const clicks = [];
    page.p.document.createElement = (tag) => {
      const el = create(tag);
      if (tag === 'a') el.click = () => clicks.push({href: el.href, inPage: el.isConnected});
      return el;
    };
    expect(await page.next()).toBe('clicked');
    expect(clicks).toEqual([{href: `${SERIES}/staffel-3/episode-1`, inPage: false}]);
  });

  it('stops after the last season\'s last episode, and never takes another series', async () => {
    const {next, assigned, clicked} = seasonPage(3, 12);
    expect(await next()).toBe('series_end');
    expect(assigned).toEqual([]);
    expect(clicked).toEqual([]);
  });

  it('does not take a "next episode" link of another series either', async () => {
    const {link, next, assigned} = seasonPage(3, 12);
    link('https://site.example/anime/stream/another-series/staffel-1/episode-1', 'Next episode');
    expect(await next()).toBe('series_end');
    expect(assigned).toEqual([]);
  });

  it('takes the next episode\'s link into a new tab, in this tab, not the next season (deepseek\'s review)', async () => {
    // Its address is the very next episode's: no ad's. Missed, autoplay went on to the next
    // season, past the rest of this one.
    const page = episodePage();
    Object.assign(page.p.window.location, {
      href: `${SERIES}/staffel-3/episode-5`,
      pathname: '/anime/stream/example-series/staffel-3/episode-5',
    });
    page.link(`${SERIES}/staffel-4`, 'Staffel 4');
    page.link(`${SERIES}/staffel-3/episode-4`, '4');
    page.link(`${SERIES}/staffel-3/episode-6`, '6', {target: '_blank'});
    expect(await page.next()).toBe('clicked');
    expect(page.assigned).toEqual([`${SERIES}/staffel-3/episode-6`]);
    expect(page.clicked).toEqual([]);
  });

  it('goes on past a gap in the season, not to the next season (glm\'s review)', async () => {
    // Episode 13 removed: the list has 1-12 and 14-20, and a season 4.
    const page = episodePage();
    Object.assign(page.p.window.location, {
      href: `${SERIES}/staffel-3/episode-12`,
      pathname: '/anime/stream/example-series/staffel-3/episode-12',
    });
    page.link(`${SERIES}/staffel-4`, 'Staffel 4');
    for (const e of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16]) page.link(`${SERIES}/staffel-3/episode-${e}`, String(e));
    expect(await page.next()).toBe('clicked');
    expect(page.assigned).toEqual([`${SERIES}/staffel-3/episode-14`]);
  });

  it('goes on to the next season\'s lowest episode where a site numbers on across seasons (glm\'s review)', async () => {
    const page = episodePage();
    Object.assign(page.p.window.location, {
      href: `${SERIES}/staffel-1/episode-12`,
      pathname: '/anime/stream/example-series/staffel-1/episode-12',
    });
    for (let e = 1; e <= 12; e++) page.link(`${SERIES}/staffel-1/episode-${e}`, String(e));
    page.link(`${SERIES}/staffel-2`, 'Staffel 2');
    page.link(`${SERIES}/staffel-2/episode-14`, '14');
    page.link(`${SERIES}/staffel-2/episode-13`, '13');
    expect(await page.next()).toBe('clicked');
    expect(page.assigned).toEqual([`${SERIES}/staffel-2/episode-13`]);
  });

  it('goes on to the next season\'s episode 1, not to a "continue watching" episode of it (glm\'s review)', async () => {
    const page = episodePage();
    Object.assign(page.p.window.location, {
      href: `${SERIES}/staffel-3/episode-12`,
      pathname: '/anime/stream/example-series/staffel-3/episode-12',
    });
    for (let e = 1; e <= 12; e++) page.link(`${SERIES}/staffel-3/episode-${e}`, String(e));
    page.link(`${SERIES}/staffel-4`, 'Staffel 4');
    page.link(`${SERIES}/staffel-4/episode-5`, 'Weiterschauen: Staffel 4, Folge 5');
    expect(await page.next()).toBe('clicked');
    expect(page.assigned).toEqual([`${SERIES}/staffel-4/episode-1`]);
  });

  it('presses no "next episode" button on a season\'s first episode either (deepseek\'s review)', async () => {
    // A season's first episode has no previous one to link: the season's other episodes (here
    // 5 and 6, after a gap) tell the page lists it, and the list, not the button, goes on.
    const page = episodePage();
    Object.assign(page.p.window.location, {
      href: `${SERIES}/staffel-3/episode-1`,
      pathname: '/anime/stream/example-series/staffel-3/episode-1',
    });
    page.link(`${SERIES}/staffel-3/episode-1`, '1');
    page.link(`${SERIES}/staffel-3/episode-5`, '5');
    page.link(`${SERIES}/staffel-3/episode-6`, '6');
    const button = page.p.document.createElement('button');
    button.textContent = 'Next episode';
    let pressed = false;
    button.click = () => {
      pressed = true;
    };
    page.p.document.body.appendChild(button);
    expect(await page.next()).toBe('clicked');
    expect(pressed).toBe(false);
    expect(page.assigned).toEqual([`${SERIES}/staffel-3/episode-5`]);
  });

  it('presses the "next episode" button where the page links one other episode only, no list (deepseek\'s third round)', async () => {
    const page = episodePage();
    Object.assign(page.p.window.location, {
      href: `${SERIES}/staffel-3/episode-1`,
      pathname: '/anime/stream/example-series/staffel-3/episode-1',
    });
    page.link(`${SERIES}/staffel-3/episode-5`, 'Latest: episode 5');
    const button = page.p.document.createElement('button');
    button.textContent = 'Next episode';
    let pressed = false;
    button.click = () => {
      pressed = true;
    };
    page.p.document.body.appendChild(button);
    expect(await page.next()).toBe('clicked');
    expect(pressed).toBe(true);
    expect(page.assigned).toEqual([]);
  });

  it('answers whether the user types in the page, for the next episode\'s keyboard', async () => {
    const p = episodePage().p;
    p.document.visibilityState = 'visible';
    expect(await p.send({type: 'PAGE_TYPING'})).toBe(false);
    const field = p.document.createElement('input');
    p.document.body.appendChild(field);
    p.document.activeElement = field;
    expect(await p.send({type: 'PAGE_TYPING'})).toBe(true);
    p.document.activeElement = p.document.body;
    p.document.visibilityState = 'hidden';
    expect(await p.send({type: 'PAGE_TYPING'})).toBe(true);
  });

  // Only a field document.activeElement named counted: typing in a web component's field
  // (activeElement is its host) or in a chat's iframe counted as not typing, and the next
  // episode's player took the keyboard mid-word.
  it('counts a field in a shadow root as typing', async () => {
    const p = episodePage().p;
    p.document.visibilityState = 'visible';
    const host = p.document.createElement('chat-box');
    p.document.body.appendChild(host);
    // Its closed root, as Firefox shows one to a content script.
    const root = p.document.createElement('div');
    root.nodeType = 11;
    root.host = host;
    root.parentNode = host;
    host.openOrClosedShadowRoot = root;
    const field = p.document.createElement('textarea');
    root.appendChild(field);
    root.activeElement = field;
    p.document.activeElement = host;
    expect(await p.send({type: 'PAGE_TYPING'})).toBe(true);
    // Nothing in it has the focus: the host itself is no field.
    root.activeElement = null;
    expect(await p.send({type: 'PAGE_TYPING'})).toBe(false);
  });

  it('counts an iframe as typing, unless it is the player\'s or holds it', async () => {
    const p = episodePage().p;
    p.document.visibilityState = 'visible';
    const iframe = (src) => {
      const el = p.document.createElement('iframe');
      el.src = src;
      p.document.body.appendChild(el);
      return el;
    };
    // A chat's or a comment box's, whose field this frame cannot see.
    p.document.activeElement = iframe('https://chat.example/room');
    expect(await p.send({type: 'PAGE_TYPING'})).toBe(true);
    // FastStream's player: the keyboard is the next episode's.
    p.document.activeElement = iframe('moz-extension://test/player/index.html#abc');
    expect(await p.send({type: 'PAGE_TYPING'})).toBe(false);
    // A hoster's embed the player plays in, which the background linked to this frame.
    const embed = iframe('https://embed.example/e/1');
    await p.send({type: 'FRAME_LINK_RECEIVER', key: 'embed-key', frameId: 7});
    p.postMessage('embed-key', embed.contentWindow);
    p.document.activeElement = embed;
    expect(await p.send({type: 'PAGE_TYPING'})).toBe(false);
  });

  it('does not press a "next episode" button on a series page its links tell all of (kimi\'s review)', async () => {
    const {p, next, clicked} = seasonPage(3, 12);
    const button = p.document.createElement('button');
    button.textContent = 'Next episode';
    let pressed = false;
    button.click = () => {
      pressed = true;
    };
    p.document.body.appendChild(button);
    expect(await next()).toBe('series_end');
    expect(pressed).toBe(false);
    expect(clicked).toEqual([]);
  });

  it('tells the player the series ended there, and not where it cannot read the page', async () => {
    const last = seasonPage(3, 12);
    expect(await last.p.send({type: 'PLAYLIST_POLL'})).toEqual({next: false, previous: true, seriesEnd: true});
    expect(await seasonPage(3, 11).p.send({type: 'PLAYLIST_POLL'})).toEqual({next: true, previous: true, seriesEnd: false});
    // An address with no season or episode in it: a page FastStream cannot read, no end.
    const unknown = episodePage();
    expect(await unknown.p.send({type: 'PLAYLIST_POLL'})).toEqual({next: false, previous: false, seriesEnd: false});
    expect(await unknown.next()).toBe('no_button');
  });
});

// MPV autoplay with the tab closed: the episode links read at the hand-off (EPISODE_LINKS) give the
// address handlePlaylistNavigation would follow.
describe('the episode links read for a tab closed later', () => {
  const links = (p) => p.send({type: 'EPISODE_LINKS'});

  it('are the next and the previous episode\'s addresses, and nothing is followed', async () => {
    const {p, link, assigned, clicked} = episodePage();
    link('https://site.example/watch/0', 'Previous episode');
    link('https://site.example/watch/2', 'Next episode');
    expect(await links(p)).toEqual({
      next: 'https://site.example/watch/2',
      previous: 'https://site.example/watch/0',
      hasNext: true,
      hasPrevious: true,
      seriesEnd: false,
    });
    expect(assigned).toEqual([]);
    expect(clicked).toEqual([]);
  });

  it('give no address for a link kept as a click, but say there is a next one', async () => {
    const {p, link, base} = episodePage();
    base('_top');
    link('https://site.example/watch/2', 'Next episode');
    expect(await links(p)).toEqual({next: null, previous: null, hasNext: true, hasPrevious: false, seriesEnd: false});
  });

  it('say there is none on a page without them', async () => {
    const {p} = episodePage();
    expect(await links(p)).toEqual({next: null, previous: null, hasNext: false, hasPrevious: false, seriesEnd: false});
  });
});

describe('the episode links read for a tab closed later, on another site', () => {
  it('give no address for a link off the page\'s own origin', async () => {
    // The background opens it in a tab nobody looks at. The link
    // finder already passes over another site's links (also one with rel=next); readEpisodeLinks
    // checks the origin once more, as that tab goes unseen.
    const {p, link, assigned} = episodePage();
    link('https://elsewhere.example/watch/2', 'Weiter', {rel: 'next'});
    expect(await p.send({type: 'EPISODE_LINKS'})).toEqual({
      next: null,
      previous: null,
      hasNext: false,
      hasPrevious: false,
      seriesEnd: false,
    });
    expect(assigned).toEqual([]);
  });
});
