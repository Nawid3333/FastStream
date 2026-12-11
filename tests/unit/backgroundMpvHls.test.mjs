import {afterEach, describe, expect, it, vi} from 'vitest';

import {RequiredHostVersion} from '../../chrome/background/MpvBackend.mjs';
import {checkHlsPackage} from '../../native-host/faststream-mpv-host.mjs';
import {loadBackground, response} from './backgroundHarness.mjs';

// MPV mode on a stream mpv cannot open from its address (docs/notes/mpv.md, "Streams mpv cannot open alone"),
// through the background's real listeners: an HLS playlist at /pl/7?token=k its server calls text/plain, whose
// segments (page-0.html) are refused without the token. The helper gets its playlists with every address whole and
// plays them from a file.

const EP1 = 'https://site.test/watch/1';
const STREAM = 'https://cdn.test/pl/7?token=k';
const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\n/content/a/page-0.html\n#EXTINF:6,\n/content/a/page-1.html\n#EXT-X-ENDLIST\n';
const LOCAL = 'D:/Temp/faststream-mpv-hls-AbC123/0.m3u8';

let bg;

afterEach(() => {
  bg?.unload();
  bg = null;
  vi.restoreAllMocks();
});

/**
 * The hoster: every file only with the token.
 * @param {string} url
 * @return {Object}
 */
function hoster(url) {
  const parsed = new URL(url);
  if (parsed.origin !== 'https://cdn.test' || parsed.searchParams.get('token') !== 'k') return response('', 403, 'text/html');
  if (parsed.pathname === '/pl/7') return response(MEDIA, 200, 'text/plain; charset=utf-8');
  if (parsed.pathname.startsWith('/content/')) return response('TS', 200, 'text/html');
  return response('', 404);
}

/**
 * MPV on the site, and the stream found by its first bytes.
 * @param {{fetch?: (url: string, init?: Object) => Promise<Object>, meanwhile?: () => Promise<void>, page?: string, stream?: string}} [how] -
 *   fetch: the hoster's answers; meanwhile: what happens while the hand-off runs.
 * @return {Promise<Object>} The watch's port.
 */
async function handOff(how = {}) {
  const helper = {hostVersion: RequiredHostVersion};
  const filtered = new Map();
  const {page = EP1, stream = STREAM} = how;
  bg = await loadBackground({
    options: {
      mpvMode: true,
      mpvAllowlist: [new URL(page).origin + '/'],
      mpvSingleInstance: true,
      mpvAutoplayNext: true,
      autoplayCountdown: 5,
    },
    tabs: [{id: 1, url: page, title: 'Show - Episode 1'}],
    fetch: how.fetch || (async (url) => hoster(url)),
    // mpv answers when the test says so.
    onPortMessage: () => undefined,
    filterResponseData: (requestId) => {
      const filter = {write() {}, disconnect() {}, close() {}};
      filtered.set(requestId, filter);
      return filter;
    },
    onNative: (message) => (message.type === 'play' && message.hls ? {ok: true, ...helper, local: LOCAL} : {ok: true, ...helper}),
    onTabMessage: ({frameId, message}) => (message.type === 'GET_VIDEO_SIZE' ? (frameId === 0 ? 640 * 360 : 0) :
      message.type === 'PLAYLIST_NAVIGATION' ? 'clicked' : undefined),
  });
  await bg.navigated(1, page);
  await bg.frameAdded(1, 0, page, 'ep1');
  const sent = await bg.request({tabId: 1, url: stream, type: 'xmlhttprequest'},
      {responseHeaders: [{name: 'Content-Type', value: 'text/plain; charset=utf-8'}]});
  filtered.get(sent.requestId).ondata({data: new TextEncoder().encode(MEDIA).buffer});
  await how.meanwhile?.();
  await bg.wait(1500);
  return bg.ports.at(-1);
}

const plays = () => bg.native.filter((m) => m.type === 'play');

describe('MPV mode on a stream mpv cannot open from its address', () => {
  it('sends the helper its playlist with every address whole and keyed, which the helper takes', async () => {
    await handOff();
    expect(plays()).toHaveLength(1);
    const play = plays()[0];
    expect(play.target.startsWith(STREAM + '#')).toBe(true);
    expect(play.hls.files.map((f) => f.name)).toEqual(['0.m3u8']);
    expect(play.hls.files[0].text).toContain('https://cdn.test/content/a/page-0.html?token=k');
    expect(checkHlsPackage(play.hls).ok).toBe(true);
  });

  it('packages a local stream detected in a local top-level page', async () => {
    const origin = 'http://localhost:8080';
    await handOff({
      page: origin + '/watch/1',
      stream: origin + new URL(STREAM).pathname + '?token=k',
      fetch: async (url) => hoster(url.replace(origin, 'https://cdn.test')),
    });
    expect(plays()).toHaveLength(1);
    expect(plays()[0].hls.files[0].text).toContain(origin + '/content/a/page-0.html?token=k');
  });

  it('stops reading the playlists when the tab closes meanwhile', async () => {
    let stopped = false;
    const slowSegments = async (url, init) => {
      if (new URL(url).pathname.startsWith('/content/')) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 5000);
          init?.signal?.addEventListener('abort', () => {
            stopped = true;
            clearTimeout(timer);
            resolve();
          });
        });
      }
      return hoster(url);
    };
    await handOff({fetch: slowSegments, meanwhile: async () => {
      await bg.wait(200);
      await bg.closed(1);
    }});
    expect(stopped).toBe(true);
    expect(plays()).toEqual([]);
  });

  it('counts down to the next episode when mpv ends the file it plays the stream from', async () => {
    const port = await handOff();
    port.emit({type: 'relaying', hostVersion: RequiredHostVersion});
    await bg.wait(50);
    port.emit({type: 'mpv', data: {event: 'property-change', id: 1, name: 'path', data: LOCAL}});
    port.emit({type: 'mpv', data: {event: 'property-change', id: 2, name: 'eof-reached', data: false}});
    port.emit({type: 'mpv', data: {event: 'property-change', id: 2, name: 'eof-reached', data: true}});
    // Where mpv stopped: at the end.
    for (const m of port.sent.filter((m) => m.type === 'mpv' && m.command[0] === 'get_property')) {
      const data = {'time-remaining': 0.04, 'duration': 1440}[m.command[1]];
      if (data !== undefined) port.emit({type: 'mpv-reply', id: m.id, error: 'success', data});
    }
    await bg.wait(1500);
    const notice = port.sent.find((m) => m.type === 'mpv' && m.command[0] === 'script-message-to' && m.command[2] === 'show');
    expect(notice?.command[5]).toBe('next episode in 5 s (n: now, Space: stop)');
  });
});
