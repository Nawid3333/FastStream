import vm from 'node:vm';
import {describe, expect, it} from 'vitest';
import pageQualitiesSource from '../../chrome/page-qualities.js?raw';

// chrome/page-qualities.js, a classic content script before content.js: the qualities a page's
// own player offers as separate files. Run here on stand-ins for the document and the page's
// objects; the e2e suites run it on real players.

const context = vm.createContext({URL});
vm.runInContext(pageQualitiesSource, context, {filename: 'chrome/page-qualities.js'});
const PageQualities = vm.runInContext('PageQualities', context);

const BASE = 'https://www.film-hoster.example/embed/100001/';

/**
 * An element with attributes and children, as much as the scanner reads.
 * @param {string} tag
 * @param {Object<string, string>} [attributes]
 * @param {Array<Object>} [children]
 * @param {string} [text]
 * @return {Object}
 */
function element(tag, attributes = {}, children = [], text = '') {
  return {
    tag,
    textContent: text,
    hasAttribute: (name) => name in attributes,
    getAttribute: (name) => (name in attributes ? attributes[name] : null),
    querySelectorAll: (selector) => children.filter((child) => child.tag === selector),
  };
}

/**
 * A document of videos and inline scripts, and of other elements by their selector.
 * @param {Array<Object>} videos
 * @param {Array<string>} [scripts] - Inline scripts' text.
 * @param {Object<string, Array<Object>>} [others] - Elements by the selector that finds them.
 * @return {Object}
 */
function documentOf(videos, scripts = [], others = {}) {
  return {
    querySelectorAll: (selector) => {
      if (selector === 'video') return videos;
      if (selector === 'script:not([src])') return scripts.map((text) => element('script', {}, [], text));
      return others[selector] || [];
    },
  };
}

// A hoster's page: four Playerjs set-ups, one per kind of device, each with the same file string.
const HOSTER_FILE = '[360p]https://www.film-hoster.example/get_file/9/0b57/100000/100001/100001_360p.mp4/,' +
  '[720p]https://www.film-hoster.example/get_file/9/64bf/100000/100001/100001_720p.mp4/,' +
  '[1080p]https://www.film-hoster.example/get_file/9/48f1/100000/100001/100001.mp4/';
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

describe('PageQualities.find', () => {
  it('reads a hoster\'s Playerjs file string, once', () => {
    const lists = PageQualities.find(documentOf([], [HOSTER_SCRIPT]), null, BASE);
    expect(lists).toHaveLength(1);
    expect(lists[0].map((q) => [q.label, q.height])).toEqual([['360p', 360], ['720p', 720], ['1080p', 1080]]);
    expect(lists[0][2].url).toBe('https://www.film-hoster.example/get_file/9/48f1/100000/100001/100001.mp4/');
  });

  it('reads a <source> list by the attribute each player uses', () => {
    const plyr = element('video', {}, [
      element('source', {src: '/v-576.mp4', size: '576'}),
      element('source', {src: '/v-1080.mp4', size: '1080'}),
    ]);
    const videojs = element('video', {}, [
      element('source', {src: 'https://cdn.example/a.mp4', label: 'SD', res: '480'}),
      element('source', {src: 'https://cdn.example/b.mp4', label: 'HD', res: '720'}),
    ]);
    const fluid = element('video', {}, [
      element('source', {src: 'low.mp4', title: '360p'}),
      element('source', {src: 'high.mp4', title: '1080p'}),
    ]);
    const lists = PageQualities.find(documentOf([plyr, videojs, fluid]), null, 'https://site.example/watch/1');
    expect(lists.map((list) => list.map((q) => `${q.label}=${q.height} ${q.url}`))).toEqual([
      ['576p=576 https://site.example/v-576.mp4', '1080p=1080 https://site.example/v-1080.mp4'],
      ['SD=480 https://cdn.example/a.mp4', 'HD=720 https://cdn.example/b.mp4'],
      ['360p=360 https://site.example/watch/low.mp4', '1080p=1080 https://site.example/watch/high.mp4'],
    ]);
  });

  it('takes no list from a video with one source, or sources without a quality', () => {
    const one = element('video', {}, [element('source', {src: 'a.mp4', label: '720p'})]);
    const formats = element('video', {}, [
      element('source', {src: 'a.webm', type: 'video/webm'}),
      element('source', {src: 'a.mp4', type: 'video/mp4'}),
    ]);
    expect(PageQualities.find(documentOf([one, formats]), null, BASE)).toEqual([]);
  });

  it('reads Artplayer\'s instances, JW Player\'s playlist item and a DPlayer in a page variable', () => {
    const page = {
      Artplayer: {instances: [{option: {quality: [
        {html: '<b>1080P</b>', url: 'https://a.example/1080.mp4', default: true},
        {html: '720P', url: 'https://a.example/720.mp4'},
      ]}}]},
      jwplayer: () => ({getPlaylistItem: () => ({sources: [
        {file: 'https://j.example/v_480.mp4', label: '480p'},
        {file: 'https://j.example/v_720.mp4', label: '720p'},
      ]})}),
      dp: {
        options: {
          video: {
            quality: [{name: 'HD', url: 'https://d.example/hd.mp4'}, {name: 'SD', url: 'https://d.example/sd.mp4'}],
          },
        },
        video: {tagName: 'VIDEO'},
      },
    };
    const lists = PageQualities.find(documentOf([]), page, BASE);
    expect(lists.map((list) => list.map((q) => `${q.label}=${q.height}`))).toEqual([
      ['1080P=1080', '720P=720'],
      ['480p=480', '720p=720'],
      ['HD=720', 'SD=480'],
    ]);
  });

  it('reads Video.js players\' labelled sources, OvenPlayer\'s instances and a DPlayer in any variable', () => {
    const page = {
      videojs: {getPlayers: () => ({
        v1: {currentSources: () => [
          {src: '/v/480.mp4', type: 'video/mp4', label: '480P'},
          {src: '/v/240.mp4', type: 'video/mp4', label: '240P', selected: true},
        ]},
        // Formats of one file: no quality.
        v2: {currentSources: () => [{src: '/v/a.webm', type: 'video/webm'}, {src: '/v/a.mp4', type: 'video/mp4'}]},
        disposed: null,
      })},
      OvenPlayer: {getPlayerList: () => [{getSources: () => [
        {file: '/o/360.mp4', label: '360p', type: 'mp4', index: 0},
        {file: '/o/720.mp4', label: '720p', type: 'mp4', index: 1},
      ]}]},
      filmPlayer: {
        options: {video: {quality: [{name: '1080P', url: '/d/1080.mp4'}, {name: '480P', url: '/d/480.mp4'}]}},
        video: {tagName: 'VIDEO'},
      },
      // The same shape without a video element: not a DPlayer.
      settings: {options: {video: {quality: [{name: '1P', url: '/x/1.mp4'}, {name: '2P', url: '/x/2.mp4'}]}}},
    };
    const lists = PageQualities.find(documentOf([]), page, 'https://site.example/watch/1');
    expect(lists.map((list) => list.map((q) => `${q.label}=${q.height} ${q.url}`))).toEqual([
      ['480P=480 https://site.example/v/480.mp4', '240P=240 https://site.example/v/240.mp4'],
      ['360p=360 https://site.example/o/360.mp4', '720p=720 https://site.example/o/720.mp4'],
      ['1080P=1080 https://site.example/d/1080.mp4', '480P=480 https://site.example/d/480.mp4'],
    ]);
  });

  it('runs no getter of the page\'s globals while looking for a DPlayer', () => {
    let read = false;
    const page = {
      get expensive() {
        read = true;
        return {options: {video: {quality: []}}};
      },
    };
    expect(PageQualities.find(documentOf([]), page, BASE)).toEqual([]);
    expect(read).toBe(false);
  });

  it('reads a Vidstack player\'s sized sources and xgplayer\'s definition menu', () => {
    const vidstack = {wrappedJSObject: {qualities: [
      {id: '720p', src: 'https://v.example/720.mp4', width: 1280, height: 720},
      {id: '360p', src: 'https://v.example/360.mp4', width: 640, height: 360},
    ]}};
    // An HLS stream's renditions: no file of their own.
    const hls = {wrappedJSObject: {qualities: [{id: 'hls-0', width: 1280, height: 720}, {id: 'hls-1', width: 640, height: 360}]}};
    const option = (url, definition, text) => element('li', {url, definition}, [], text);
    const xgMenu = {querySelectorAll: (selector) => (selector === 'li[url]' ?
      [option('/x/480.mp4', '480p', ' 480P '), option('/x/240.mp4', '240p', '')] : [])};
    const doc = documentOf([], [], {'media-player': [vidstack, hls], '.xgplayer-definition': [xgMenu]});
    const lists = PageQualities.find(doc, null, 'https://site.example/watch/1');
    expect(lists.map((list) => list.map((q) => `${q.label}=${q.height} ${q.url}`))).toEqual([
      ['720p=720 https://v.example/720.mp4', '360p=360 https://v.example/360.mp4'],
      ['480P=480 https://site.example/x/480.mp4', '240p=240 https://site.example/x/240.mp4'],
    ]);
  });

  it('leaves no tag in a label, however it is nested', () => {
    const page = {Artplayer: {instances: [{option: {quality: [
      {html: '<scr<b>ipt>720p', url: 'https://a.example/720.mp4'},
      {html: '1080<i>p</i>', url: 'https://a.example/1080.mp4'},
    ]}}]}};
    const [list] = PageQualities.find(documentOf([]), page, BASE);
    expect(list.map((q) => q.label)).toEqual(['720p', '1080p']);
    expect(list.some((q) => /[<>]/.test(q.label))).toBe(false);
  });

  it('survives page objects that throw or are not what they seem', () => {
    const page = {
      get Artplayer() {
        throw new Error('dead object');
      },
      jwplayer: () => {
        throw new Error('not set up');
      },
      player: {options: 'not an object'},
    };
    expect(PageQualities.find(documentOf([]), page, BASE)).toEqual([]);
  });

  it('keeps only http(s) files, each once, and no list of more than 12', () => {
    const many = Array.from({length: 13}, (_, i) => `[${200 + i * 10}p]https://x.example/${i}.mp4`).join(',');
    const script = `file:"[360p]https://x.example/a.mp4,[360p]https://x.example/a.mp4,[720p]javascript:alert(1)";
      other = {file:"${many}"};`;
    expect(PageQualities.find(documentOf([], [script]), null, BASE)).toEqual([]);
  });
});

describe('a page of very many <source> elements', () => {
  it('stops reading them once the list is too long for a quality menu', () => {
    // Each was compared with all before it, and only then was the
    // list found too long: 50,000 of them held the page's main thread for minutes.
    let made = 0;
    const CountingURL = class extends URL {
      constructor(...args) {
        super(...args);
        made++;
      }
    };
    const counting = vm.createContext({URL: CountingURL});
    vm.runInContext(pageQualitiesSource, counting, {filename: 'chrome/page-qualities.js'});
    const sources = Array.from({length: 5000}, (_, i) => element('source', {src: `/v/${i}.mp4`, label: `${i}p`}));
    const doc = documentOf([element('video', {}, sources)]);
    made = 0;
    expect(vm.runInContext('PageQualities', counting).find(doc, null, BASE)).toEqual([]);
    expect(made).toBeLessThan(50);
  });

  it('reads no more of them than a quality menu could hold', () => {
    let reads = 0;
    const sources = Array.from({length: 5000}, (_, i) => {
      const source = element('source', {src: `/v/${i}.mp4`, label: `${i}p`});
      const has = source.hasAttribute;
      source.hasAttribute = (name) => {
        reads++;
        return has(name);
      };
      return source;
    });
    expect(PageQualities.find(documentOf([element('video', {}, sources)]), null, BASE)).toEqual([]);
    expect(reads).toBeLessThan(200);
  });

  it('control: still takes a list of up to 12', () => {
    const sources = Array.from({length: 12}, (_, i) => element('source', {src: `/v/${i}.mp4`, label: `${(i + 1) * 100}p`}));
    expect(PageQualities.find(documentOf([element('video', {}, sources)]), null, BASE)[0]).toHaveLength(12);
  });
});

describe('PageQualities.parsePlayerjsFile', () => {
  it('takes the first of an entry\'s backups, and escaped slashes from JSON', () => {
    const list = PageQualities.parsePlayerjsFile('[480p]https://a.example/480.mp4 or https://b.example/480.mp4,' +
      '[720p]https://a.example/720.mp4', BASE);
    expect(list.map((q) => q.url)).toEqual(['https://a.example/480.mp4', 'https://a.example/720.mp4']);
    const doc = documentOf([], ['var o = {"file":"[480p]https:\\/\\/a.example\\/480.mp4,[720p]https:\\/\\/a.example\\/720.mp4"};']);
    expect(PageQualities.find(doc, null, BASE)[0].map((q) => q.url))
        .toEqual(['https://a.example/480.mp4', 'https://a.example/720.mp4']);
  });

  it('does not read an encoded file string', () => {
    expect(PageQualities.parsePlayerjsFile('#2aHR0cHM6Ly9hLmV4YW1wbGUvNzIwLm1wNA==', BASE)).toBe(null);
  });
});

describe('PageQualities.heightOf', () => {
  it('reads the labels players use', () => {
    const cases = {
      '1080p': 1080,
      '720': 720,
      'HD 720p': 720,
      '1080P60': 1080,
      'Full HD': 1080,
      'FHD': 1080,
      '4K': 2160,
      'UHD': 2160,
      'HD': 720,
      'SD': 480,
      '2160p': 2160,
      'Original': 0,
      '': 0,
      'Episode 12345': 0,
      // A size: its height, not its width.
      '1920x1080': 1080,
      '3840 × 2160': 2160,
      '1280X720 HD': 720,
      // A codec's number is no height: "H264 HD" read as 264.
      'H264 HD': 720,
      'H.264 720p': 720,
      'x264 1080p': 1080,
      'HEVC x265': 0,
      'AV1 480p': 480,
    };
    for (const [label, height] of Object.entries(cases)) {
      expect([label, PageQualities.heightOf(label)]).toEqual([label, height]);
    }
  });
});
