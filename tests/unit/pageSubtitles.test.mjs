import vm from 'node:vm';
import {describe, expect, it} from 'vitest';
import pageObjectsSource from '../../chrome/page-objects.js?raw';
import pageSubtitlesSource from '../../chrome/page-subtitles.js?raw';

// chrome/page-subtitles.js, a classic content script before content.js: the subtitles a page's own player
// offers. Run here on stand-ins in the shape each library has them (its typings or source, the releases
// player-libraries.json pins; JW Player's from @types/jwplayer 8.31, Playerjs's from the setups sites use);
// player-subtitles.e2e.mjs runs it on the real ones.

const context = vm.createContext({URL, console});
vm.runInContext(pageObjectsSource, context, {filename: 'chrome/page-objects.js'});
vm.runInContext(pageSubtitlesSource, context, {filename: 'chrome/page-subtitles.js'});
const PageSubtitles = vm.runInContext('PageSubtitles', context);

const BASE = 'https://site.example/watch/1';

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
 * @return {{files: Array<Object>, texts: Array<Object>}}
 */
const find = ({doc = documentOf(), page = null, videos = [video()], elements = []}) => PageSubtitles.find(doc, page, BASE, videos, elements);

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

  it('Video.js: its remote text tracks, and the cues of one the page filled itself', () => {
    const tracks = {
      length: 3,
      0: {src: '/subs/en.vtt', label: 'English', language: 'en', kind: 'captions', mode: 'disabled', cues: null},
      1: {src: '/thumbs.vtt', label: '', language: '', kind: 'metadata', mode: 'hidden'},
      2: {label: 'Own', language: 'fr', kind: 'subtitles', mode: 'showing', cues: {length: 1, 0: cue(1, 2, 'Bonjour')}},
    };
    const found = find({page: {videojs: Object.assign(() => {}, {getPlayers: () => ({v: {remoteTextTracks: () => tracks}, gone: null})})}});
    expect(rows(found.files)).toEqual([['https://site.example/subs/en.vtt', 'English', 'en', false]]);
    expect(found.texts).toMatchObject([{text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBonjour\n', label: 'Own', language: 'fr', chosen: true}]);
  });

  it('Artplayer: option.subtitle and the subtitle lists of its settings and controls, no quality\'s', () => {
    const art = {option: {
      subtitle: {url: '/subs/en.srt', type: 'srt', name: 'English'},
      settings: [{html: 'Subtitle', selector: [{html: 'Off'}, {html: '<b>English</b>', url: '/subs/en.srt'}, {html: 'Deutsch', url: '/subs/de.srt?v=2'}]}],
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
      getCaptionList: () => [{file: 'https://cdn.example/ko.vtt'}],
      getCurrentCaption: () => 0,
    };
    expect(rows(find({page: {OvenPlayer: {getPlayerList: () => [player]}}}).files)).toEqual([
      ['https://cdn.example/en.vtt', 'English', 'en', false],
      ['https://cdn.example/ko.vtt', 'Korean', 'ko', true],
    ]);
  });

  it('xgplayer: the texttrack list of one in a variable of the page, as an array or as its plugin\'s config', () => {
    const list = [{url: '/en.vtt', language: 'en', text: 'English', isDefault: true}, {src: '/zh.vtt', srclang: 'zh', label: '中文'}];
    const expected = [['https://site.example/en.vtt', 'English', 'en', true], ['https://site.example/zh.vtt', '中文', 'zh', false]];
    for (const config of [{texttrack: list}, {textTrack: {list}}]) {
      expect(rows(find({page: {player: {config, media: {tagName: 'VIDEO'}}}}).files)).toEqual(expected);
    }
    // Another object with such a field is no player.
    expect(find({page: {settings: {config: {texttrack: list}}}}).files).toEqual([]);
  });

  it('DPlayer: its menu\'s items, and the one it plays, in a <track> of kind "metadata"', () => {
    const item = (url, textContent) => ({textContent, getAttribute: () => url});
    const doc = documentOf({
      '.dplayer-subtitles-item[data-subtitle]': [item('/en.vtt', ' English (en) '), item('/de.vtt', 'Deutsch (de)'), item('', 'off')],
      'track.dplayer-subtrack': [{src: 'https://site.example/de.vtt'}],
    });
    expect(rows(find({doc}).files)).toEqual([
      ['https://site.example/en.vtt', 'English (en)', '', false],
      ['https://site.example/de.vtt', 'Deutsch (de)', '', true],
    ]);
    // options.subtitle with one address has no menu.
    const single = documentOf({'track.dplayer-subtrack': [{src: 'https://site.example/only.vtt'}]});
    expect(rows(find({doc: single}).files)).toEqual([['https://site.example/only.vtt', '', '', true]]);
  });

  it('Vidstack: a <media-player>\'s text tracks', () => {
    const textTracks = [
      {src: 'https://cdn.example/en.vtt', label: 'English', language: 'en-US', kind: 'subtitles', mode: 'showing'},
      {src: 'https://cdn.example/chapters.vtt', label: 'Chapters', language: 'en', kind: 'chapters', mode: 'hidden'},
    ];
    // Where a custom element keeps its properties, seen from a content script.
    const doc = documentOf({'media-player': [{wrappedJSObject: {textTracks}}]});
    expect(rows(find({doc}).files)).toEqual([['https://cdn.example/en.vtt', 'English', 'en-US', true]]);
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
    const good = {remoteTextTracks: () => [{src: 'https://cdn.example/en.vtt', kind: 'subtitles', label: 'English'}]};
    const page = {
      Artplayer: {instances: throwing},
      jwplayer: () => {
        throw new Error('no player');
      },
      OvenPlayer: {getPlayerList: () => ({length: 1e12})},
      videojs: {getPlayers: () => ({
        a: throwing,
        c: {remoteTextTracks: () => [{kind: 'subtitles', cues: [cue({valueOf() {
          throw new Error('mine');
        }}, Symbol('end'), 'x')]}]},
        b: good,
      })},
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
    const [none, broken, good] = [track(null), track([cue(2, 1, 'x')]), track([cue(1, 2, 'x')])];
    expect(find({videos: [video([...Array(40).fill(none), good])]}).texts).toHaveLength(1);
    expect(find({videos: [video([...Array(16).fill(broken), good])]}).texts).toEqual([]);
  });
});
