import vm from 'node:vm';
import {afterEach, describe, expect, it, vi} from 'vitest';
import pageObjectsSource from '../../chrome/page-objects.js?raw';
import pageSubtitlesSource from '../../chrome/page-subtitles.js?raw';

// chrome/page-subtitles.js, a classic content script before content.js: the subtitles a page's own player
// offers. Run here on stand-ins in the shape each library has them (its typings or source, the releases
// player-libraries.json pins; JW Player's from @types/jwplayer 8.31, Playerjs's from the setups sites use);
// player-subtitles.e2e.mjs runs it on the real ones.

// A look ends after 30 ms. Its clock stands still here, or a pause of the machine would end one early.
const clock = {now: () => 0};
const context = vm.createContext({URL, console, performance: clock});
vm.runInContext(pageObjectsSource, context, {filename: 'chrome/page-objects.js'});
vm.runInContext(pageSubtitlesSource, context, {filename: 'chrome/page-subtitles.js'});
const PageSubtitles = vm.runInContext('PageSubtitles', context);

const BASE = 'https://site.example/watch/1';

const realClock = () => vi.spyOn(clock, 'now').mockImplementation(() => performance.now());
afterEach(() => vi.restoreAllMocks());

/**
 * @param {() => void} run
 * @return {number} The milliseconds of the quickest of three runs: one alone may meet a pause of the machine.
 */
const quickest = (run) => Math.min(...Array.from({length: 3}, () => {
  const start = performance.now();
  run();
  return performance.now() - start;
}));

/**
 * A document of elements by the selector that finds them.
 * @param {Object<string, Array<Object>>} [elements]
 * @return {Object}
 */
const documentOf = (elements = {}) => ({
  querySelectorAll: (selector) => elements[selector] || [],
  querySelector: (selector) => elements[selector]?.[0] || null,
});
const scripts = (...texts) => ({'script:not([src])': texts.map((textContent) => ({textContent}))});
const cue = (startTime, endTime, text) => ({startTime, endTime, text});
const video = (textTracks = [], more = {}) => ({tagName: 'VIDEO', currentSrc: 'https://cdn.example/film.mp4', duration: 100, textTracks, ...more});

/**
 * @param {Object} [on]
 * @param {Object} [on.doc]
 * @param {Object} [on.page]
 * @param {Array<Object>} [on.videos]
 * @param {Array<Object>} [on.elements] - The page's <track> elements.
 * @param {Array<string>} [on.playing] - The streams the page asked for.
 * @return {{files: Array<Object>, texts: Array<Object>}}
 */
const find = ({doc = documentOf(), page = {}, videos = [video()], elements = [], playing}) => PageSubtitles.find(doc, page, BASE, videos, elements, {playing});

/** @param {Array<Object>} files @return {Array<Array<*>>} */
const rows = (files) => files.map(({url, label, language, chosen}) => [url, label, language, chosen]);

describe('PageSubtitles.find, the files a player lists', () => {
  it('JW Player: the playing item\'s captions, not its thumbnails and chapters', () => {
    const api = {
      getPlaylistItem: () => ({tracks: [
        {file: 'https://cdn.example/en.vtt', label: 'English', kind: 'captions', default: true},
        {file: '//cdn.example/de.srt', label: 'Deutsch', kind: 'captions'},
        {file: 'https://cdn.example/thumbs.vtt', kind: 'thumbnails'},
        {file: 'https://cdn.example/chapters.vtt', kind: 'chapters'},
      ]}),
      getCaptionsList: () => [{id: 'off', label: 'Off'}, {id: 'https://cdn.example/en.vtt', label: 'English'}, {id: '1', label: 'Deutsch'}],
      getCurrentCaptions: () => 2,
    };
    expect(rows(find({page: {jwplayer: () => api}}).files)).toEqual([
      ['https://cdn.example/en.vtt', 'English', '', false],
      ['https://cdn.example/de.srt', 'Deutsch', '', true],
    ]);
    // Off is an entry of its list as well.
    api.getCurrentCaptions = () => 0;
    expect(find({page: {jwplayer: () => api}}).files.some((file) => file.chosen)).toBe(false);
  });

  it('JW Player on another video of the page does not say which of this one\'s is shown', () => {
    const own = video([], {parentNode: {player: {tracks: [{file: '/own/en.vtt', label: 'English', kind: 'captions', default: true}]}}});
    const page = (contains) => ({jwplayer: () => ({
      getContainer: () => ({contains, querySelector: () => ({})}),
      getPlaylistItem: () => ({tracks: [{file: '/jw.vtt', label: 'Deutsch', kind: 'captions'}]}),
      getCaptionsList: () => [{label: 'Off'}, {label: 'Deutsch'}],
      getCurrentCaptions: () => 1,
    })});
    expect(find({page: page(() => false), videos: [own]}).files.map((file) => file.chosen)).toEqual([true]);
    expect(find({page: page((element) => element === own), videos: [own]}).files.map((file) => file.chosen)).toEqual([false]);
    // Nor its own as this one's.
    const files = (contains) => find({page: page(contains)}).files.map((file) => file.label);
    expect(files(() => false)).toEqual([]);
    expect(files(() => true)).toEqual(['Deutsch']);
  });

  it('Artplayer, OvenPlayer, DPlayer: only the one with the video, or without any', () => {
    const own = video();
    const container = (n) => ({contains: (element) => n === 2 && element === own, querySelector: () => ({})});
    const arts = [1, 2].map((n) => ({option: {subtitle: {url: `/art${n}.srt`, name: 'English'}}, template: {$container: container(n)}}));
    const ovens = [1, 2].map((n) => ({
      getContainerElement: () => container(n),
      getPlaylist: () => [{tracks: [{file: `/oven${n}.vtt`, label: 'English', kind: 'captions'}]}],
      getCurrentPlaylist: () => 0,
    }));
    const urls = (page, more) => find({page, videos: [own], ...more}).files.map((file) => new URL(file.url).pathname);
    expect(urls({Artplayer: Object.assign(class {}, {instances: arts})})).toEqual(['/art2.srt']);
    expect(urls({OvenPlayer: {getPlayerList: () => ovens}})).toEqual(['/oven2.vtt']);
    const menu = (n) => ({
      ...documentOf({
        '.dplayer-subtitles-item[data-subtitle]': [{textContent: 'English', getAttribute: () => `/dp${n}.vtt`}],
        'video': n === 3 ? [] : [{}],
      }),
      contains: container(n).contains,
    });
    const doc = documentOf({'.dplayer': [menu(1), menu(2)]});
    expect(urls({}, {doc})).toEqual(['/dp2.vtt']);
    // Out of the page, FastStream in its place.
    const taken = {...own, closest: (selector) => selector === '.dplayer' ? {...menu(2), contains: () => true} : null};
    expect(urls({}, {doc: documentOf({'.dplayer': [menu(1)]}), videos: [taken]})).toEqual(['/dp2.vtt']);
    // The video in none of them: theirs are other videos.
    expect(urls({Artplayer: Object.assign(class {}, {instances: arts.slice(0, 1)}), OvenPlayer: {getPlayerList: () => ovens.slice(0, 1)}},
        {doc: documentOf({'.dplayer': [menu(1)]})})).toEqual([]);
    expect(urls({}, {doc: documentOf({'.dplayer': [menu(3)]})})).toEqual(['/dp3.vtt']);
    // Nor by a variable of the page.
    const variables = (n) => ({
      art: arts[n - 1],
      dp: {container: container(n), options: {subtitle: {url: `/dp${n}.vtt`, name: 'English'}}},
      player: {root: container(n), config: {texttrack: [{url: `/xg${n}.vtt`, language: 'en', text: 'English'}]}},
    });
    expect(urls(variables(1))).toEqual([]);
    expect(urls(variables(2)).toSorted()).toEqual(['/art2.srt', '/dp2.vtt', '/xg2.vtt']);
  });

  it('Video.js: its remote text tracks, and the cues of one the page filled itself', () => {
    // Its tracks tell all but the address by getters.
    const track = (src, more, cues = null) => Object.defineProperties({...(src ? {src} : {}), cues_: cues || []},
        Object.fromEntries(Object.entries({...more, cues}).map(([key, value]) => [key, {get: () => value}])));
    const player = {remoteTextTracks_: {tracks_: [
      track('/subs/en.vtt', {label: 'English', language: 'en', kind: 'captions', mode: 'disabled'}),
      track('/thumbs.vtt', {label: '', language: '', kind: 'metadata', mode: 'hidden'}),
      track('', {label: 'Own', language: 'fr', kind: 'subtitles', mode: 'showing'}, [cue(1, 2, 'Bonjour')]),
    ]}};
    const found = find({videos: [video([], {parentNode: {player}})]});
    expect(rows(found.files)).toEqual([['https://site.example/subs/en.vtt', 'English', 'en', false]]);
    expect(found.texts).toMatchObject([{text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBonjour\n', label: 'Own', language: 'fr', chosen: true}]);
  });

  it('Artplayer: option.subtitle and the subtitle lists of its settings and controls, no quality\'s', () => {
    const art = {option: {
      subtitle: {url: '/subs/en.srt', type: 'srt', name: 'English'},
      settings: [{html: 'Subtitle', selector: [{html: 'Off'}, {html: '<b>English</b>', name: 'setting-1', url: '/subs/en.srt'}, {html: 'Deutsch', name: 'setting-2', url: '/subs/de.srt?v=2'}]}],
      controls: [{html: 'Quality', selector: [{html: '720p', url: '/720.mp4'}]}],
    }};
    expect(rows(find({page: {Artplayer: {instances: [art]}}}).files)).toEqual([
      ['https://site.example/subs/en.srt', 'English', '', true],
      ['https://site.example/subs/de.srt?v=2', 'Deutsch', '', false],
    ]);
  });

  it('OvenPlayer: the playing item\'s tracks', () => {
    const player = {
      getPlaylist: () => [{tracks: []}, {tracks: [
        {file: 'https://cdn.example/en.vtt', label: 'English', lang: 'en', kind: 'captions'},
        {file: 'https://cdn.example/ko.vtt', label: 'Korean', lang: 'ko', kind: 'captions'},
      ]}],
      getCurrentPlaylist: () => 1,
    };
    expect(rows(find({page: {OvenPlayer: {getPlayerList: () => [player]}}}).files)).toEqual([
      ['https://cdn.example/en.vtt', 'English', 'en', false],
      ['https://cdn.example/ko.vtt', 'Korean', 'ko', false],
    ]);
  });

  it('xgplayer: the texttrack list of one in a variable of the page, as an array or as its plugin\'s config', () => {
    const list = [{url: '/en.vtt', language: 'en', text: 'English', isDefault: true}, {src: '/zh.vtt', srclang: 'zh', label: '中文'}];
    for (const config of [{texttrack: list}, {textTrack: {list}}]) {
      expect(rows(find({page: {player: {config}}}).files)).toEqual([
        ['https://site.example/en.vtt', 'English', 'en', true],
        ['https://site.example/zh.vtt', '中文', 'zh', false],
      ]);
    }
  });

  it('DPlayer: its menu\'s items, and the one it plays, in a <track> of kind "metadata"', () => {
    const item = (url, textContent) => ({textContent, getAttribute: () => url});
    const inPlayer = (elements) => documentOf({'.dplayer': [documentOf(elements)]});
    const doc = inPlayer({
      '.dplayer-subtitles-item[data-subtitle]': [item('/en.vtt', ' English (en) '), item('/de.vtt', 'Deutsch (de)'), item('', 'off')],
      'track.dplayer-subtrack': [{src: 'https://site.example/de.vtt'}],
    });
    expect(rows(find({doc}).files)).toEqual([
      ['https://site.example/en.vtt', 'English (en)', '', false],
      ['https://site.example/de.vtt', 'Deutsch (de)', '', true],
    ]);
    // options.subtitle with one address has no menu.
    const single = inPlayer({'track.dplayer-subtrack': [{src: 'https://site.example/only.vtt'}]});
    expect(rows(find({doc: single}).files)).toEqual([['https://site.example/only.vtt', '', '', true]]);
  });

  it('Vidstack: a <media-player>\'s text tracks', () => {
    const textTracks = [
      {src: 'https://cdn.example/en.vtt', label: 'English', language: 'en-US', kind: 'subtitles', mode: 'showing'},
      {src: 'https://cdn.example/chapters.vtt', label: 'Chapters', language: 'en', kind: 'chapters', mode: 'hidden'},
    ];
    expect(rows(find({videos: [video([], {parentNode: {textTracks}})]}).files)).toEqual([['https://cdn.example/en.vtt', 'English', 'en-US', true]]);
  });

  it('Playerjs: the subtitle string of its setup, in a script or as JSON', () => {
    const urls = ['https://cdn.example/en.vtt', 'https://cdn.example/de.srt'];
    for (const script of [
      `new Playerjs({id:"player", file:"[720p]https://a.example/720.mp4", subtitle:"[English]${urls[0]} or https://b.example/en.vtt,[Deutsch]${urls[1]}"});`,
      `var config = {"id":"player","subtitle":"[English]${urls[0].replaceAll('/', '\\/')},[Deutsch]${urls[1].replaceAll('/', '\\/')}"};`,
    ]) {
      expect(rows(find({doc: documentOf(scripts(script))}).files)).toEqual([[urls[0], 'English', '', false], [urls[1], 'Deutsch', '', false]]);
    }
    expect(find({doc: documentOf(scripts(`subtitle: '/subs/film.vtt?t=1'`))}).files.map((file) => file.url)).toEqual(['https://site.example/subs/film.vtt?t=1']);
    // A page's words, not a list.
    for (const text of ['subtitle: "Subtitles"', 'subtitle: "[b]Hello, [i]you"', 'subtitle: "A story. In 3 parts"']) {
      expect(find({doc: documentOf(scripts(text))}).files, text).toEqual([]);
    }
  });

  it('Playerjs: of a playlist in a script, the episode that plays alone', () => {
    const episode = (n, name = `ep ${n}`) => `{title:"${n}", file:"https://cdn.example/v/${name}.mp4?t=${n}", subtitle:"[English]https://cdn.example/s/${n}.vtt"}`;
    const files = (script, playing) => find({doc: documentOf(scripts(script)), playing}).files.map((file) => file.url);
    const script = `new Playerjs({id:"player", file:[${episode(1)},${episode(2)},${episode(3)}]});`;
    for (const text of [script, script.replaceAll('/', '\\/')]) {
      expect(files(text, ['https://cdn.example/v/ep%202.mp4?t=9'])).toEqual(['https://cdn.example/s/2.vtt']);
    }
    // Told apart by the query alone, and written as the page's own files.
    const numbered = [1, 2].map((n) => `{"file":"[720p]/v/video.mp4?a=1\\u0026ep=${n}","subtitle":"/s/${n}.vtt"}`).join();
    expect(files(numbered, ['https://site.example/v/video.mp4?a=1&ep=2'])).toEqual(['https://site.example/s/2.vtt']);
    expect(files(`[${episode(1)},${episode(2)}]`.replaceAll('https://cdn.example/v/', ''), ['https://site.example/watch/ep%202.mp4']))
        .toEqual(['https://cdn.example/s/2.vtt']);
    // None names what plays: as before, whatever there is.
    expect(files(script, ['blob:https://site.example/1'])).toHaveLength(3);
  });

  it('Playerjs: keeps what it found when the time is over at a later script', () => {
    let now = 0;
    vi.spyOn(clock, 'now').mockImplementation(() => now);
    const later = {get textContent() {
      now = 1e6;
      return 'subtitle: "/s/late.vtt"';
    }};
    const doc = documentOf({'script:not([src])': [{textContent: 'subtitle: "/s/first.vtt"'}, later]});
    expect(find({doc}).files.map((file) => file.url)).toEqual(['https://site.example/s/first.vtt']);
  });

  it('Playerjs: passes over a bundle before the setup', () => {
    expect(find({doc: documentOf(scripts('x'.repeat(3e6), 'subtitle:"[English]/en.vtt"'))}).files).toHaveLength(1);
  });

  it('Playerjs: ends in time on a script that never ends', () => {
    realClock();
    for (const text of [`subtitle:"${'[x]'.repeat(3e6)}"`, `subtitle:"${'[x]y,'.repeat(1e6)}"`, 'subtitle:"[x]y,",'.repeat(5e5), `subtitle:${' '.repeat(5e6)}`]) {
      const doc = documentOf(scripts(text, text, text));
      expect(quickest(() => expect(find({doc}).files).toEqual([])), text.slice(0, 20)).toBeLessThan(100);
    }
  });

  it('lists each file once, only http(s) ones, at most 64, their labels as text', () => {
    const tracks = [
      {file: 'https://cdn.example/a.vtt', label: 'A <img src=x onerror=alert(1)> <scr<b>ipt>'},
      {file: 'https://cdn.example/a.vtt', label: 'again'},
      {file: 'javascript:alert(1)'},
      {file: 'moz-extension://f45ea7c1/player/index.html'},
      {file: 'file:///etc/passwd'},
      {file: 'data:text/vtt,WEBVTT'},
      {file: {toString: () => 'https://cdn.example/object.vtt'}},
      null,
      ...Array.from({length: 90}, (_, i) => ({file: `https://cdn.example/${i}.vtt`, label: 'x'.repeat(500), language: '"><b>'})),
    ];
    const {files} = find({page: {jwplayer: () => ({getPlaylistItem: () => ({tracks})})}});
    expect(files).toHaveLength(64);
    expect(files[0]).toMatchObject({url: 'https://cdn.example/a.vtt', label: 'A'});
    expect(files[1]).toMatchObject({url: 'https://cdn.example/0.vtt', label: 'x'.repeat(80), language: ''});
  });

  it('reads on when a page\'s object throws, answers nonsense or refuses to be listed', () => {
    const throwing = new Proxy({}, {
      get() {
        throw new Error('mine');
      },
      getOwnPropertyDescriptor() {
        throw new Error('mine');
      },
    });
    const good = {tracks: [{src: 'https://cdn.example/en.vtt', kind: 'subtitles', label: 'English'}]};
    const page = {
      Artplayer: {instances: throwing},
      jwplayer: () => {
        throw new Error('no player');
      },
      OvenPlayer: {getPlayerList: () => ({length: 1e12})},
      a: throwing,
      c: {kind: 'subtitles', cues: [cue({valueOf() {
        throw new Error('mine');
      }}, Symbol('end'), 'x')]},
      good,
      other: throwing,
    };
    expect(find({page}).files.map((file) => file.label)).toEqual(['English']);
    expect(find({page: throwing}).files).toEqual([]);
  });

  it('runs no getter of the page\'s window', () => {
    let ran = false;
    const page = Object.defineProperty({}, 'player', {enumerable: true, get() {
      ran = true;
      return null;
    }});
    find({page});
    expect(ran).toBe(false);
    // Nor of a list's places.
    const list = Object.defineProperty([{kind: 'subtitles', src: '/en.vtt', label: 'English'}], '1', {enumerable: true, get: () => ran = true});
    expect(find({page: {player: {list}}}).files).toHaveLength(1);
    expect(ran).toBe(false);
  });
});

// A page with a player of its own, in React: the list is in no library and on no element, only in the state of the
// component around the <video>. The shapes are those of React 19 and of a film page seen on 2026-12-25.
describe('PageSubtitles.find, the list a page\'s own components hold', () => {
  const LIST = [
    {id: 'en-0', display: 'English 1', file: 'https://dl.subtitles.example/en/download/src-api/file/1957'},
    {id: 'ar-2', display: 'Arabic 1', file: 'https://dl.subtitles.example/en/download/src-api/file/1958'},
  ];
  const LISTED = LIST.map(({display, file}) => [file, display, '', false]);
  const hooks = (...states) => states.reduceRight((next, memoizedState) => ({memoizedState, baseState: null, baseQueue: null, queue: null, next}), null);
  // Only a state can be changed, and has a queue for it.
  const useState = (memoizedState) => ({memoizedState, baseState: memoizedState, baseQueue: null, queue: {pending: null}, next: null});

  /**
   * A <video> in React components, the nearest first.
   * @param {...{props?: Object, hooks?: Array<*>, state?: Object, before?: Array<*>}} components - before: the hooks
   *   of its twin, the render before.
   * @return {Object}
   */
  function inReact(...components) {
    const root = {current: null};
    const top = {memoizedProps: null, memoizedState: {element: null}, stateNode: root, return: null, child: null};
    root.current = top;
    let parent = top;
    let old = top;
    for (const {props = {}, hooks: own = [], state, before} of components.toReversed()) {
      const fiber = {memoizedProps: props, memoizedState: state || hooks(...own), stateNode: null, return: parent, sibling: null, child: null, alternate: null};
      if (before) {
        fiber.alternate = {memoizedProps: {}, memoizedState: hooks(...before), alternate: fiber, return: old, sibling: null, child: null};
        old = fiber.alternate;
      } else {
        old = fiber;
      }
      parent.child = {memoizedProps: {}, memoizedState: null, return: parent, sibling: fiber, child: null, alternate: null};
      parent = fiber;
    }
    // An element keeps the fiber it was made with: the twin, after an odd number of renders.
    return video([], {currentSrc: 'blob:https://site.example/1', ['__reactFiber$x1']: old});
  }
  const listed = (components, more = {}) => rows(find({videos: [inReact(...components)], ...more}).files);

  it('is found in a hook\'s state, though no address names a type and nothing names the list', () => {
    expect(listed([{}, {hooks: [0, true, {status: 'success', data: LIST}]}, {props: {id: 1}}])).toEqual(LISTED);
  });

  it('is found in properties, a class\'s state, a context\'s value and what is handed to children', () => {
    const element = (props, key = null) => ({$$typeof: Symbol.for('react.element'), key, props});
    for (const component of [
      {props: {subtitles: LIST}},
      {state: {queue: [], subtitles: LIST}},
      {props: {value: {player: {subtitles: LIST}}, children: null}},
      {props: {children: [element({}), element({tracks: LIST})]}},
    ]) expect(listed([{}, component])).toEqual(LISTED);
  });

  it('is found in what a hook keeps computed, beside a video address that is not the one asked for', () => {
    const setup = {src: '/api/stream.m3u8', subtitles: LIST};
    // useMemo's [value, what it came from], and an effect's.
    expect(listed([{hooks: [{tag: 9, deps: [setup]}, [setup, [1]]]}])).toEqual(LISTED);
    expect(listed([{hooks: [[LIST, null]]}])).toEqual(LISTED);
    // A state of two files is no such pair.
    expect(listed([{hooks: [LIST]}])).toEqual(LISTED);
    expect(listed([{state: useState([null, LIST])}])).toEqual(LISTED);
  });

  it('is two lists when a component has two: the page\'s own and an API\'s', () => {
    const own = [{label: 'Deutsch', file: '/own/de.vtt'}];
    expect(listed([{hooks: [LIST, [own, [1]]]}])).toEqual([...LISTED, ['https://site.example/own/de.vtt', 'Deutsch', '', false]]);
  });

  it('is the nearest one', () => {
    const outer = [{label: 'Deutsch', file: '/other.vtt'}];
    expect(listed([{props: {tracks: LIST}}, {props: {tracks: outer}}])).toEqual(LISTED);
  });

  it('is not the film before\'s, which the twin of the render before still holds', () => {
    const before = [{label: 'Deutsch', file: '/before.vtt'}];
    expect(listed([{hooks: [{data: LIST}], before: [{data: before}]}, {hooks: [1], before: [0]}])).toEqual(LISTED);
    expect(listed([{hooks: [null], before: [{data: before}]}, {hooks: [1], before: [0]}])).toEqual([]);
  });

  const episode = (n, more) => ({title: `Episode ${n}`, subtitles: [{label: 'English', file: `/e${n}/en.vtt`}, {label: 'Deutsch', file: `/e${n}/de.vtt`}], ...more});
  const OF_2 = [['https://site.example/e2/en.vtt', 'English', '', false], ['https://site.example/e2/de.vtt', 'Deutsch', '', false]];

  it('is no other episode\'s: of a season only the list of the one that names what plays', () => {
    const season = [1, 2, 3].map((n) => episode(n, {sources: [{file: `https://cdn.example/e${n}/master.m3u8?token=1`}]}));
    const components = [{}, {props: {season}}];
    expect(listed(components, {playing: ['https://cdn.example/e2/master.m3u8?token=9']})).toEqual(OF_2);
    expect(listed(components, {playing: ['https://cdn.example/e9/master.m3u8']})).toEqual([]);
    expect(listed(components)).toEqual([]);
    // Past the files listed at most, counted without the other episodes'.
    const long = Array.from({length: 40}, (_, i) => episode(i + 1, {file: `https://cdn.example/${i + 1}.mp4`}));
    expect(listed([{props: {season: long}}], {playing: ['https://cdn.example/40.mp4']}).map(([url]) => url))
        .toEqual(['https://site.example/e40/en.vtt', 'https://site.example/e40/de.vtt']);
    // One entry with subtitles, of another video.
    expect(listed([{props: {season: [episode(1, {file: '/e1.mp4'}), {title: 'Episode 2', file: '/e2.mp4'}]}}])).toEqual([]);
  });

  it('is no other episode\'s where all have one file name, told apart by what is asked of it', () => {
    const season = [1, 2, 3].map((n) => episode(n, {file: `https://cdn.example/play?file=e.mp4&ep=${n}`, src: `https://cdn.example/watch.mp4?ep=${n}`}));
    const on = (url) => listed([{props: {season}}], {playing: [url]});
    expect(on('https://cdn.example/watch.mp4?ep=2#t=5')).toEqual(OF_2);
    // Nothing tells them apart by a token the page does not write.
    expect(on('https://cdn.example/watch.mp4?token=1')).toHaveLength(6);
  });

  it('is no other episode\'s cues, read by the page itself', () => {
    const cues = (n) => [{kind: 'subtitles', label: `Of ${n}`, language: 'en', cues: [cue(1, 90, `Episode ${n}`)]}];
    const season = [1, 2, 3].map((n) => ({title: `Episode ${n}`, file: `/e${n}.mp4`, tracks: cues(n)}));
    let ran = false;
    for (const name of ['$$typeof', 'key']) Object.defineProperty(season[0], name, {get: () => ran = true});
    const {texts} = find({videos: [inReact({props: {season}})], playing: ['https://site.example/e2.mp4']});
    expect(texts.map(({label}) => label)).toEqual(['Of 2']);
    expect(ran).toBe(false);
  });

  it('is no other episode\'s when none names its video, and none of those to come', () => {
    expect(listed([{props: {season: [episode(1), episode(2)]}}])).toEqual([]);
    // Kept by their ids.
    expect(listed([{props: {episodes: {e760517: episode(1), e760518: episode(2)}}}])).toEqual([]);
    for (const key of ['nextEpisode', 'upcoming', 'related', 'recommendations']) expect(listed([{props: {[key]: episode(3)}}]), key).toEqual([]);
    // The one in the component of the video itself.
    expect(listed([{props: {episode: episode(2)}}, {props: {season: [episode(1), episode(2)]}}])).toEqual(OF_2);
  });

  it('is no grid\'s: the films of a page, as data and as the components drawn from it', () => {
    const films = [1, 2, 3].map((n) => episode(n, {video: `/film${n}.mp4`}));
    const cards = films.map((film, i) => ({$$typeof: Symbol.for('react.element'), key: String(i), props: {film}}));
    expect(listed([{}, {props: {films, children: cards}}])).toEqual([]);
    expect(listed([{}, {props: {children: cards}}], {playing: ['https://site.example/film2.mp4']})).toEqual(OF_2);
  });

  it('is no other list with names and addresses', () => {
    for (const other of [
      // A page's links, its qualities, its languages to hear, its pictures, its cue files that are no subtitles.
      [{label: 'Subtitles', url: '/subtitles'}, {label: 'Home', url: '/'}],
      [{label: 'Best subtitles of 2026', href: '/news/subtitles/2026'}],
      [{title: 'Episode 12', url: '/show-12-eng-sub'}, {title: 'Episode 13', url: 'https://eng-sub.example/show-13'}],
      [{label: '1080p', file: 'https://cdn.example/1080/index.m3u8'}, {label: '720p', file: 'https://cdn.example/720'}],
      [{language: 'en', label: 'English', url: 'https://cdn.example/audio/1'}],
      [{label: 'English', src: 'https://subtitles.example/flags/1.png'}],
      [{label: 'Thumbnails', file: '/sprite/thumbs.vtt'}, {label: 'Chapters', file: '/c.vtt', kind: 'chapters'}],
      [{label: 'English', file: '/en.ass'}],
    ]) expect(listed([{props: {items: other}}]), JSON.stringify(other)).toEqual([]);
    expect(listed([{props: {previewThumbnails: {label: 'x', src: '/x.vtt'}}}])).toEqual([]);
    expect(listed([{props: {subs: [{name: 'A channel', url: '/channel/1'}]}}])).toEqual([]);
    // Every link of a site that has the word in its name.
    const page = [video([], {parentNode: {menu: [{title: 'Episode 12', url: '/watch/12'}]}})];
    expect(PageSubtitles.find(documentOf(), {}, 'https://best-subtitles.example/watch/11', page, []).files).toEqual([]);
  });

  it('ends in time, however much the page holds, and does not run in circles', () => {
    const circle = {label: 'x'};
    circle.self = {circle, bytes: new Uint8Array(5e6)};
    const deep = (n) => n ? Array.from({length: 40}, () => ({a: deep(n - 1), b: {n}})) : circle;
    const components = [{props: {store: deep(3)}}, {props: {circle}}];
    realClock();
    expect(quickest(() => expect(listed(components)).toEqual([]))).toBeLessThan(300);

    // The climb to the components counts as well: 300 of them with 300 hooks each, every one a list of 100.
    const many = Array.from({length: 299}, () => ({hooks: Array.from({length: 299}, () => Array.from({length: 100}, () => 'x'))}));
    const videos = [inReact(...many)];
    expect(quickest(() => find({videos}))).toBeLessThan(300);
  });
});

describe('PageSubtitles.find, cues the page has read itself', () => {
  const track = (cues, more = {}) => ({kind: 'subtitles', label: 'English', language: 'en', mode: 'showing', cues, ...more});

  it('gives them as a file\'s text, however the page got them', () => {
    const {texts, files} = find({videos: [video([track([cue(0.5, 2, 'One'), cue(3661.25, 3662, '<i>Two</i>\nlines')])])]});
    expect(files).toEqual([]);
    expect(texts).toEqual([{
      id: 'cues:0:en:English',
      text: 'WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nOne\n\n01:01:01.250 --> 01:01:02.000\n<i>Two</i>\nlines\n',
      label: 'English',
      language: 'en',
      chosen: true,
    }]);
  });

  it('leaves out other kinds, tracks without cues, and those of a <track> element, whose file is read', () => {
    const own = track([cue(1, 2, 'file')]);
    const tracks = [
      own,
      track(null, {mode: 'disabled'}),
      track([]),
      track([cue(1, 2, 'sprite.jpg#xywh=0,0,160,90')], {kind: 'metadata'}),
      track([cue(1, 2, 'Part one')], {kind: 'chapters'}),
    ];
    expect(find({videos: [video(tracks)], elements: [{track: own}]}).texts).toEqual([]);
  });

  it('leaves out cues that came with a stream\'s pieces, which reach only as far as the page loaded', () => {
    const stream = {currentSrc: 'blob:https://site.example/0b6f'};
    const partly = track([cue(1, 2, 'a'), cue(20, 30, 'b')]);
    const whole = track([cue(4, 6, 'a'), cue(88, 90, 'b')]);
    expect(find({videos: [video([partly], stream)]}).texts).toEqual([]);
    expect(find({videos: [video([whole], stream)]}).texts).toHaveLength(1);
    // A live stream, and one whose length is not known yet.
    for (const duration of [Infinity, NaN]) {
      expect(find({videos: [video([whole], {...stream, duration})]}).texts, String(duration)).toEqual([]);
    }
    // A plain file has no pieces.
    expect(find({videos: [video([partly])]}).texts).toHaveLength(1);
  });

  it('writes no cue a page could break the file with', () => {
    const cues = [
      cue(1, 2, 'a\r\n\r\n00:00:05.000 --> 00:00:06.000\nmade up'),
      cue(3, 2, 'ends before it starts'),
      cue(4, Infinity, 'never ends'),
      cue(NaN, 5, 'no start'),
      cue(6, 7, '  \n '),
      cue(7, 8, {text: 'no text'}),
    ];
    const text = PageSubtitles.textOf(track(cues));
    expect(text).toBe('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\na\n00:00:05.000 --&gt; 00:00:06.000\nmade up\n');
  });

  it('stops at its bounds: a track over 2 MB is none, and at most 16 tracks', () => {
    expect(PageSubtitles.textOf(track([cue(1, 2, 'x'.repeat(2 * 1024 * 1024 + 1))]))).toBe(null);
    expect(PageSubtitles.textOf(track({length: 1e9, 0: cue(1, 2, 'one')}))).toContain('one');
    expect(find({videos: [video(Array.from({length: 40}, () => track([cue(1, 2, 'x')])))]}).texts).toHaveLength(16);
    // Tracks read for nothing count too, tracks without cues do not.
    const [none, broken] = [track(null), track([cue(2, 1, 'x')])];
    const before = (one, length) => [...Array.from({length}, () => ({...one})), track([cue(1, 2, 'x')])];
    expect(find({videos: [video(before(none, 40))]}).texts).toHaveLength(1);
    expect(find({videos: [video(before(broken, 16))]}).texts).toEqual([]);
  });
});
