import vm from 'node:vm';
import {describe, expect, it} from 'vitest';
import pageObjectsSource from '../../chrome/page-objects.js?raw';
import pageQualitiesSource from '../../chrome/page-qualities.js?raw';
import pageQualityControlSource from '../../chrome/page-quality-control.js?raw';
import pageWrittenQualitiesSource from '../../chrome/page-written-qualities.js?raw';

// chrome/page-written-qualities.js through PageQualities.find: the quality lists a page wrote out in its scripts and
// attributes, found by the file it plays. On stand-ins for the document; player-qualities.e2e.mjs runs it in Firefox.

const context = vm.createContext({URL, console});
for (const [file, source] of [
  ['page-objects.js', pageObjectsSource],
  ['page-qualities.js', pageQualitiesSource],
  ['page-written-qualities.js', pageWrittenQualitiesSource],
  ['page-quality-control.js', pageQualityControlSource],
]) {
  vm.runInContext(source, context, {filename: 'chrome/' + file});
}
const PageQualities = vm.runInContext('PageQualities', context);

const BASE = 'https://site.example/watch/1';

/**
 * An element with a parent, as much as the reader needs of one.
 * @param {string} tag
 * @param {Object<string, string>} [attributes]
 * @param {Array<Object>|string} [content] - Its children, or its text.
 * @return {Object}
 */
function element(tag, attributes = {}, content = '') {
  const children = Array.isArray(content) ? content : [];
  const el = {
    tagName: tag.toUpperCase(),
    parentElement: null,
    attributes,
    children,
    get textContent() {
      return children.length ? children.map((child) => child.textContent).join('') : typeof content === 'string' ? content : '';
    },
    hasAttribute: (name) => name in attributes,
    getAttribute: (name) => (name in attributes ? attributes[name] : null),
    getElementsByTagName: (name) => children.flatMap((child) =>
      [...(child.tagName === name.toUpperCase() ? [child] : []), ...child.getElementsByTagName(name)]),
  };
  for (const child of children) child.parentElement = el;
  return el;
}

/**
 * A document of inline scripts and a body: its XPath finds the attributes that hold a text.
 * @param {Array<string>} scripts
 * @param {Array<Object>} [body]
 * @return {Object}
 */
function page(scripts, body = []) {
  const all = (el) => [el, ...el.children.flatMap(all)];
  return {
    querySelectorAll: (selector) => (selector === 'script:not([src])' ? scripts.map((text) => element('script', {}, text)) : []),
    evaluate: (path) => {
      const text = /^\/\/@\*\[contains\(\., "([^"]*)"\)\]$/.exec(path)[1];
      const found = body.flatMap(all).flatMap((ownerElement) => Object.entries(ownerElement.attributes)
          .filter(([, value]) => value.includes(text)).map(([name, value]) => ({name, value, ownerElement})));
      return {snapshotLength: found.length, snapshotItem: (i) => found[i]};
    },
  };
}

const shown = (lists) => lists.map((list) => list.map((q) => `${q.label}=${q.height} ${q.url}`));
const read = (doc, ...played) => shown(PageQualities.find(doc, null, BASE, played));

// A hoster's page: four Playerjs set-ups, one per kind of device, each with the same file string.
const HOSTER = 'https://www.film-hoster.example/embed/100001/';
const HOSTER_FILES = ['0b57/100000/100001/100001_360p.mp4/', '64bf/100000/100001/100001_720p.mp4/', '48f1/100000/100001/100001.mp4/']
    .map((file) => 'https://www.film-hoster.example/get_file/9/' + file);
const HOSTER_FILE = `[360p]${HOSTER_FILES[0]},[720p]${HOSTER_FILES[1]},[1080p]${HOSTER_FILES[2]}`;
const HOSTER_SCRIPT = `
  if(isMobile.iOS()){
    var player = new Playerjs({ id: 'Video100001', subtitle: "",
      file:"${HOSTER_FILE}",
      default_quality: "360p", preroll: "//ads.example/vast or //ads2.example/vast" });
  } else {
    var player = new Playerjs({ id: 'Video100001', subtitle: "",
      file:"${HOSTER_FILE}",
      default_quality: "360p" });
  }`;

describe('lists in the page\'s scripts', () => {
  it('reads a hoster\'s Playerjs file string, once', () => {
    const lists = PageQualities.find(page([HOSTER_SCRIPT]), null, HOSTER, [HOSTER_FILES[0]]);
    expect(shown(lists)).toEqual([[`360p=360 ${HOSTER_FILES[0]}`, `720p=720 ${HOSTER_FILES[1]}`, `1080p=1080 ${HOSTER_FILES[2]}`]]);
  });

  it('finds a file by its name as the page wrote it, spaces and letters unescaped', () => {
    const script = `new Playerjs({file:"[360p]https://cdn.example/Der Käfer low.mp4,[720p]https://cdn.example/Der Käfer high.mp4"});`;
    expect(read(page([script]), 'https://cdn.example/Der%20K%C3%A4fer%20low.mp4')).toEqual([
      ['360p=360 https://cdn.example/Der%20K%C3%A4fer%20low.mp4', '720p=720 https://cdn.example/Der%20K%C3%A4fer%20high.mp4'],
    ]);
  });

  it('finds a file by its name as a script escapes it, and by its path when the name is short', () => {
    const escaped = String.raw`new Playerjs({file:"[360p]https://cdn.example/K\u00e4fer 1.mp4,[720p]https://cdn.example/K\u00e4fer 2.mp4"});`;
    expect(read(page([escaped]), 'https://cdn.example/K%C3%A4fer%201.mp4')).toEqual([
      ['360p=360 https://cdn.example/K%C3%A4fer%201.mp4', '720p=720 https://cdn.example/K%C3%A4fer%202.mp4'],
    ]);
    const short = '[360p]https://cdn.example/v/1,[720p]https://cdn.example/v/2';
    const list = [['360p=360 https://cdn.example/v/1', '720p=720 https://cdn.example/v/2']];
    expect(read(page([`new Playerjs({file:"${short}"});`]), 'https://cdn.example/v/1')).toEqual(list);
    expect(read(page([JSON.stringify({file: short}).replaceAll('/', String.raw`\/`)]), 'https://cdn.example/v/1')).toEqual(list);
  });

  it('reads a string of files with the other quotes in it', () => {
    const script = `var movie = "[360p]https://h.example/it's 360.mp4,[720p]https://h.example/it's 720.mp4";`;
    expect(read(page([script]), 'https://h.example/it\'s%20360.mp4')).toEqual([
      ['360p=360 https://h.example/it\'s%20360.mp4', '720p=720 https://h.example/it\'s%20720.mp4'],
    ]);
    const escaped = String.raw`var movie = '[360p]https://h.example/it\'s 360.mp4,[720p]https://h.example/it\'s 720.mp4';`;
    expect(read(page([escaped]), 'https://h.example/it\'s%20360.mp4')).toEqual([
      ['360p=360 https://h.example/it\'s%20360.mp4', '720p=720 https://h.example/it\'s%20720.mp4'],
    ]);
  });

  it('reads it in JSON that is a string itself, its slashes escaped or not', () => {
    const json = JSON.stringify({file: '[360p]https://h.example/360.mp4,[720p]https://h.example/720.mp4'});
    for (const text of [json, json.replaceAll('/', String.raw`\/`)]) {
      expect(read(page([`JSON.parse(${JSON.stringify(text)})`]), 'https://h.example/360.mp4')).toEqual([
        ['360p=360 https://h.example/360.mp4', '720p=720 https://h.example/720.mp4'],
      ]);
    }
  });

  it('reads a DPlayer in a const, set up as its docs do', () => {
    const script = `
      const dp = new DPlayer({
          container: document.getElementById('dplayer'),
          video: {
              quality: [
                  {
                      name: '1080P',
                      url: '/v/demo_1080.mp4',
                      type: 'normal',
                  },
                  {
                      name: '480P',
                      url: '/v/demo_480.mp4',
                      type: 'normal',
                  },
              ],
              defaultQuality: 1,
              pic: 'demo.png',
          },
      });`;
    expect(read(page([script]), 'https://site.example/v/demo_480.mp4')).toEqual([
      ['1080P=1080 https://site.example/v/demo_1080.mp4', '480P=480 https://site.example/v/demo_480.mp4'],
    ]);
    // Not asked about a file of it: no list.
    expect(read(page([script]), 'https://site.example/v/other.mp4')).toEqual([]);
    expect(read(page([script]))).toEqual([]);
  });

  it('reads the resolution switcher\'s sources, xgplayer\'s definitions and Artplayer\'s qualities, whatever holds them', () => {
    const switcher = `videojs('v', {plugins: {videoJsResolutionSwitcher: {default: 'low'}}}, function() {
      this.updateSrc([
        {src: 'https://m.example/oceans.mp4?SD', type: 'video/mp4', label: 'SD', res: 360},
        {src: 'https://m.example/oceans.mp4?HD', type: 'video/mp4', label: 'HD', res: 720}
      ])
    })`;
    expect(read(page([switcher]), 'https://m.example/oceans.mp4?SD')).toEqual([
      ['SD=480 https://m.example/oceans.mp4?SD', 'HD=720 https://m.example/oceans.mp4?HD'],
    ]);
    const xgplayer = `definition: {defaultDefinition: "360p", list: [
      {definition: "480p", url: "https://x.example/480.mp4", text: "480P", bitrate: 900000},
      {definition: "360p", url: "https://x.example/360.mp4", text: "360P", bitrate: 500000}]}`;
    expect(read(page([xgplayer]), 'https://x.example/360.mp4')).toEqual([
      ['480p=480 https://x.example/480.mp4', '360p=360 https://x.example/360.mp4'],
    ]);
    const artplayer = `art.quality=[{default:!0,html:"720P",url:"https://a.example/720.m3u8"},{html:"480P",url:"https://a.example/480.m3u8"}];`;
    expect(read(page([artplayer]), 'https://a.example/720.m3u8')).toEqual([
      ['720P=720 https://a.example/720.m3u8', '480P=480 https://a.example/480.m3u8'],
    ]);
  });

  it('reads a page\'s saved state: escaped addresses, a map of qualities, null for one it lacks', () => {
    const state = JSON.stringify({props: {video: {title: 'A video', files: [
      {quality: '1080p', src: 'https://c.example/1.mp4?a=1&b=2', size: 10},
      {quality: '720p', src: 'https://c.example/2.mp4?a=1&b=2', size: 5},
    ]}}}).replaceAll('/', '\\/').replaceAll('&', '\\u0026');
    expect(read(page([state]), 'https://c.example/2.mp4?a=1&b=2')).toEqual([
      ['1080p=1080 https://c.example/1.mp4?a=1&b=2', '720p=720 https://c.example/2.mp4?a=1&b=2'],
    ]);
    const map = `window.files = {"1080p": null, "720p": "https://c.example/720.mp4", 480: 'https://c.example/480.mp4', "poster": "/p.jpg"};`;
    expect(read(page([map]), 'https://c.example/480.mp4')).toEqual([
      ['720p=720 https://c.example/720.mp4', '480p=480 https://c.example/480.mp4'],
    ]);
  });

  it('reads Playerjs\'s string of files in a variable of its own', () => {
    const script = `var movie = "[360p]https://h.example/360.mp4,[720p]https://h.example/720.mp4 or https://b.example/720.mp4";
      new Playerjs({id: "player", file: movie, subtitle: "[English]https://h.example/en.vtt,[Deutsch]https://h.example/de.vtt"});`;
    expect(read(page([script]), 'https://h.example/360.mp4')).toEqual([
      ['360p=360 https://h.example/360.mp4', '720p=720 https://h.example/720.mp4'],
    ]);
  });

  it('reads Playerjs\'s string in JSON, its slashes escaped', () => {
    const script = 'var o = {"file":"[480p]https:\\/\\/a.example\\/480.mp4,[720p]https:\\/\\/a.example\\/720.mp4"};';
    expect(read(page([script]), 'https://a.example/720.mp4')).toEqual([
      ['480p=480 https://a.example/480.mp4', '720p=720 https://a.example/720.mp4'],
    ]);
  });

  it('finds the list by the address the file was redirected from, and by one with a start time', () => {
    const script = `sources: [{file: "/get/360.mp4", label: "360p"}, {file: "/get/720.mp4#t=0.1", label: "720p"}]`;
    const list = ['360p=360 https://site.example/get/360.mp4', '720p=720 https://site.example/get/720.mp4'];
    expect(read(page([script]), 'https://cdn.example/remote.php?t=1', 'https://site.example/get/360.mp4')).toEqual([list]);
    expect(read(page([script]), 'https://site.example/get/720.mp4#t=0.1')).toEqual([list]);
  });

  it('takes no list of different videos for one video\'s qualities', () => {
    const played = 'https://f.example/a.mp4';
    for (const script of [
      // Films with a quality each: their titles, posters, pages or lengths differ.
      `[{title: "Film A", file: "https://f.example/a.mp4", quality: "720p"}, {title: "Film B", file: "https://f.example/b.mp4", quality: "1080p"}]`,
      `[{file: "https://f.example/a.mp4", quality: "720p", poster: "/a.jpg"}, {file: "https://f.example/b.mp4", quality: "1080p", poster: "/b.jpg"}]`,
      `[{file: "https://f.example/a.mp4", quality: "720p", duration: 5400}, {file: "https://f.example/b.mp4", quality: "1080p", duration: 7200}]`,
      `[{file: "https://f.example/a.mp4", quality: "720p", page: "/film/a"}, {file: "https://f.example/b.mp4", quality: "1080p", page: "/film/b"}]`,
      // Episodes, their number no height.
      `[{title: "Episode 720", file: "https://f.example/a.mp4"}, {title: "Episode 721", file: "https://f.example/b.mp4"}]`,
      `[{title: "1", file: "https://f.example/a.mp4"}, {title: "2", file: "https://f.example/b.mp4"}]`,
      // Mirrors and formats: the same quality twice.
      `[{file: "https://f.example/a.mp4", label: "720p"}, {file: "https://f.example/b.mp4", label: "720p"}]`,
      // Two objects that are not beside each other.
      `a = {file: "https://f.example/a.mp4", label: "720p"}; b = {file: "https://f.example/b.mp4", label: "1080p"};`,
    ]) {
      expect([script, read(page([script]), played)]).toEqual([script, []]);
    }
    // What is the same for all of them, or a backup beside each, is no difference.
    const same = `[{file: "https://f.example/a.mp4", quality: "720p", title: "Film A", backup: "https://g.example/a.mp4"},
      {file: "https://f.example/b.mp4", quality: "1080p", title: "Film A", backup: "https://g.example/b.mp4"}]`;
    expect(read(page([same]), played)).toHaveLength(1);
  });

  it('takes no list it cannot read whole: the entry left out may be the best', () => {
    const rest = `{label: "480p", file: "https://f.example/480.mp4"}, {label: "360p", file: "https://f.example/360.mp4"}`;
    for (const best of [
      `{label: "1080p", file: files.hd}`,
      `{label: "1080p", file: "https://f.example/" + id}`,
      `{label: {en: "1080p"}, file: "https://f.example/1080.mp4"}`,
      `best`,
      `{...best}`,
    ]) {
      for (const script of [`[${best}, ${rest}]`, `[${rest}, ${best}]`]) {
        expect([script, read(page([script]), 'https://f.example/360.mp4')]).toEqual([script, []]);
      }
    }
    expect(read(page([`{"1080p": files.hd, "480p": "/480.mp4", "360p": "/360.mp4"}`]), 'https://site.example/360.mp4')).toEqual([]);
    // One the page says it does not have.
    expect(read(page([`[{label: "1080p", file: null}, ${rest},]`]), 'https://f.example/360.mp4')).toHaveLength(1);
  });

  it('keeps to http(s) files, and to the length of a quality menu', () => {
    const entry = (i, url = `https://f.example/${i}.mp4`) => `{file: "${url}", label: "${200 + i * 10}p"}`;
    const many = `[${Array.from({length: 13}, (_, i) => entry(i)).join(',')}]`;
    expect(read(page([many]), 'https://f.example/0.mp4')).toEqual([]);
    const planted = `[${entry(0)}, ${entry(1, 'javascript:alert(1)')}, ${entry(2, 'file:///C:/a.mp4')}]`;
    expect(read(page([planted]), 'https://f.example/0.mp4')).toEqual([]);
  });

  it('stays quick on a script made to be slow', () => {
    const played = 'https://f.example/a.mp4';
    const slow = [
      `a.mp4 ${'{'.repeat(200000)}`,
      `a.mp4 ${'{a: "'.repeat(50000)}`,
      `a.mp4 {${' '.repeat(4000)}}${'{x:' .repeat(20000)}`,
      `a.mp4 ${`{"a":${' '.repeat(3000)}'}`.repeat(300)}`,
      `a.mp4 "[720p]${'x'.repeat(200000)}`,
      `a.mp4 ${'"[720p]'.repeat(50000)}`,
      `a.mp4 ${'"[720p]\\'.repeat(50000)}`,
      `a.mp4 ${'\\"[720p]abcdefgh'.repeat(30000)}`,
      `a.mp4 "[720p]${'\\"'.repeat(100000)}`,
      `a.mp4 ${'\\'.repeat(200000)}`,
    ];
    const start = performance.now();
    for (const script of slow) expect(read(page([script]), played)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('lists in the page\'s attributes', () => {
  it('reads a menu of the page\'s own, whatever attribute names its files', () => {
    const buttons = element('div', {class: 'player'}, [
      element('video', {src: '/v/480.mp4'}),
      element('ul', {class: 'q'}, [480, 720, 1080].map((h) => element('li', {}, [
        element('button', {'data-stream-file': `/v/${h}.mp4`}, ` ${h}p `),
      ]))),
    ]);
    const list = [480, 720, 1080].map((h) => `${h}p=${h} https://site.example/v/${h}.mp4`);
    expect(read(page([], [buttons]), 'https://site.example/v/480.mp4')).toEqual([list]);
    const select = element('select', {}, [480, 720, 1080].map((h) => element('option', {value: `/v/${h}.mp4`}, `${h}p`)));
    expect(read(page([], [select]), 'https://site.example/v/480.mp4')).toEqual([list]);
    // An icon alone: its attribute says which.
    const icons = element('div', {}, [480, 720, 1080].map((h) => element('i', {'data-url': `/v/${h}.mp4`, 'data-quality': String(h)})));
    expect(read(page([], [icons]), 'https://site.example/v/480.mp4')).toEqual([list]);
    // xgplayer's own menu: its entries carry their fields as attributes.
    const xgplayer = element('ul', {class: 'icon-list'}, [480, 720, 1080].map((h) =>
      element('li', {class: 'option-item', url: `/v/${h}.mp4`, definition: `${h}p`}, `${h}p`)));
    expect(read(page([], [xgplayer]), 'https://site.example/v/480.mp4')).toEqual([list]);
  });

  it('reads a player\'s settings in an attribute', () => {
    const setup = JSON.stringify({controls: true, sources: [
      {src: '/v/480.mp4', type: 'video/mp4', label: '480p'},
      {src: '/v/720.mp4', type: 'video/mp4', label: '720p'},
    ]});
    expect(read(page([], [element('video', {'data-setup': setup})]), 'https://site.example/v/720.mp4')).toEqual([
      ['480p=480 https://site.example/v/480.mp4', '720p=720 https://site.example/v/720.mp4'],
    ]);
  });

  it('takes no gallery of other videos for a menu', () => {
    const gallery = (entries) => element('div', {}, entries.map(([file, text, quality]) =>
      element('div', {'data-video': file, ...(quality ? {'data-quality': quality} : {})}, text)));
    for (const body of [
      gallery([['/v/a.mp4', 'Film A 720p'], ['/v/b.mp4', 'Film B 1080p']]),
      gallery([['/v/a.mp4', 'Film A', '720'], ['/v/b.mp4', 'Film B', '1080']]),
      gallery([['/v/a.mp4', '720p'], ['/v/b.mp4', '720p']]),
      gallery([['/v/a.mp4', '1'], ['/v/b.mp4', '2']]),
    ]) {
      expect(read(page([], [body]), 'https://site.example/v/a.mp4')).toEqual([]);
    }
  });

  it('keeps the page\'s other lists when these cannot be read', () => {
    const doc = page([]);
    doc.evaluate = () => {
      throw new Error('no XPath here');
    };
    const quality = [360, 720].map((h) => ({html: `${h}p`, url: `https://h.example/${h}.mp4`}));
    expect(PageQualities.find(doc, {Artplayer: {instances: [{option: {quality}}]}}, BASE, [quality[0].url])).toHaveLength(1);
  });
});
