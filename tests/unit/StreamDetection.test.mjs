import {describe, expect, it} from 'vitest';
import {classifyResponse} from '../../chrome/background/StreamDetection.mjs';
import {MultiRegexMatcher} from '../../chrome/background/MultiRegexMatcher.mjs';

// What the background makes of a page's responses (webRequest's onHeadersReceived): nothing,
// a subtitle file, or a stream and its player mode. Each row is a case the code's comments
// record; the listener in background.mjs only acts on the answer (backgroundDetection.test.mjs
// runs it with the rest of the background).

const none = new MultiRegexMatcher();
none.compile();

/**
 * A response as webRequest gives it.
 * @param {string} url
 * @param {Object} [over] - Other fields: statusCode, method, type, headers (name -> value).
 * @return {Object}
 */
function response(url, {statusCode = 200, method = 'GET', type = 'xmlhttprequest', headers = {}} = {}) {
  return {
    url,
    requestId: 1,
    statusCode,
    method,
    type,
    responseHeaders: Object.entries(headers).map(([name, value]) => ({name, value})),
  };
}

const HLS = {kind: 'source', mode: 'accelerated_hls'};
const DASH = {kind: 'source', mode: 'accelerated_dash'};
const IGNORE = {kind: 'ignore'};

describe('classifyResponse', () => {
  it.each([
    ['an HLS playlist by its extension', response('https://cdn.test/v/master.m3u8'), null, HLS],
    ['a DASH manifest by its extension', response('https://cdn.test/v/manifest.mpd'), null, DASH],
    ['a manifest only its Content-Type names', response('https://cdn.test/v/7', {headers: {'Content-Type': 'application/vnd.apple.mpegurl'}}), null, HLS],
    ['a subtitle file', response('https://cdn.test/subs/en.vtt'), null, {kind: 'subtitles'}],
    ['a TTML subtitle file', response('https://cdn.test/subs/en.ttml'), null, {kind: 'subtitles'}],
    ['a DFXP subtitle file', response('https://cdn.test/subs/en.dfxp'), null, {kind: 'subtitles'}],
    ['TTML only its Content-Type names', response('https://cdn.test/subs/7?lang=en', {headers: {'Content-Type': 'application/ttml+xml; charset=utf-8'}}), null, {kind: 'subtitles'}],
    ['DFXP by its older media type', response('https://cdn.test/subs/8', {headers: {'Content-Type': 'application/ttaf+xml'}}), null, {kind: 'subtitles'}],
    ['a subtitle file only its download name tells', response('https://dl.test/src-api/vrf-19ca0c58/file/1957543328', {headers: {'Content-Type': 'application/force-download', 'Content-Disposition': 'attachment; filename="Some.Film.2022.1080p.srt"'}}), null, {kind: 'subtitles', name: 'Some.Film.2022.1080p'}],
    ['a <track> file only its download name tells: no video', response('https://dl.test/file/7', {type: 'media', headers: {'Content-Type': 'application/octet-stream', 'Content-Disposition': 'inline; filename=German.VTT'}}), null, {kind: 'subtitles', name: 'German'}],
    ['a download name in UTF-8', response('https://dl.test/file/8', {headers: {'Content-Disposition': 'attachment; filename="_.srt"; filename*=UTF-8\'\'Der%20F%C3%BCrst%3B%201.srt'}}), null, {kind: 'subtitles', name: 'Der Fürst; 1'}],
    ['a download name whose encoding is broken', response('https://dl.test/file/9', {headers: {'Content-Disposition': 'attachment; filename*=UTF-8\'\'%E0%A4%A.srt; filename=plain name.srt'}}), null, {kind: 'subtitles', name: 'plain name'}],
    ['a subtitle file whose address tells it: the address counts', response('https://cdn.test/subs/en.vtt', {headers: {'Content-Disposition': 'attachment; filename="7.srt"'}}), null, {kind: 'subtitles'}],
    ['a stream whose download name is a subtitle file\'s', response('https://cdn.test/v/master.m3u8', {headers: {'Content-Disposition': 'attachment; filename="en.srt"'}}), null, HLS],
    ['another file by its download name', response('https://dl.test/file/10', {headers: {'Content-Type': 'application/force-download', 'Content-Disposition': 'attachment; filename="Some.Film.srt.zip"'}}), null, IGNORE],
    ['a download name with no type', response('https://dl.test/file/11', {headers: {'Content-Disposition': 'attachment; filename="srt"'}}), null, IGNORE],
    ...['main_frame', 'sub_frame', 'image', 'script', 'font', 'stylesheet', 'object', 'ping', 'other'].map((type) => [
      `a download that is no player's fetch: ${type}`,
      response('https://dl.test/file/13', {type, headers: {'Content-Disposition': 'attachment; filename="a.srt"'}}),
      null,
      IGNORE,
    ]),
    [
      'a download name with control characters, markup and no end',
      response('https://dl.test/file/14', {headers: {'Content-Disposition': `attachment; filename*=UTF-8''%1B%E2%80%AE%3Cb%3EFilm%0A%00%20%202${'x'.repeat(500)}.srt`}}),
      null,
      {kind: 'subtitles', name: `bFilm 2${'x'.repeat(73)}`},
    ],
    ['a refused subtitle download', response('https://dl.test/file/12', {statusCode: 410, headers: {'Content-Disposition': 'attachment; filename="a.srt"'}}), null, IGNORE],
    ['other XML at an address that names no type', response('https://cdn.test/api/7', {headers: {'Content-Type': 'application/xml'}}), null, IGNORE],
    ['a client or server error', response('https://cdn.test/v/master.m3u8', {statusCode: 404}), null, IGNORE],
    ['a 204', response('https://cdn.test/v/master.m3u8', {statusCode: 204}), null, IGNORE],
    ['a redirect, whose end is the stream', response('https://host.test/clip.m3u8', {statusCode: 302, headers: {Location: 'https://cdn.test/a'}}), null, IGNORE],
    ['a 302 without a Location: the file itself', response('https://cdn.test/v/master.m3u8', {statusCode: 302}), null, HLS],
    ['a CORS preflight', response('https://cdn.test/v/master.m3u8', {method: 'OPTIONS'}), null, IGNORE],
    ['a HEAD request', response('https://cdn.test/v/master.m3u8', {method: 'HEAD'}), null, IGNORE],
    ['a page at a stream\'s address (the "expired" page)', response('https://host.test/clip.m3u8', {type: 'main_frame', headers: {'Content-Type': 'text/html; charset=utf-8'}}), null, IGNORE],
    ['a media element\'s HTML answer', response('https://host.test/clip.m3u8', {type: 'media', headers: {'Content-Type': 'text/html'}}), null, IGNORE],
    ['a player\'s fetch of a manifest the server calls text/html', response('https://cdn.test/v/master.m3u8', {headers: {'Content-Type': 'text/html'}}), null, HLS],
    ['a proxy a player fetches the stream through', response('https://proxy.test/get?url=https%3A%2F%2Fcdn.test%2Fv%2Fmaster.m3u8'), null, HLS],
    ['a tracking pixel naming the stream in its query', response('https://track.test/px?u=https%3A%2F%2Fcdn.test%2Fv%2Fmaster.m3u8', {type: 'image'}), null, IGNORE],
    ['a stream redirected to an address that names none', response('https://cdn.test/v/7?token=1', {headers: {'Content-Type': 'application/octet-stream'}}), 'https://host.test/v/master.m3u8', HLS],
    ['a proxy link redirected to an address that names none', response('https://cdn.test/s/9f3e', {headers: {'Content-Type': 'application/octet-stream'}}), 'https://proxy.test/p?url=https%3A%2F%2Fcdn.test%2Fv%2Fmaster.m3u8', HLS],
    ['a redirect\'s end that is a page', response('https://host.test/expired', {type: 'main_frame', headers: {'Content-Type': 'text/html'}}), 'https://host.test/clip.m3u8', IGNORE],
    ['nothing a player plays', response('https://cdn.test/app.js', {type: 'script'}), null, IGNORE],
  ])('%s', (_, details, first, expected) => {
    expect(classifyResponse(details, first, none)).toEqual(expected);
  });

  it('takes the type a custom source pattern names', () => {
    const matcher = new MultiRegexMatcher();
    matcher.addRegex('^https://stream\\.test/live/', '', 'm3u8');
    matcher.compile();
    expect(classifyResponse(response('https://stream.test/live/channel-7'), null, matcher)).toEqual(HLS);
    expect(classifyResponse(response('https://stream.test/live/channel-7'), null, none)).toEqual(IGNORE);
  });
});
