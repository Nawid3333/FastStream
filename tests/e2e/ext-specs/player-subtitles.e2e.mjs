// The web player libraries that keep their subtitles somewhere of their own: FastStream's subtitle menu lists what
// the page's player offers (chrome/page-subtitles.js), though the page asks for one file at most, at an address that
// names no type. mpv gets the same tracks (backgroundMpvSubtitles.test.mjs reads its play message).
//
// Each library's npm release at the version tests/e2e/live-specs/player-libraries.json pins, as in
// player-qualities.e2e.mjs: an update that moves its subtitles fails here on its pull request.
//
// SUBTITLE_PLAYERS narrows a run to some pages ("artplayer,own").

import http from 'node:http';

import {browser, expect} from '@wdio/globals';

import {setOptions} from '../extension-page.mjs';
import {NPM_FILE_TYPES, PLAYER_LIBRARIES, checkLibraryFiles, npmPackage, playerLibraryFile} from '../npmPackages.mjs';
import {EXTENSION_ID} from '../wdio.extension.conf.mjs';

const PORT = 41872;
const SITE = `http://127.0.0.1:${PORT}`;
const TEXTS = {en: 'Hello from the page', de: 'Hallo von der Seite'};
const vtt = (language) => `WEBVTT\n\n00:00:00.500 --> 00:00:04.000\n${TEXTS[language]}\n`;
const LABELS = ['Deutsch', 'English'];

const doc = (head, body) => `<!doctype html><html><head><meta charset="utf-8"><title>A video site</title>
${head}</head><body style="margin: 0"><h1>A video</h1>
${body}</body></html>`;
const BOX = '<div id="v" style="width: 800px; height: 450px"></div>';
const VIDEO = 'id="v" muted autoplay playsinline controls preload="auto" width="800" height="450"';
const file = () => globalThis.__EXT_FIXTURE_MP4__;
const TRACKS = `<track kind="subtitles" src="/subs/en" srclang="en" label="English">
  <track kind="subtitles" src="/subs/de" srclang="de" label="Deutsch">`;
const videojs = (script) => doc('<link rel="stylesheet" href="/npm/video.js/dist/video-js.min.css">',
    `<video ${VIDEO} class="video-js" src="${file()}"></video>
    <script src="/npm/video.js/dist/video.min.js"></script>
    <script>
      const player = videojs('v', {muted: true, autoplay: 'muted'});
      const addSubtitles = () => {
        player.addRemoteTextTrack({kind: 'captions', src: '/subs/en', srclang: 'en', label: 'English'}, false);
        player.addRemoteTextTrack({kind: 'captions', src: '/subs/de', srclang: 'de', label: 'Deutsch'}, false);
      };
      ${script}
    </script>`);
/**
 * A page's own player in React: its list is only in the state of a component around the video. The other episodes
 * have theirs further out.
 * @param {string} list - Where it gets it.
 * @return {string}
 */
const inReact = (list) => doc('', `<div id="root"></div>
    <script type="module">
      const modules = {};
      for (const [name, file] of [['react', '/npm/react/cjs/react.production.js'], ['scheduler', '/npm/scheduler/cjs/scheduler.production.js'],
        ['react-dom', '/npm/react-dom/cjs/react-dom.production.js'], ['react-dom/client', '/npm/react-dom/cjs/react-dom-client.production.js']]) {
        const module = modules[name] = {exports: {}};
        new Function('module', 'exports', 'require', await (await fetch(file)).text())(module, module.exports, (needed) => modules[needed].exports);
      }
      const {createElement, useEffect, useState} = modules.react.exports;
      const season = [1, 2].map((n) => ({title: 'Episode ' + n, subtitles: [{label: 'English', url: '/other/' + n + '.vtt'}]}));
      function Player() {
        const [answer, setAnswer] = useState({status: 'pending'});
        useEffect(() => {
          fetch('${list}').then((response) => response.json()).then((data) => setAnswer({status: 'success', data}));
        }, []);
        return createElement('div', {style: {width: 800, height: 450}},
            createElement('video', {src: '${file()}', muted: true, autoPlay: true, playsInline: true, controls: true, width: 800, height: 450}),
            createElement('button', null, answer.status));
      }
      function App() {
        const [episodes] = useState(season);
        return createElement('main', null, createElement(Player), episodes.map((episode) => createElement('p', {key: episode.title}, episode.title)));
      }
      modules['react-dom/client'].exports.createRoot(document.getElementById('root')).render(createElement(App));
    </script>`);

/**
 * Each page: the packages it loads from /npm/, and the page as the library's docs set subtitles up.
 * @type {Object<string, {packages: string[], page: function(): string, labels?: string[]}>}
 */
const PAGES = {
  videojs: {packages: ['video.js'], page: () => videojs('addSubtitles();')},
  // The page gets its list after the video, as from an API.
  late: {packages: ['video.js'], page: () => videojs('setTimeout(addSubtitles, 5000);')},
  artplayer: {
    packages: ['artplayer'],
    page: () => doc('', `${BOX}
      <script src="/npm/artplayer/dist/artplayer.js"></script>
      <script>
        new Artplayer({container: '#v', url: '${file()}', muted: true, autoplay: true, setting: true,
          subtitle: {url: '/subs/en.vtt', type: 'vtt', name: 'English'},
          settings: [{html: 'Subtitle', selector: [{html: 'English', url: '/subs/en.vtt', default: true}, {html: 'Deutsch', url: '/subs/de.vtt'}],
            onSelect: (item) => item.html}]});
      </script>`),
  },
  dplayer: {
    packages: ['dplayer'],
    page: () => doc('', `${BOX}
      <script src="/npm/dplayer/dist/DPlayer.min.js"></script>
      <script>
        const dp = new DPlayer({container: document.getElementById('v'), autoplay: true, video: {url: '${file()}'},
          subtitle: {type: 'webvtt', defaultSubtitle: 'en',
            url: [{url: '/subs/en', lang: 'en', name: 'English'}, {url: '/subs/de', lang: 'de', name: 'Deutsch'}]}});
        dp.video.muted = true;
        dp.play();
      </script>`),
    // Its menu's own words.
    labels: ['Deutsch (de)', 'English (en)'],
  },
  xgplayer: {
    packages: ['xgplayer'],
    page: () => doc('<link rel="stylesheet" href="/npm/xgplayer/dist/index.min.css">', `${BOX}
      <script src="/npm/xgplayer/dist/index.min.js"></script>
      <script>
        var player = new Player({id: 'v', url: '${file()}', width: 800, height: 450, autoplay: true, autoplayMuted: true,
          texttrack: {list: [{url: '/subs/en', language: 'en', text: 'English', isDefault: true}, {url: '/subs/de', language: 'de', text: 'Deutsch'}]}});
      </script>`),
  },
  ovenplayer: {
    packages: ['ovenplayer'],
    page: () => doc('', `${BOX}
      <script src="/npm/ovenplayer/dist/ovenplayer.js"></script>
      <script>
        OvenPlayer.create('v', {autoStart: true, mute: true, playlist: [{sources: [{type: 'mp4', file: '${file()}'}],
          tracks: [{kind: 'captions', file: '/subs/en', label: 'English', lang: 'en'}, {kind: 'captions', file: '/subs/de', label: 'Deutsch', lang: 'de'}]}]});
      </script>`),
  },
  vidstack: {
    packages: ['vidstack'],
    page: () => doc('', `<media-player autoplay muted style="width: 800px; height: 450px">
        <media-provider></media-provider>
      </media-player>
      <script type="module">
        import '/npm/vidstack/cdn/vidstack.js';
        const player = document.querySelector('media-player');
        player.src = {src: '${file()}', type: 'video/mp4'};
        player.textTracks.add({kind: 'subtitles', src: '/subs/en', label: 'English', language: 'en'});
        player.textTracks.add({kind: 'subtitles', src: '/subs/de', label: 'Deutsch', language: 'de'});
      </script>`),
  },
  // These keep their subtitles in <track> elements.
  plyr: {
    packages: ['plyr'],
    page: () => doc('<link rel="stylesheet" href="/npm/plyr/dist/plyr.css">', `<div style="width: 800px">
      <video ${VIDEO} src="${file()}">${TRACKS}</video></div>
      <script src="/npm/plyr/dist/plyr.min.js"></script>
      <script>new Plyr('#v', {muted: true, autoplay: true, captions: {active: true, language: 'de'}});</script>`),
  },
  mediaelement: {
    packages: ['mediaelement'],
    page: () => doc('<link rel="stylesheet" href="/npm/mediaelement/build/mediaelementplayer.css">', `<video ${VIDEO} src="${file()}">${TRACKS}</video>
      <script src="/npm/mediaelement/build/mediaelement-and-player.min.js"></script>
      <script>new MediaElementPlayer('v', {features: ['playpause', 'progress', 'tracks'], success: (media) => media.play()});</script>`),
  },
  openplayerjs: {
    packages: ['openplayerjs'],
    page: () => doc('<link rel="stylesheet" href="/npm/openplayerjs/dist/openplayer.min.css">',
        `<video ${VIDEO} class="op-player__media" src="${file()}">${TRACKS}</video>
      <script src="/npm/openplayerjs/dist/openplayer.min.js"></script>
      <script>new OpenPlayerJS('v', {controls: {layers: {left: ['play'], middle: ['progress'], right: ['captions']}}}).init();</script>`),
  },
  clappr: {
    packages: ['@clappr/player'],
    page: () => doc('', `${BOX}
      <script src="/npm/@clappr/player/dist/clappr.min.js"></script>
      <script>
        new Clappr.Player({parentId: '#v', source: '${file()}', mimeType: 'video/mp4', autoPlay: true, mute: true, width: 800, height: 450,
          playback: {externalTracks: [{lang: 'en', label: 'English', src: '/subs/en', kind: 'subtitles'}, {lang: 'de', label: 'Deutsch', src: '/subs/de', kind: 'subtitles'}]}});
      </script>`),
  },
  react: {packages: ['react', 'react-dom', 'scheduler'], page: () => inReact('/api/list')},
  // Playerjs has no npm release: its setup string is what FastStream reads.
  playerjs: {
    packages: [],
    page: () => doc('', `<video ${VIDEO} src="${file()}"></video>
      <script>const setup = {id: 'v', file: '${file()}', subtitle: '[English]/subs/en,[Deutsch]/subs/de'};</script>`),
  },
  // A player of the page's own: it reads its subtitles from an API and gives the <video> the cues.
  own: {
    packages: [],
    page: () => doc('', `<video ${VIDEO} src="${file()}"></video>
      <script>
        fetch('/api/subtitles').then((response) => response.json()).then((list) => {
          for (const {label, language, lines} of list) {
            const track = document.getElementById('v').addTextTrack('subtitles', label, language);
            track.mode = 'hidden';
            for (const [start, end, text] of lines) track.addCue(new VTTCue(start, end, text));
          }
        });
      </script>`),
  },
};

const ONLY = (process.env.SUBTITLE_PLAYERS || '').split(',').map((only) => only.trim()).filter(Boolean);
const NAMES = Object.keys(PAGES).filter((name) => !ONLY.length || ONLY.includes(name));

let server;
/** @type {string[]} The subtitle files asked for. */
const asked = [];

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function answer(req, res) {
  const {pathname} = new URL(req.url, SITE);
  const send = (type, body) => {
    res.writeHead(200, {'Content-Type': type, 'Cache-Control': 'no-store'});
    res.end(body);
  };
  const language = Object.keys(TEXTS).find((known) => pathname === `/subs/${known}` || pathname === `/subs/${known}.vtt` ||
    pathname === `/api/subtitle-file/1/${known}`);
  if (!language && pathname.startsWith('/api/subtitle-file/')) {
    asked.push(pathname);
    res.writeHead(403);
    return res.end();
  }
  if (language) {
    asked.push(language);
    return send('text/vtt; charset=utf-8', vtt(language));
  }
  if (pathname === '/api/subtitles') {
    return send('application/json', JSON.stringify([['English', 'en'], ['Deutsch', 'de']]
        .map(([label, tag]) => ({label, language: tag, lines: [[0.5, 4, TEXTS[tag]]]}))));
  }
  if (pathname === '/api/list' || pathname === '/api/long-list') {
    const others = pathname === '/api/list' ? [] : Array.from({length: 38}, (_, i) => [`x${i}`, `Language ${i}`]);
    return send('application/json', JSON.stringify([['en', 'English'], ['de', 'Deutsch'], ...others]
        .map(([tag, display], i) => ({id: `${tag}-${i}`, display, file: `/api/subtitle-file/1/${tag}`}))));
  }
  if (pathname.startsWith('/npm/')) {
    const body = await playerLibraryFile(decodeURIComponent(pathname.slice('/npm/'.length)));
    if (body) return send(NPM_FILE_TYPES[pathname.split('.').pop()] || 'application/octet-stream', body);
  }
  if (pathname === '/p/long') return send('text/html; charset=utf-8', inReact('/api/long-list'));
  const name = NAMES.find((known) => pathname === `/p/${known}`);
  if (name) return send('text/html; charset=utf-8', PAGES[name].page());
  res.writeHead(404);
  return res.end();
}

/**
 * Clicks FastStream's toolbar button in the window's selected tab. Classic executeScript: over BiDi, as execute()
 * goes here, a script never reaches Firefox's own context.
 * @return {Promise<void>}
 */
async function clickToolbar() {
  await browser.setMozContext('chrome');
  try {
    await browser.executeScript(`
      const {ExtensionParent} = ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs');
      const {extension} = WebExtensionPolicy.getByID(arguments[0]);
      return ExtensionParent.apiManager.global.browserActionFor(extension)
          .triggerAction(Services.wm.getMostRecentWindow('navigator:browser'));`, [EXTENSION_ID]);
  } finally {
    await browser.setMozContext('content');
  }
}

/** One tab, the page's: a fresh temporary add-on opens its welcome tab at no fixed moment. */
async function openPage(name) {
  await browser.switchFrame(null);
  const handles = await browser.getWindowHandles();
  for (const handle of handles.slice(1)) {
    await browser.switchToWindow(handle);
    await browser.closeWindow();
  }
  await browser.switchToWindow(handles[0]);
  asked.length = 0;
  await browser.url(`${SITE}/p/${name}?t=${Date.now()}`);
}

/**
 * FastStream's subtitle menu, once it lists as many as expected and a moment more, for one too many.
 * @param {string} name
 * @return {Promise<Array<{label: string, text: string}>>} By label.
 */
async function subtitleMenu(name) {
  const selector = 'iframe[src*="player/index.html"]';
  await browser.waitUntil(async () => {
    await browser.switchFrame(null);
    return browser.$(selector).isExisting();
  }, {timeout: 30000, interval: 250, timeoutMsg: `${name}: FastStream never replaced the page's player`});
  await browser.switchFrame(await browser.$(selector));
  let tracks = [];
  const read = async () => {
    tracks = await browser.execute(() => (window.fastStream?.interfaceController?.subtitlesManager?.tracks || [])
        .map((track) => ({label: track.label, text: track.cues.map((cue) => cue.text).join('\n')})));
    return tracks.length >= LABELS.length;
  };
  await browser.waitUntil(read, {timeout: 20000, interval: 250}).catch(() => {});
  await browser.pause(500);
  await read();
  return tracks.sort((a, b) => a.label.localeCompare(b.label));
}

/** @param {string} name */
const expected = (name) => (PAGES[name].labels || LABELS).map((label, i) => ({label, text: [TEXTS.de, TEXTS.en][i]}));

describe('the subtitles a page\'s player offers', function() {
  before(async function() {
    const needed = new Set(NAMES.flatMap((name) => PAGES[name].packages));
    await Promise.all([...needed].map((pkg) => npmPackage(pkg, PLAYER_LIBRARIES[pkg])));
    server = http.createServer((req, res) => {
      answer(req, res).catch((e) => {
        // The page gets the status only (CodeQL js/stack-trace-exposure).
        console.error('site server:', JSON.stringify(String(e && e.stack || e)));
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(PORT, '127.0.0.1', resolve);
    });
  });

  after(async function() {
    await browser.switchFrame(null);
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    checkLibraryFiles();
  });

  describe('switched on after the page has loaded', function() {
    before(async function() {
      await setOptions({autoEnableURLs: []});
    });

    it('are read then, and not before', async function() {
      const name = NAMES.includes('dplayer') ? 'dplayer' : NAMES[0];
      await openPage(name);
      await browser.pause(3000);
      // None but the one DPlayer shows, which it asks for itself.
      if (name === 'dplayer') expect(asked).not.toContain('de');
      await clickToolbar();
      expect(await subtitleMenu(name)).toEqual(expected(name));
    });
  });

  describe('are in FastStream\'s menu', function() {
    before(async function() {
      await setOptions({autoEnableURLs: [SITE + '/']});
    });

    for (const name of NAMES) {
      it(name, async function() {
        await openPage(name);
        const tracks = await subtitleMenu(name);
        console.log(`      ${name}:`, JSON.stringify(tracks));
        expect(tracks).toEqual(expected(name));
      });
    }

    if (NAMES.includes('react')) {
      it('all of a long list, each read once it is picked', async function() {
        await openPage('long');
        expect(await subtitleMenu('long')).toHaveLength(40);
        // The read ones first, then as the page has them.
        expect(await browser.execute(() => window.fastStream.interfaceController.subtitlesManager.tracks.slice(0, 3).map((track) => track.label)))
            .toEqual(['English', 'Deutsch', 'Language 0']);
        // The user's language only.
        expect([...new Set(asked)]).toEqual(['en']);
        const pick = (label) => browser.execute((label) => {
          [...document.querySelectorAll('.subtitle-track-name')].find((row) => row.textContent.endsWith(label)).click();
        }, label);
        const active = () => browser.execute(() => window.fastStream.interfaceController.subtitlesManager.activeTracks
            .map((track) => `${track.label}: ${track.cues.map((cue) => cue.text)}`));
        await pick('Deutsch');
        await browser.waitUntil(async () => (await active()).includes(`Deutsch: ${TEXTS.de}`),
            {timeout: 5000, interval: 100, timeoutMsg: 'the picked track never got its text'});
        // The site refuses it.
        await pick('Language 7');
        await browser.waitUntil(() => browser.execute(() => !!document.querySelector('.fs-toast-error')?.textContent.includes('403')),
            {timeout: 5000, interval: 100, timeoutMsg: 'nothing said that the file was refused'});
        expect((await active()).filter((track) => track.startsWith('Language'))).toEqual([]);
        expect([...new Set(asked)]).toEqual(['en', 'de', '/api/subtitle-file/1/x7']);
      });
    }
  });
});
