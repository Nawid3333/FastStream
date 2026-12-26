import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const {ProblemLog, hostOnly, problemReport} = await import('../../chrome/player/utils/ProblemReport.mjs');
const {DefaultOptions} = await import('../../chrome/player/options/defaults/DefaultOptions.mjs');

// A report is a GitHub issue the user reads and submits: public, so nothing in it may name more than it must.

beforeEach(() => {
  vi.useFakeTimers({toFake: ['performance']});
  vi.stubGlobal('navigator', {userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0'});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const REFUSED = {code: 403, text: 'Forbidden', page: 'HTTP 404'};

/**
 * @param {Object} [over]
 * @return {Object} A stand-in client.
 */
const client = (over = {}) => ({
  version: '1.3.82.290',
  options: {...DefaultOptions},
  source: {mode: 'accelerated_mp4', url: 'https://user:pass@cdn.example:8443/secret/v.mp4?token=secret#mp4/secret'},
  currentTime: 238,
  duration: 1420,
  currentVideo: {buffered: {length: 1, start: () => 218, end: () => 241}},
  downloadManager: {downloaders: [{}], getSpeed: () => 550000},
  problemLog: new ProblemLog(),
  ...over,
});
const bodyOf = (address) => new URL(address).searchParams.get('body');

describe('the log of a problem report', () => {
  it('says when what happened, the same thing once with its number', () => {
    const log = new ProblemLog();
    log.note('plays at 00:00');
    vi.advanceTimersByTime(238000);
    for (let i = 0; i < 3; i++) log.failed({url: 'https://cdn.example/v.mp4?token=secret', rangeStart: 1048576, rangeEnd: 2097152}, REFUSED);
    expect(log.lines()).toEqual([
      '00:00 plays at 00:00',
      '03:58 failed: cdn.example bytes 1048576-2097151: HTTP 403; through the page: HTTP 404 (3 times)',
    ]);
    log.start();
    expect(log.lines()).toEqual([]);
  });

  it('keeps the newest 80, each in one short line', () => {
    const log = new ProblemLog();
    for (let i = 0; i < 100; i++) log.note(`event ${i}`);
    expect(log.lines()).toHaveLength(80);
    expect(log.lines().at(-1)).toContain('event 99');
    log.note('a\nb ```\n' + 'x'.repeat(5000));
    expect(log.lines().at(-1)).toMatch(/^00:00 a b ''' x+$/);
    expect(log.lines().at(-1).length).toBeLessThan(220);
  });

  it('cuts every address in a text to its host, the add-on\'s own too', () => {
    const log = new ProblemLog();
    log.note('GET https://user:pass@cdn.example/a/b?token=secret failed (see moz-extension://1234-secret/player/main.mjs:3)');
    expect(log.lines()[0]).toBe('00:00 GET cdn.example failed (see moz-extension');
    // Brackets and quotes can be part of an address: what follows them is too.
    for (const sign of [')', ']', '\'', '"', '<', '>', '`']) {
      log.start();
      log.note(`Segment https://cdn.example/a${sign}b?token=secret#secret failed`);
      expect(log.lines()).toEqual(['00:00 Segment cdn.example failed']);
    }
    expect([hostOnly('https://a.example/x'), hostOnly('blob:https://a.example/x'), hostOnly(''), hostOnly(null)])
        .toEqual(['a.example', 'blob', 'unknown', 'unknown']);
  });
});

describe('a problem report', () => {
  it('fills in what happened, and names the video\'s host only', () => {
    const c = client({options: {...DefaultOptions, bufferAhead: 30, downloadAll: false}});
    c.problemLog.failed({url: c.source.url}, REFUSED);
    const address = problemReport(c, '3 parts of the video failed to download')('https://site.example/watch/5?session=secret#frag');
    expect(address.startsWith('https://github.com/Nawid3333/FastStream/issues/new?title=')).toBe(true);
    expect(new URL(address).searchParams.get('title')).toBe('Problem on site.example: 3 parts of the video failed to download');
    const body = bodyOf(address);
    expect(body).toContain('This issue will be public');
    expect(body).toContain('**Page:** site.example/watch/5\n');
    expect(body).toContain('**Video:** accelerated_mp4 from cdn.example:8443, at 03:58 of 23:40');
    expect(body).toContain('**Version:** FastStream 1.3.82.290');
    expect(body).toContain('Firefox/162.0');
    expect(body).toContain('changed settings: downloadAll false, bufferAhead 30');
    expect(body).toContain('buffered: 03:38-04:01\nconnections: 1 (4.4 Mbit/s)\n');
    expect(body).toContain('failed: cdn.example:8443: HTTP 403; through the page: HTTP 404');
    expect(address).not.toMatch(/secret|user|pass/);
  });

  it('goes without a page, a video or a length', () => {
    const body = bodyOf(problemReport(client({source: null, currentVideo: null, duration: NaN}), 'It broke')('moz-extension://id/player/index.html'));
    expect(body).not.toContain('**Page:**');
    expect(body).not.toContain('**Video:**');
    expect(body).toContain('changed settings: none');
  });

  it('stays short enough with a long page address and message, and nothing in the log', () => {
    const address = problemReport(client(), '視'.repeat(400))(`https://site.example/${'фильм/'.repeat(500)}`);
    expect(address.length).toBeLessThanOrEqual(7500);
    expect(bodyOf(address)).toContain('**Page:** site.example/%D1%84');
  });

  it('opens with whatever an imported setting holds', () => {
    for (const defaultQuality of ['x'.repeat(8000), '\ud800', 'https://cdn.example/v?token=1']) {
      const address = problemReport(client({options: {...DefaultOptions, defaultQuality}}), 'It broke')('https://site.example/');
      expect(address.length).toBeLessThanOrEqual(7500);
      expect(bodyOf(address)).toContain('changed settings: defaultQuality ');
      expect(address).not.toContain('token');
    }
  });

  it('stays short enough for GitHub: the oldest lines go, the newest stay', () => {
    const c = client();
    for (let i = 0; i < 80; i++) c.problemLog.note(`event ${i} ${'ü'.repeat(60)}`);
    const address = problemReport(c, 'It broke')('https://site.example/');
    expect(address.length).toBeLessThanOrEqual(7500);
    expect(address.length).toBeGreaterThan(6500);
    expect(bodyOf(address)).toContain('event 79');
    expect(bodyOf(address)).toContain('\n...\n');
    expect(bodyOf(address)).not.toContain('event 0 ');
  });
});
