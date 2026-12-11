import {afterEach, describe, expect, it, vi} from 'vitest';

import {createPublicHlsFetch} from '../../chrome/background/HlsFetch.mjs';
import {pageFetchIo} from '../../chrome/background/MpvHlsPackage.mjs';
import {StreamLengths} from '../../chrome/background/StreamLengths.mjs';
import {PlayerModes} from '../../chrome/player/enums/PlayerModes.mjs';

const MASTER = 'https://cdn.test/master';
const CHILD = 'http://localhost/child';
const MEDIA = '#EXTM3U\n#EXTINF:6,\nsegment.ts\n#EXT-X-ENDLIST\n';

afterEach(() => vi.unstubAllGlobals());

describe('background HLS destination policy', () => {
  it('probes a local child only for a source from a local page', async () => {
    const fetch = vi.fn(async (url) => new Response(url === MASTER ?
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n' + CHILD : MEDIA));
    expect(await new StreamLengths({fetch}).probe({url: MASTER, mode: PlayerModes.ACCELERATED_HLS})).toBeNull();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([MASTER]);
    fetch.mockClear();
    expect(await new StreamLengths({fetch}).probe({
      url: MASTER,
      mode: PlayerModes.ACCELERATED_HLS,
      allowLocalHls: true,
    })).toBe(6);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([MASTER, CHILD]);
  });

  it('checks both packaging reads before setting headers or fetching', async () => {
    const fetch = vi.fn();
    const setHeaders = vi.fn();
    const io = pageFetchIo({headers: [{name: 'Referer', value: 'https://site.test/'}], fetch, setHeaders});
    const {signal} = new AbortController();
    expect(await io.fetchText(CHILD, {left: 1024}, signal)).toBeNull();
    await expect(io.status(CHILD, signal)).rejects.toThrow('HLS destination refused');
    expect(setHeaders).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('checks each redirect before the next fetch and strips the internal marker', async () => {
    const before = {addListener: vi.fn()};
    const received = {addListener: vi.fn()};
    const guard = createPublicHlsFetch({onBeforeSendHeaders: before, onHeadersReceived: received});
    const redirect = ['/allowed', CHILD];
    const fetch = vi.fn(async (url, options) => {
      expect(options.redirect).toBe('manual');
      const requestId = url;
      const requestHeaders = [...options.headers].map(([name, value]) => ({name, value}));
      expect(before.addListener.mock.calls[0][0]({requestId, requestHeaders})).toEqual({requestHeaders: []});
      received.addListener.mock.calls[0][0]({
        requestId,
        statusCode: 302,
        responseHeaders: [{name: 'Location', value: redirect.shift()}],
      });
      return {type: 'opaqueredirect'};
    });
    vi.stubGlobal('fetch', fetch);
    await expect(guard(MASTER)).rejects.toThrow('HLS destination refused');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([MASTER, 'https://cdn.test/allowed']);
  });
});
