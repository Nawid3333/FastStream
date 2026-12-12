import {describe, expect, it, vi} from 'vitest';
import {DownloadStatus} from '../../chrome/player/enums/DownloadStatus.mjs';
import {DashFragmentRequester} from '../../chrome/player/players/dash/DashFragmentRequester.mjs';
import {HLSFragmentRequester} from '../../chrome/player/players/hls/HLSFragmentRequester.mjs';
import {siteOfHost, sourceHeadersFor, VideoSource} from '../../chrome/player/VideoSource.mjs';

// A source's headers are what the page's request sent to the source's host, its Cookie
// included, and a header rule sets them on each request of the source. A playlist or manifest
// that named another host for a segment or a key had the source site's session cookie sent
// there, which the browser itself never does. The login headers now
// go only to the source's own site; Referer and Origin, which CDNs check, go everywhere.

const MASTER = 'https://video.example.com/hls/master.m3u8';
const HEADERS = {
  cookie: 'session=secret',
  authorization: 'Bearer t',
  referer: 'https://site.test/watch/1',
  origin: 'https://site.test',
};
const PUBLIC = {referer: 'https://site.test/watch/1', origin: 'https://site.test'};

describe('siteOfHost', () => {
  it('is the registrable domain; an IP address or a one-label name is itself', () => {
    expect(siteOfHost('cdn.video.example.com')).toBe('example.com');
    expect(siteOfHost('example.com')).toBe('example.com');
    expect(siteOfHost('www.example.co.uk')).toBe('example.co.uk');
    expect(siteOfHost('media.example.com.au')).toBe('example.com.au');
    expect(siteOfHost('192.168.1.10')).toBe('192.168.1.10');
    expect(siteOfHost('localhost')).toBe('localhost');
    // Not in the list: the last two labels, as browsers take it.
    expect(siteOfHost('video.nas.internal')).toBe('nas.internal');
  });
});

describe('sourceHeadersFor', () => {
  const source = new VideoSource(MASTER, HEADERS, 'hls');

  it('gives every header to the source\'s own site, its other hosts too', () => {
    expect(sourceHeadersFor(source, 'https://video.example.com/hls/seg1.ts')).toEqual(HEADERS);
    expect(sourceHeadersFor(source, 'https://cdn2.example.com/seg1.ts')).toEqual(HEADERS);
    expect(source.headersFor('https://example.com/key')).toEqual(HEADERS);
  });

  it('gives no login header from an https source to plain http, on its own site too', () => {
    // Firefox sends a Secure cookie over https only.
    expect(sourceHeadersFor(source, 'http://cdn2.example.com/seg1.ts')).toEqual(PUBLIC);
    expect(sourceHeadersFor(new VideoSource('http://video.example.com/a.m3u8', HEADERS, 'hls'), 'https://cdn2.example.com/seg1.ts'))
        .toEqual(HEADERS);
  });

  it.each(['appspot.com', 'github.io', 'pages.dev', 's3.amazonaws.com', 'ck'])(
      'separates tenants of %s while treating each tenant and its subdomains as one site',
      (suffix) => {
        const tenant = suffix === 'ck' ? 'tenant.host.ck' : 'tenant.' + suffix;
        const other = suffix === 'ck' ? 'other.host.ck' : 'other.' + suffix;
        const login = {...HEADERS, 'Proxy-Authorization': 'Basic test'};
        const sharedHostSource = {url: 'https://' + tenant + '/master.m3u8', headers: login};
        expect(sourceHeadersFor(sharedHostSource, 'https://' + other + '/seg.ts')).toEqual(PUBLIC);
        expect(sourceHeadersFor(sharedHostSource, 'https://media.' + tenant + '/seg.ts')).toEqual(login);
      },
  );

  it('gives another site no login header', () => {
    expect(sourceHeadersFor(source, 'https://collector.example/k')).toEqual(PUBLIC);
    // A country's public second level is no one site.
    const uk = new VideoSource('https://a.co.uk/v.m3u8', HEADERS, 'hls');
    expect(sourceHeadersFor(uk, 'https://b.co.uk/seg.ts')).toEqual(PUBLIC);
    // Nor anything that is no http(s) address, either way round.
    expect(sourceHeadersFor(source, 'data:text/plain,x')).toEqual(PUBLIC);
    expect(sourceHeadersFor({url: 'data:application/dash+xml;base64,AA', headers: HEADERS}, MASTER)).toEqual(PUBLIC);
  });

  // With its trailing dot, every .com host was the site "com.".
  it('takes a host with a trailing dot for the same host, not for its top-level domain', () => {
    expect(siteOfHost('cdn.example.com.')).toBe('example.com');
    const dotted = new VideoSource('https://video.example.com./v.m3u8', HEADERS, 'hls');
    expect(sourceHeadersFor(dotted, 'https://collector.test./k')).toEqual(PUBLIC);
    expect(sourceHeadersFor(dotted, 'https://cdn.example.com/seg.ts')).toEqual(HEADERS);
  });
});

describe('a segment and its key on another site', () => {
  const master = 'https://media.tenant.pages.dev/hls/master.m3u8';

  it('HLS: neither gets the source\'s login headers; on its own site, both do', () => {
    for (const [segment, key, expected] of [
      ['https://other.pages.dev/seg0.ts', 'https://keys.other.pages.dev/k', [PUBLIC, PUBLIC]],
      ['https://media.tenant.pages.dev/seg0.ts', 'https://keys.tenant.pages.dev/k', [HEADERS, HEADERS]],
    ]) {
      const getFile = vi.fn(() => ({abort() {}}));
      const player = {
        emit: vi.fn(),
        source: new VideoSource(master, HEADERS, 'hls'),
        getClient: () => ({downloadManager: {getFile}}),
      };
      const requester = new HLSFragmentRequester(player);
      requester.requestFragment({
        status: DownloadStatus.WAITING,
        getFrag: () => ({fs_oldcryptdata: {uri: key, iv: new Uint8Array(16)}}),
        getContext: () => ({url: segment, responseType: 'arraybuffer'}),
      }, {onSuccess: vi.fn(), onFail: vi.fn(), onAbort: vi.fn()});
      // The key's download first, the segment's second.
      expect(getFile.mock.calls.map(([request]) => request.headers)).toEqual(expected);
    }
  });

  it('DASH: a segment on another site gets no login header', () => {
    const getFile = vi.fn(() => ({abort() {}}));
    const player = {
      emit: vi.fn(),
      source: new VideoSource('https://media.tenant.pages.dev/manifest.mpd', HEADERS, 'dash'),
      getClient: () => ({downloadManager: {getFile}}),
    };
    new DashFragmentRequester(player).requestFragment({
      status: DownloadStatus.WAITING,
      getContext: () => ({url: 'https://other.pages.dev/seg1.m4s', responseType: 'arraybuffer'}),
    }, {onSuccess: vi.fn(), onFail: vi.fn(), onAbort: vi.fn()});
    expect(getFile.mock.calls[0][0].headers).toEqual(PUBLIC);
  });
});
