import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// A subtitle download with an OpenSubtitles account signed in (OpenSubtitlesAccount.mjs): on the
// account's quota and host; an expired sign-in is renewed with the password kept ("Stay signed
// in"), else forgotten and the subtitle downloaded without it; at the quota, the player points to
// the sign-in only when nobody is signed in.

vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {subuiContainer: {style: {display: 'none'}}}}));
vi.mock('../../chrome/player/modules/vtt.mjs', () => ({WebVTT: {}}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({
  Localize: {getMessage: (key, subs) => key + (subs ? '(' + subs.join(',') + ')' : '')},
}));
vi.mock('../../chrome/player/utils/AlertPolyfill.mjs', () => ({
  AlertPolyfill: {toast: vi.fn(async () => {}), alert: vi.fn(async () => {}), confirm: vi.fn(async () => false)},
}));
vi.mock('../../chrome/player/utils/RequestUtils.mjs', () => ({RequestUtils: {request: vi.fn()}}));

const {OpenSubtitlesSearch} = await import('../../chrome/player/ui/subtitles/OpenSubtitlesSearch.mjs');
const {RequestUtils} = await import('../../chrome/player/utils/RequestUtils.mjs');
const {AlertPolyfill} = await import('../../chrome/player/utils/AlertPolyfill.mjs');
const {ACCOUNT_KEY, RESET_KEY} = await import('../../chrome/player/utils/OpenSubtitlesAccount.mjs');

const account = {username: 'someone', token: 'jwt.token', host: 'vip-api.opensubtitles.com'};

/**
 * @param {?Object} stored - The account kept, or none.
 * @param {boolean} [consent] - Whether the user's consent to send it stands.
 */
function useStorage(stored, consent = true) {
  const data = stored ? {[ACCOUNT_KEY]: structuredClone(stored)} : {};
  vi.stubGlobal('chrome', {
    extension: {},
    // null: a player framed in a page, which has no permissions API.
    ...(consent === null ? {} : {permissions: {contains: async () => consent}}),
    storage: {local: {
      get: (key, callback) => setTimeout(() => callback(Object.hasOwn(data, key) ? {[key]: structuredClone(data[key])} : {}), 0),
      set: async (items) => Object.assign(data, structuredClone(items)),
      remove: async (key) => {
        delete data[key];
      },
    }},
  });
  return data;
}

const item = () => ({attributes: {files: [{file_id: 7}], url: 'https://www.opensubtitles.com/en/subtitles/x'}});
const download = (it) => OpenSubtitlesSearch.prototype.download.call({downloadGeneration: 0, version: '1', emit: vi.fn()}, it);
const quota = {status: 406, response: {remaining: 0, reset_time: 'soon', message: 'You have downloaded your allowed 1000 subtitles for 24h'}};
const renewed = {status: 200, response: {token: 'fresh.token', base_url: 'vip-api.opensubtitles.com', user: {allowed_downloads: 1000, vip: true}}};

beforeEach(() => {
  RequestUtils.request.mockReset();
  AlertPolyfill.alert.mockClear();
  AlertPolyfill.toast.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a download while signed in', () => {
  it('asks the account\'s host, with its token', async () => {
    useStorage(account);
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {link: 'https://www.opensubtitles.com/download/x/sub.vtt', remaining: 999}});
    RequestUtils.request.mockResolvedValueOnce({status: 410, response: null, getResponseHeader: () => null});
    await download(item());
    const sent = RequestUtils.request.mock.calls[0][0];
    expect(sent.url).toBe('https://vip-api.opensubtitles.com/api/v1/download');
    expect(sent.headers.Authorization).toBe('Bearer jwt.token');
    expect(JSON.parse(sent.data)).toEqual({file_id: 7, sub_format: 'webvtt'});
    // The file itself, from the link: no token goes there.
    expect(RequestUtils.request.mock.calls[1][0].headers).toBeUndefined();
  });

  it('keeps when the downloads come back, from the download answer', async () => {
    const data = useStorage(account);
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {link: 'https://www.opensubtitles.com/download/x/sub.vtt', remaining: 17, reset_time_utc: '2026-12-06T23:59:59.000Z'}});
    RequestUtils.request.mockResolvedValueOnce({status: 410, response: null, getResponseHeader: () => null});
    await download(item());
    expect(data[RESET_KEY]).toBe(Date.parse('2026-12-06T23:59:59.000Z'));
  });

  it('forgets an expired sign-in and downloads without it', async () => {
    const data = useStorage(account);
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {errors: ['Invalid token'], status: 401}});
    RequestUtils.request.mockResolvedValueOnce(quota);
    await download(item());
    expect(data).toEqual({});
    const again = RequestUtils.request.mock.calls[1][0];
    expect(again.url).toBe('https://api.opensubtitles.com/api/v1/download');
    expect(again.headers.Authorization).toBeUndefined();
    expect(AlertPolyfill.toast).toHaveBeenCalledWith('info', 'player_opensubtitles_expired');
    // Anonymous now: the quota's message points to the sign-in.
    expect(AlertPolyfill.alert).toHaveBeenCalledWith('player_opensubtitles_quota(soon) player_opensubtitles_quota_signin', 'warning');
  });

  it('signs in again with the password kept, and downloads on the new sign-in', async () => {
    const data = useStorage({...account, password: 'secret'});
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {errors: ['Invalid token'], status: 401}});
    RequestUtils.request.mockResolvedValueOnce(renewed);
    RequestUtils.request.mockResolvedValueOnce(quota);
    await download(item());
    expect(RequestUtils.request.mock.calls[1][0].url).toBe('https://api.opensubtitles.com/api/v1/login');
    const again = RequestUtils.request.mock.calls[2][0];
    expect(again.url).toBe('https://vip-api.opensubtitles.com/api/v1/download');
    expect(again.headers.Authorization).toBe('Bearer fresh.token');
    expect(data[ACCOUNT_KEY].token).toBe('fresh.token');
    expect(AlertPolyfill.toast).not.toHaveBeenCalledWith('info', 'player_opensubtitles_expired');
    expect(AlertPolyfill.alert).toHaveBeenCalledWith('player_opensubtitles_quota(soon)', 'warning');
  });

  it('says only that the quota is used up', async () => {
    useStorage(account);
    RequestUtils.request.mockResolvedValueOnce(quota);
    await download(item());
    expect(RequestUtils.request).toHaveBeenCalledTimes(1);
    expect(AlertPolyfill.alert).toHaveBeenCalledWith('player_opensubtitles_quota(soon)', 'warning');
  });
});

describe('a download in a player framed in a page', () => {
  it('uses the account kept, without a permissions API to ask', async () => {
    useStorage(account, null);
    RequestUtils.request.mockResolvedValueOnce(quota);
    await download(item());
    const sent = RequestUtils.request.mock.calls[0][0];
    expect(sent.url).toBe('https://vip-api.opensubtitles.com/api/v1/download');
    expect(sent.headers.Authorization).toBe('Bearer jwt.token');
  });
});

describe('a download after the consent was withdrawn', () => {
  it('sends no token, and the account is forgotten', async () => {
    const data = useStorage(account, false);
    RequestUtils.request.mockResolvedValueOnce(quota);
    await download(item());
    const sent = RequestUtils.request.mock.calls[0][0];
    expect(sent.url).toBe('https://api.opensubtitles.com/api/v1/download');
    expect(sent.headers.Authorization).toBeUndefined();
    expect(data).toEqual({});
  });
});

describe('a download without an account', () => {
  it('goes to the default host without a token, and points to the sign-in at the quota', async () => {
    useStorage(null);
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {remaining: 0, reset_time: 'soon'}});
    await download(item());
    const sent = RequestUtils.request.mock.calls[0][0];
    expect(sent.url).toBe('https://api.opensubtitles.com/api/v1/download');
    expect(sent.headers.Authorization).toBeUndefined();
    expect(AlertPolyfill.alert).toHaveBeenCalledWith('player_opensubtitles_quota(soon) player_opensubtitles_quota_signin', 'warning');
  });

  it('is not retried on a 401', async () => {
    useStorage(null);
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {}});
    await download(item());
    expect(RequestUtils.request).toHaveBeenCalledTimes(1);
    expect(AlertPolyfill.toast).not.toHaveBeenCalledWith('info', 'player_opensubtitles_expired');
  });
});
