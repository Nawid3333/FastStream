import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// The OpenSubtitles sign-in (OpenSubtitlesAccount.mjs): the password goes to /login and is kept
// only with "Stay signed in", to sign in again when the token ends; the token is used only on a
// host fixed in the code; nothing of it is sent without the user's consent (Mozilla's
// authenticationInfo data permission). The answers' shapes are the API's, as it answered on
// 2026-12-04: a wrong password 401, an e-mail address in place of the username 400, a second
// sign-in within a second 429, a dead token (24 hours after the sign-in) 401.

vi.mock('../../chrome/player/utils/RequestUtils.mjs', () => ({RequestUtils: {request: vi.fn()}}));

const {RequestUtils} = await import('../../chrome/player/utils/RequestUtils.mjs');
const Account = await import('../../chrome/player/utils/OpenSubtitlesAccount.mjs');

const PASSWORD = 'correct horse battery staple';

/**
 * storage.local as Firefox's: get with a callback, set and remove as promises.
 * @param {Object<string, *>} [initial]
 */
function fakeLocal(initial = {}) {
  const data = structuredClone(initial);
  return {
    data,
    get: (key, callback) => setTimeout(() => callback(Object.hasOwn(data, key) ? {[key]: structuredClone(data[key])} : {}), 0),
    set: vi.fn(async (items) => {
      Object.assign(data, structuredClone(items));
    }),
    remove: vi.fn(async (key) => {
      delete data[key];
    }),
  };
}

/**
 * permissions as Firefox's for the data permission: request asks (here: answers at once),
 * contains reads, remove gives it back.
 * @param {boolean} granted
 */
function fakePermissions(granted) {
  const state = {granted, answer: true};
  const removedListeners = [];
  return {
    state,
    onRemoved: {addListener: (fn) => removedListeners.push(fn)},
    // Firefox's event when the user withdraws a permission.
    withdraw: (removed) => {
      state.granted = false;
      for (const fn of removedListeners) fn(removed);
    },
    request: vi.fn(async (asked) => {
      expect(asked).toEqual({data_collection: ['authenticationInfo']});
      if (state.answer) state.granted = true;
      return state.answer;
    }),
    contains: vi.fn(async (asked) => {
      expect(asked).toEqual({data_collection: ['authenticationInfo']});
      return state.granted;
    }),
    remove: vi.fn(async () => {
      state.granted = false;
      return true;
    }),
  };
}

/**
 * @param {Object} [initial]
 * @param {{consent?: boolean}} [setup] - Whether the user consented already (yes by default).
 */
function useStorage(initial, {consent = true, framed = false} = {}) {
  const local = fakeLocal(initial);
  const permissions = fakePermissions(consent);
  // A player framed in a page has no permissions API.
  vi.stubGlobal('chrome', {extension: {}, storage: {local}, ...(framed ? {} : {permissions})});
  local.permissions = permissions;
  return local;
}

const loginAnswer = (extra = {}) => ({
  status: 200,
  response: {
    token: 'jwt.token.sig',
    status: 200,
    base_url: 'api.opensubtitles.com',
    user: {allowed_downloads: 20, level: 'Sub leecher', user_id: 1, vip: false},
    ...extra,
  },
});

const signedIn = {username: 'someone', token: 'old.token', host: 'api.opensubtitles.com'};

beforeEach(() => {
  RequestUtils.request.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('signing in', () => {
  it('sends the password to /login and keeps only the token', async () => {
    const local = useStorage();
    RequestUtils.request.mockResolvedValueOnce(loginAnswer());

    const answer = await Account.signIn('someone', PASSWORD, '1.3.82.0');

    const sent = RequestUtils.request.mock.calls[0][0];
    expect(sent.method).toBe('POST');
    expect(sent.url).toBe('https://api.opensubtitles.com/api/v1/login');
    expect(JSON.parse(sent.data)).toEqual({username: 'someone', password: PASSWORD});
    expect(sent.headers['Api-Key']).toBe(Account.OPENSUBTITLES_API_KEY);
    expect(sent.header_commands).toEqual([{operation: 'set', header: 'User-Agent', value: 'FastStream V1.3.82.0'}]);
    const account = {username: 'someone', token: 'jwt.token.sig', host: 'api.opensubtitles.com'};
    expect(answer).toEqual({account});
    expect(local.data).toEqual({[Account.ACCOUNT_KEY]: account});
    expect(JSON.stringify(local.data)).not.toContain(PASSWORD);
    expect(await Account.readAccount()).toEqual(account);
  });

  it('says why a sign-in failed, and keeps nothing', async () => {
    const cases = [
      [
        {status: 401, response: {message: 'Error, invalid username/password', status: 401}},
        'someone',
        'wrong',
        'OpenSubtitles: Error, invalid username/password; HTTP 401',
      ],
      [
        {status: 400, response: {message: 'remember to use your username and not your email', status: 400}},
        'me@example.com',
        'email',
        'OpenSubtitles: remember to use your username and not your email; HTTP 400',
      ],
      [{status: 400, response: {}}, 'someone', 'wrong', 'HTTP 400'],
      [{status: 403, response: {}}, 'someone', 'wrong', 'HTTP 403'],
      [
        {status: 429, response: {message: 'Login rate limit exceeded: 1 req/sec per IP'}},
        'someone',
        'busy',
        'OpenSubtitles: Login rate limit exceeded: 1 req/sec per IP; HTTP 429',
      ],
      [{status: 0, response: null}, 'someone', 'down', null],
      [{status: 503, response: null}, 'someone', 'down', 'HTTP 503'],
      [{status: 200, response: {status: 200}}, 'someone', 'down', 'HTTP 200'],
      [{status: 200, response: null}, 'someone', 'down', 'HTTP 200'],
    ];
    for (const [result, username, error, reason] of cases) {
      const local = useStorage();
      RequestUtils.request.mockResolvedValueOnce(result);
      expect(await Account.signIn(username, PASSWORD, '1'), JSON.stringify(result)).toEqual({error, reason});
      expect(local.data).toEqual({});
      // Not signed in: the consent goes back, and about:addons shows it off again.
      expect(local.permissions.state.granted).toBe(false);
    }
  });

  it('keeps the consent when a sign-in fails while another is kept', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {}});
    expect(await Account.signIn('other', PASSWORD, '1')).toMatchObject({error: 'wrong'});
    expect(local.data[Account.ACCOUNT_KEY]).toEqual(signedIn);
    expect(local.permissions.state.granted).toBe(true);
  });

  it('takes a new account in place of the one before', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    RequestUtils.request.mockResolvedValueOnce(loginAnswer({token: 'new.token'}));
    await Account.signIn('other', PASSWORD, '1');
    expect(local.data[Account.ACCOUNT_KEY]).toMatchObject({username: 'other', token: 'new.token'});
  });

  it('keeps a VIP account\'s own host, and nothing else of the answer', async () => {
    const local = useStorage();
    RequestUtils.request.mockResolvedValueOnce(loginAnswer({base_url: 'vip-api.opensubtitles.com', user: {vip: true, allowed_downloads: 1000}}));
    await Account.signIn('someone', PASSWORD, '1');
    expect(local.data[Account.ACCOUNT_KEY]).toEqual({username: 'someone', token: 'jwt.token.sig', host: 'vip-api.opensubtitles.com'});
  });

  it('sends nothing without the user\'s consent', async () => {
    const local = useStorage(undefined, {consent: false});
    expect(await Account.signIn('someone', PASSWORD, '1')).toEqual({error: 'consent'});
    expect(RequestUtils.request).not.toHaveBeenCalled();
    expect(local.data).toEqual({});
  });

  it('is not offered without extension storage (the web build)', async () => {
    vi.stubGlobal('chrome', undefined);
    expect(await Account.signIn('someone', PASSWORD, '1')).toEqual({error: 'down'});
    expect(RequestUtils.request).not.toHaveBeenCalled();
    expect(await Account.readAccount()).toBeNull();
  });
});

describe('OpenSubtitles\' own words for a refusal', () => {
  it('are its message, else its errors, with the status', () => {
    expect(Account.refusalReason({status: 401, response: {message: 'Error, invalid username/password  ', status: 401}}))
        .toBe('OpenSubtitles: Error, invalid username/password; HTTP 401');
    expect(Account.refusalReason({status: 401, response: {errors: ['Invalid token', 7, 'expired']}}))
        .toBe('OpenSubtitles: Invalid token, expired; HTTP 401');
    expect(Account.refusalReason({status: 401, response: {message: ' ', errors: ['Invalid token']}}))
        .toBe('OpenSubtitles: Invalid token; HTTP 401');
    expect(Account.refusalReason({status: 403, response: {message: 42}})).toBe('HTTP 403');
    expect(Account.refusalReason({status: 502, response: null})).toBe('HTTP 502');
    expect(Account.refusalReason({status: 0, response: null})).toBeNull();
  });

  it('are plain text, without control or direction characters, and short', () => {
    const said = 'bad\u0000 name\n\u202Eevil\u2066 \u200Bx';
    expect(Account.refusalReason({status: 401, response: {message: said}})).toBe('OpenSubtitles: bad name evil x; HTTP 401');
    const long = Account.refusalReason({status: 401, response: {message: '\u{1F600}'.repeat(300)}});
    expect(Array.from(long.slice('OpenSubtitles: '.length, -'; HTTP 401'.length))).toHaveLength(200);
    expect(long.isWellFormed()).toBe(true);
  });
});

describe('the host a sign-in assigns', () => {
  it('is one of OpenSubtitles\' API hosts, and the default one for anything else', () => {
    expect(Account.assignedHost('api.opensubtitles.com')).toBe('api.opensubtitles.com');
    expect(Account.assignedHost('vip-api.opensubtitles.com')).toBe('vip-api.opensubtitles.com');
    expect(Account.assignedHost('https://vip-api.opensubtitles.com')).toBe('vip-api.opensubtitles.com');
    expect(Account.assignedHost('https://VIP-API.opensubtitles.com/api/v1/')).toBe('vip-api.opensubtitles.com');
    for (const hostile of [
      'evil.example',
      'vip-api.opensubtitles.com.evil.example',
      'evil.example/vip-api.opensubtitles.com',
      'http://vip-api.opensubtitles.com',
      'www.opensubtitles.com',
      'vip-api.opensubtitles.com@evil.example',
      '',
      null,
      7,
      {},
    ]) {
      expect(Account.assignedHost(hostile), String(hostile)).toBe('api.opensubtitles.com');
    }
  });

  it('is checked again when the account is read', async () => {
    useStorage({[Account.ACCOUNT_KEY]: {...signedIn, host: 'evil.example'}});
    expect(await Account.readAccount()).toBeNull();
    for (const broken of [null, 'text', {...signedIn, token: ''}, {...signedIn, token: 5}, {...signedIn, username: undefined}]) {
      useStorage({[Account.ACCOUNT_KEY]: broken});
      expect(await Account.readAccount(), JSON.stringify(broken)).toBeNull();
    }
  });
});

describe('the consent', () => {
  it('is asked at once, in the user\'s action', async () => {
    const local = useStorage(undefined, {consent: false});
    const answer = Account.askConsent();
    // Before any await: Firefox refuses a request after the click is over.
    expect(local.permissions.request).toHaveBeenCalledTimes(1);
    expect(await answer).toBe(true);
  });

  it('is no when the user declines, or Firefox refuses to ask', async () => {
    const local = useStorage(undefined, {consent: false});
    local.permissions.state.answer = false;
    expect(await Account.askConsent()).toBe(false);
    local.permissions.request.mockRejectedValueOnce(new Error('permissions.request may only be called from a user input handler'));
    expect(await Account.askConsent()).toBe(false);
    local.permissions.request.mockImplementationOnce(() => {
      throw new Error('Type error for parameter permissions');
    });
    expect(await Account.askConsent()).toBe(false);
  });

  it('not known for a moment, keeps the account and sends nothing', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    local.permissions.contains.mockRejectedValueOnce(new Error('the add-on is being updated'));
    expect(await Account.readAccount()).toBeNull();
    expect(local.data[Account.ACCOUNT_KEY]).toEqual(signedIn);
    expect(await Account.readAccount()).toEqual(signedIn);
  });

  it('withdrawn in about:addons, forgets the account', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn}, {consent: false});
    expect(await Account.readAccount()).toBeNull();
    expect(local.data).toEqual({});
  });
});

describe('the consent left on with no sign-in', () => {
  // A sign-in that ended in a player framed in a page, which cannot give the consent back.
  it('goes back when the settings page opens', async () => {
    const local = useStorage();
    await Account.releaseUnusedConsent();
    expect(local.permissions.remove).toHaveBeenCalledTimes(1);
    expect(local.permissions.state.granted).toBe(false);
  });

  it('stays with a sign-in kept, and is not asked for again when it is off', async () => {
    const kept = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    await Account.releaseUnusedConsent();
    expect(kept.permissions.state.granted).toBe(true);
    const off = useStorage({}, {consent: false});
    await Account.releaseUnusedConsent();
    expect(off.permissions.remove).not.toHaveBeenCalled();
    expect(off.permissions.request).not.toHaveBeenCalled();
  });

  it('stays when the account cannot be read: a failed read is not "nobody signed in"', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    // Firefox's storage.local.get passes no result when it fails.
    local.get = (key, callback) => setTimeout(() => callback(undefined), 0);
    await Account.releaseUnusedConsent();
    expect(local.permissions.remove).not.toHaveBeenCalled();
    expect(local.permissions.state.granted).toBe(true);
  });
});

describe('a sign-in that does not end signed in', () => {
  it('keeps nothing when the consent is withdrawn while OpenSubtitles answers', async () => {
    // In about:addons, or by another settings page that opened then and found nobody signed in.
    const local = useStorage();
    RequestUtils.request.mockImplementationOnce(async () => {
      local.permissions.state.granted = false;
      return loginAnswer();
    });
    expect(await Account.signIn('someone', PASSWORD, '1')).toEqual({error: 'consent'});
    expect(local.data).toEqual({});
    expect(local.set).not.toHaveBeenCalled();
  });

  it('gives the consent back when the request fails', async () => {
    const local = useStorage();
    RequestUtils.request.mockRejectedValueOnce(new Error('NetworkError when attempting to fetch resource.'));
    await expect(Account.signIn('someone', PASSWORD, '1')).rejects.toThrow('NetworkError');
    expect(local.data).toEqual({});
    expect(local.permissions.state.granted).toBe(false);
  });

  it('gives the consent back when the account cannot be written', async () => {
    const local = useStorage();
    RequestUtils.request.mockResolvedValueOnce(loginAnswer());
    local.set.mockRejectedValueOnce(new Error('QuotaExceededError'));
    await expect(Account.signIn('someone', PASSWORD, '1')).rejects.toThrow('QuotaExceededError');
    expect(local.permissions.state.granted).toBe(false);
  });

  it('keeps the consent of another sign-in kept, when the request fails', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    RequestUtils.request.mockRejectedValueOnce(new Error('NetworkError'));
    await expect(Account.signIn('other', PASSWORD, '1')).rejects.toThrow('NetworkError');
    expect(local.data[Account.ACCOUNT_KEY]).toEqual(signedIn);
    expect(local.permissions.state.granted).toBe(true);
  });
});

describe('a player framed in a page, without the permissions API', () => {
  it('uses the account kept: it is kept only while the consent stands', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn}, {framed: true});
    expect(Account.canAskConsent()).toBe(false);
    expect(await Account.readAccount()).toEqual(signedIn);
    expect(local.data[Account.ACCOUNT_KEY]).toEqual(signedIn);
  });

  it('never sends a password', async () => {
    useStorage(undefined, {framed: true});
    expect(await Account.askConsent()).toBe(false);
    expect(await Account.signIn('someone', PASSWORD, '1')).toEqual({error: 'consent'});
    expect(RequestUtils.request).not.toHaveBeenCalled();
  });
});

describe('the background\'s watch on the consent', () => {
  it('forgets the account when the user withdraws the consent', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    Account.watchConsent();
    await vi.waitFor(() => expect(local.permissions.contains).toHaveBeenCalled());
    expect(local.data[Account.ACCOUNT_KEY]).toEqual(signedIn);
    local.permissions.withdraw({permissions: ['proxy'], origins: []});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(local.data[Account.ACCOUNT_KEY]).toEqual(signedIn);
    local.permissions.withdraw({permissions: [], origins: [], data_collection: ['authenticationInfo']});
    await vi.waitFor(() => expect(local.data).toEqual({}));
  });

  it('forgets it at start when the consent went while the background slept', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn}, {consent: false});
    Account.watchConsent();
    await vi.waitFor(() => expect(local.data).toEqual({}));
  });
});

describe('signing out', () => {
  it('forgets the token, then ends it on the account\'s host', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: {...signedIn, host: 'vip-api.opensubtitles.com'}});
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: null});
    await Account.signOut('1');
    expect(local.data).toEqual({});
    const sent = RequestUtils.request.mock.calls[0][0];
    expect(sent.method).toBe('DELETE');
    expect(sent.url).toBe('https://vip-api.opensubtitles.com/api/v1/logout');
    expect(sent.headers.Authorization).toBe('Bearer old.token');
    // And gives the consent back: the next sign-in asks again.
    expect(local.permissions.state.granted).toBe(false);
  });

  it('sends no token once the consent is withdrawn', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn}, {consent: false});
    await Account.signOut('1');
    expect(local.data).toEqual({});
    expect(RequestUtils.request).not.toHaveBeenCalled();
  });

  it('forgets the token when OpenSubtitles cannot be reached', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    RequestUtils.request.mockRejectedValueOnce(new Error('offline'));
    await Account.signOut('1');
    expect(local.data).toEqual({});
  });

  it('asks nothing when nobody is signed in', async () => {
    useStorage();
    await Account.signOut('1');
    expect(RequestUtils.request).not.toHaveBeenCalled();
  });
});

describe('staying signed in', () => {
  const kept = {...signedIn, password: PASSWORD};

  it('keeps the password with the token only when asked', async () => {
    const local = useStorage();
    RequestUtils.request.mockResolvedValueOnce(loginAnswer());
    const answer = await Account.signIn('someone', PASSWORD, '1', true);
    const account = {username: 'someone', token: 'jwt.token.sig', host: 'api.opensubtitles.com', password: PASSWORD};
    expect(answer).toEqual({account});
    expect(local.data).toEqual({[Account.ACCOUNT_KEY]: account});
    expect(await Account.readAccount()).toEqual(account);
  });

  it('signs in again with the password kept, and keeps it', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: kept});
    const fresh = 'fresh.token';
    RequestUtils.request.mockResolvedValueOnce(loginAnswer({token: fresh}));
    const renewed = {...kept, token: fresh};
    expect(await Account.renewSignIn(kept, '1')).toEqual({account: renewed, ended: false});
    const sent = RequestUtils.request.mock.calls[0][0];
    expect(sent.url).toBe('https://api.opensubtitles.com/api/v1/login');
    expect(JSON.parse(sent.data)).toEqual({username: 'someone', password: PASSWORD});
    expect(local.data).toEqual({[Account.ACCOUNT_KEY]: renewed});
  });

  it('forgets a sign-in without a password, but not a newer one, and sends nothing', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    expect(await Account.renewSignIn({...signedIn, token: 'older.token'}, '1')).toEqual({account: null, ended: true});
    expect(local.data[Account.ACCOUNT_KEY]).toEqual(signedIn);
    // The newer one keeps the consent.
    expect(local.permissions.state.granted).toBe(true);
    expect(await Account.renewSignIn(signedIn, '1')).toEqual({account: null, ended: true});
    expect(local.data).toEqual({});
    expect(local.permissions.state.granted).toBe(false);
    expect(RequestUtils.request).not.toHaveBeenCalled();
  });

  it('forgets the password when OpenSubtitles refuses it', async () => {
    for (const status of [401, 403, 400]) {
      const local = useStorage({[Account.ACCOUNT_KEY]: kept});
      RequestUtils.request.mockResolvedValueOnce({status, response: {message: 'Error, invalid username/password'}});
      expect(await Account.renewSignIn(kept, '1'), String(status)).toEqual({account: null, ended: true});
      expect(local.data).toEqual({});
      expect(local.permissions.state.granted).toBe(false);
    }
  });

  it('keeps it to try again when OpenSubtitles cannot be asked now', async () => {
    for (const result of [{status: 429, response: {}}, {status: 0, response: null}, {status: 502, response: null}]) {
      const local = useStorage({[Account.ACCOUNT_KEY]: kept});
      RequestUtils.request.mockResolvedValueOnce(result);
      expect(await Account.renewSignIn(kept, '1'), JSON.stringify(result)).toEqual({account: null, ended: false});
      expect(local.data).toEqual({[Account.ACCOUNT_KEY]: kept});
    }
  });

  it('does not bring back an account signed out, or replace one signed in, meanwhile', async () => {
    const newer = {...signedIn, token: 'newer.token'};
    for (const meanwhile of [undefined, newer]) {
      const local = useStorage({[Account.ACCOUNT_KEY]: kept});
      RequestUtils.request.mockImplementationOnce(async () => {
        if (meanwhile) local.data[Account.ACCOUNT_KEY] = meanwhile;
        else delete local.data[Account.ACCOUNT_KEY];
        return loginAnswer({token: 'fresh.token'});
      });
      expect(await Account.renewSignIn(kept, '1')).toEqual({account: meanwhile ?? null, ended: false});
      expect(local.data[Account.ACCOUNT_KEY]).toEqual(meanwhile);
    }
  });

  it('signs in once for requests at the same time', async () => {
    useStorage({[Account.ACCOUNT_KEY]: kept});
    RequestUtils.request.mockResolvedValueOnce(loginAnswer({token: 'fresh.token'}));
    const [first, second] = await Promise.all([Account.renewSignIn(kept, '1'), Account.renewSignIn(kept, '1')]);
    expect(RequestUtils.request).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(first.account.token).toBe('fresh.token');
  });

  it('sends the password only while the consent stands, and without a permissions API', async () => {
    const withdrawn = useStorage({[Account.ACCOUNT_KEY]: kept}, {consent: false});
    expect(await Account.renewSignIn(kept, '1')).toEqual({account: null, ended: true});
    expect(withdrawn.data).toEqual({});
    expect(RequestUtils.request).not.toHaveBeenCalled();

    useStorage({[Account.ACCOUNT_KEY]: kept}, {framed: true});
    RequestUtils.request.mockResolvedValueOnce(loginAnswer({token: 'fresh.token'}));
    expect((await Account.renewSignIn(kept, '1')).account.token).toBe('fresh.token');
  });
});

describe('a request on the account', () => {
  const kept = {...signedIn, password: PASSWORD};
  const ok = {status: 200, response: {}};

  it('signs in again and sends once more after a 401', async () => {
    useStorage({[Account.ACCOUNT_KEY]: kept});
    RequestUtils.request.mockResolvedValueOnce(loginAnswer({token: 'fresh.token'}));
    const send = vi.fn().mockResolvedValueOnce({status: 401, response: {}}).mockResolvedValueOnce(ok);
    const sent = await Account.sendSignedIn(kept, '1', send);
    expect(send.mock.calls.map(([account]) => account.token)).toEqual(['old.token', 'fresh.token']);
    expect(sent.result).toBe(ok);
  });

  it('goes without the account when it cannot stay signed in, and says it ended', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    const send = vi.fn().mockResolvedValueOnce({status: 401, response: {}}).mockResolvedValueOnce(ok);
    expect(await Account.sendSignedIn(signedIn, '1', send)).toEqual({result: ok, account: null, ended: true});
    expect(send.mock.calls.map(([account]) => account)).toEqual([signedIn, null]);
    expect(local.data).toEqual({});
  });

  it('sends once without an account, a 401 or not', async () => {
    useStorage();
    const send = vi.fn(async () => ({status: 401, response: {}}));
    expect(await Account.sendSignedIn(null, '1', send)).toEqual({result: {status: 401, response: {}}, account: null, ended: false});
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('the downloads left', () => {
  it('are read with the token', async () => {
    useStorage({[Account.ACCOUNT_KEY]: signedIn});
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 17, vip: false}}});
    expect(await Account.downloadsLeft(signedIn, '1')).toEqual({remaining: 17, allowed: 20, resetAt: null, account: signedIn});
    const sent = RequestUtils.request.mock.calls[0][0];
    expect(sent.url).toBe('https://api.opensubtitles.com/api/v1/infos/user');
    expect(sent.headers.Authorization).toBe('Bearer old.token');
  });

  it('say when the sign-in expired, and forget it', async () => {
    const local = useStorage({[Account.ACCOUNT_KEY]: signedIn});
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {errors: ['Invalid token'], status: 401}});
    expect(await Account.downloadsLeft(signedIn, '1')).toEqual({expired: true});
    expect(local.data).toEqual({});
  });

  it('are read on a sign-in made again, when the password is kept', async () => {
    const kept = {...signedIn, password: PASSWORD};
    useStorage({[Account.ACCOUNT_KEY]: kept});
    RequestUtils.request.mockResolvedValueOnce({status: 401, response: {errors: ['Invalid token'], status: 401}});
    RequestUtils.request.mockResolvedValueOnce(loginAnswer({token: 'fresh.token'}));
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 19}}});
    expect(await Account.downloadsLeft(kept, '1')).toEqual({remaining: 19, allowed: 20, resetAt: null, account: {...kept, token: 'fresh.token'}});
    expect(RequestUtils.request.mock.calls[2][0].headers.Authorization).toBe('Bearer fresh.token');
  });

  // OpenSubtitles counts the UTC day, not 24 hours from a download: a user saw the count still down the next morning
  // (#900). A download's answer says when they come back.
  it('say when they come back, once some were used', async () => {
    const at = Date.now() + 3 * 3600e3;
    useStorage({[Account.ACCOUNT_KEY]: signedIn, [Account.RESET_KEY]: at});
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 18}}});
    expect(await Account.downloadsLeft(signedIn, '1')).toEqual({remaining: 18, allowed: 20, resetAt: at, account: signedIn});
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 20}}});
    expect((await Account.downloadsLeft(signedIn, '1')).resetAt).toBeNull();
  });

  it('say nothing of a time that is past', async () => {
    useStorage({[Account.ACCOUNT_KEY]: signedIn, [Account.RESET_KEY]: Date.now() - 1000});
    RequestUtils.request.mockResolvedValueOnce({status: 200, response: {data: {allowed_downloads: 20, remaining_downloads: 18}}});
    expect((await Account.downloadsLeft(signedIn, '1')).resetAt).toBeNull();
  });

  it('keep the time that a download answer gives, and nothing else', async () => {
    const local = useStorage({});
    await Account.noteDownloadsReset('2026-12-06T23:59:59.000Z');
    expect(local.data[Account.RESET_KEY]).toBe(Date.parse('2026-12-06T23:59:59.000Z'));
    for (const value of [undefined, null, 'soon', 12345]) await Account.noteDownloadsReset(value);
    expect(local.data[Account.RESET_KEY]).toBe(Date.parse('2026-12-06T23:59:59.000Z'));
  });

  it('are unknown for any other answer', async () => {
    useStorage({[Account.ACCOUNT_KEY]: signedIn});
    for (const result of [
      {status: 0, response: null},
      {status: 500, response: {}},
      {status: 200, response: {data: {}}},
      {status: 200, response: {data: {allowed_downloads: 'x', remaining_downloads: 3}}},
    ]) {
      RequestUtils.request.mockResolvedValueOnce(result);
      expect(await Account.downloadsLeft(signedIn, '1'), JSON.stringify(result)).toBeNull();
    }
  });
});
