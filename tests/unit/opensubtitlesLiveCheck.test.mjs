import {beforeEach, describe, expect, it, vi} from 'vitest';

// tools/opensubtitles-live-check.mjs, which the weekly OpenSubtitles live check runs against the
// real API: what it asks, what it calls a failure, and that nothing of the account reaches its
// output, which is a public Actions log.

vi.mock('../../chrome/player/utils/RequestUtils.mjs', () => ({RequestUtils: {request: vi.fn()}}));

const {RequestUtils} = await import('../../chrome/player/utils/RequestUtils.mjs');
const {liveCheck} = await import('../../tools/opensubtitles-live-check.mjs');

const USERNAME = 'secret-user-name';
const PASSWORD = 'secret-pass-word';
const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const TOKEN = `${part({typ: 'JWT'})}.${part({iss: 'x', exp: Math.floor(Date.now() / 1000) + 86400})}.signature-secret`;

const found = {status: 200, response: {data: [{id: '1'}]}};
const signedIn = {status: 200, response: {token: TOKEN, base_url: 'vip-api.opensubtitles.com', user: {allowed_downloads: 20}}};
const left = {status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 20}}};
const ok = {status: 200, response: {message: 'token successfully destroyed'}};
const refused = {status: 401, response: {errors: ['Invalid token'], status: 401}};

beforeEach(() => {
  RequestUtils.request.mockReset();
});

describe('the OpenSubtitles live check', () => {
  it('checks a search, the sign-in, the downloads left, the sign-out and the 401 after it', async () => {
    for (const answer of [found, signedIn, left, ok, refused]) RequestUtils.request.mockResolvedValueOnce(answer);
    const {failed, lines} = await liveCheck({username: USERNAME, password: PASSWORD}, '1.2.3');
    expect(failed).toBe(false);
    expect(lines).toEqual([
      'ok: search without an account (HTTP 200)',
      'ok: sign-in (the token lasts 24 hours)',
      'ok: downloads left (HTTP 200)',
      'ok: sign-out (HTTP 200)',
      'ok: the signed-out token is refused with 401 (HTTP 401)',
    ]);
    const sent = RequestUtils.request.mock.calls.map(([options]) => [options.method ?? 'GET', options.url, options.headers.Authorization ?? null]);
    expect(sent).toEqual([
      ['GET', 'https://api.opensubtitles.com/api/v1/subtitles', null],
      ['POST', 'https://api.opensubtitles.com/api/v1/login', null],
      ['GET', 'https://vip-api.opensubtitles.com/api/v1/infos/user', 'Bearer ' + TOKEN],
      ['DELETE', 'https://vip-api.opensubtitles.com/api/v1/logout', 'Bearer ' + TOKEN],
      ['GET', 'https://vip-api.opensubtitles.com/api/v1/infos/user', 'Bearer ' + TOKEN],
    ]);
    expect(JSON.parse(RequestUtils.request.mock.calls[1][0].data)).toEqual({username: USERNAME, password: PASSWORD});
  });

  it('checks only the search without the secrets, and passes', async () => {
    RequestUtils.request.mockResolvedValueOnce(found);
    for (const account of [{}, {username: USERNAME}, {username: ' ', password: PASSWORD}]) {
      const {failed, lines} = await liveCheck(account, '1');
      expect(failed).toBe(false);
      expect(lines.at(-1)).toMatch(/^not checked: the sign-in/);
      RequestUtils.request.mockResolvedValueOnce(found);
    }
  });

  it('fails when a sign-out leaves the token working, or a step answers wrongly', async () => {
    for (const answer of [found, signedIn, left, ok, left]) RequestUtils.request.mockResolvedValueOnce(answer);
    let result = await liveCheck({username: USERNAME, password: PASSWORD}, '1');
    expect(result.failed).toBe(true);
    expect(result.lines.at(-1)).toBe('FAILED: the signed-out token is refused with 401 (HTTP 200)');

    for (const answer of [{status: 503, response: null}, {status: 401, response: {message: 'Error, invalid username/password'}}]) {
      RequestUtils.request.mockResolvedValueOnce(answer);
    }
    result = await liveCheck({username: USERNAME, password: PASSWORD}, '1');
    expect(result.lines).toEqual([
      'FAILED: search without an account (HTTP 503)',
      'FAILED: sign-in (OpenSubtitles: Error, invalid username/password; HTTP 401)',
    ]);
  });

  it('puts no username, password or token in its output', async () => {
    for (const answer of [found, signedIn, left, ok, refused]) RequestUtils.request.mockResolvedValueOnce(answer);
    const passed = await liveCheck({username: USERNAME, password: PASSWORD}, '1');
    // OpenSubtitles' own words in a refusal, quoting the account back.
    RequestUtils.request.mockResolvedValueOnce(found);
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {message: `No user ${USERNAME} with password ${PASSWORD}`}});
    const failed = await liveCheck({username: USERNAME, password: PASSWORD}, '1');
    const output = [...passed.lines, ...failed.lines].join('\n');
    for (const secret of [USERNAME, PASSWORD, TOKEN, 'signature-secret']) expect(output).not.toContain(secret);
    expect(failed.lines.at(-1)).toBe('FAILED: sign-in (OpenSubtitles: No user *** with password ***; HTTP 401)');
  });
});
