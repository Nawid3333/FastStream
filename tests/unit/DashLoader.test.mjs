import fs from 'node:fs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DASHLoaderFactory as dashLoaderFactory, lowLatencyLoaderFactory} from '../../chrome/player/players/dash/DashLoader.mjs';
import {DashFragment} from '../../chrome/player/players/dash/DashFragment.mjs';
import {DownloadEntry} from '../../chrome/player/network/DownloadEntry.mjs';
import {DownloadStatus} from '../../chrome/player/enums/DownloadStatus.mjs';
import {PLAYBACK_PRIORITY} from '../../chrome/player/network/StandardDownloader.mjs';

// DashLoader hands dash.js's requests to the download manager, each URL as dash.js has it (`%` as
// written).

/**
 * HTTPLoader's own ends of a request, as dash.js puts them in its customData for the loader:
 * onloadend once the answer is in the response, onabort.
 * @return {{onloadend: Function, onabort: Function}}
 */
const ends = () => ({onloadend: vi.fn(), onabort: vi.fn()});

/**
 * How dash.js heard a request end, as its HTTPLoader would take it: an abort, the answer (its
 * CommonMediaResponse a 2xx), an error (anything else), or not yet.
 * @param {Object} request - What dash.js handed the loader.
 * @param {Object} response - The CommonMediaResponse it handed with it.
 * @return {'abort'|'success'|'error'|'-'}
 */
function heardOf(request, response) {
  if (request.customData.onabort.mock.calls.length) return 'abort';
  if (!request.customData.onloadend.mock.calls.length) return '-';
  return response.status >= 200 && response.status <= 299 ? 'success' : 'error';
}

/** As much of dash.js as a segment without a place in the store is asked for with. */
const dashOf = (dynamic, periods) => ({isDynamic: () => dynamic, getStreamController: () => ({getStreams: () => Array(periods)})});

/** The priority the last loadManifest asked the download manager for. */
let manifestPriority;

/**
 * Loads one manifest request through DashLoader.
 * @param {string} url - The URL dash.js asks for.
 * @return {Object} What the download manager was asked for.
 */
function loadManifest(url) {
  const getFile = vi.fn(() => ({abort() {}}));
  const player = {
    source: {headers: {}},
    loadedManifests: new Set(),
    getClient: () => ({downloadManager: {getFile, getIdentifier: (details) => details.url, forgetCompletedFile: vi.fn()}}),
  };
  dashLoaderFactory(player)().load({
    url,
    method: 'GET',
    headers: {},
    customData: {
      request: {type: 'MPD', responseType: 'text'},
      ...ends(),
    },
  }, {status: 0});
  expect(getFile).toHaveBeenCalledTimes(1);
  manifestPriority = getFile.mock.calls[0][2];
  return getFile.mock.calls[0][0];
}

// A spy a failed test left behind would silence the files' later tests.
afterEach(() => {
  vi.restoreAllMocks();
});

describe('DashLoader URLs', () => {
  it('requests a URL with a lone % as it is', () => {
    expect(loadManifest('http://127.0.0.1/show/100%.mpd').url).toBe('http://127.0.0.1/show/100%.mpd');
    expect(loadManifest('http://127.0.0.1/a.mpd?p=5%zz').url).toBe('http://127.0.0.1/a.mpd?p=5%zz');
  });

  it('requests an escaped URL as it is, its signature too', () => {
    expect(loadManifest('http://127.0.0.1/a.mpd?sig=a%252Fb').url).toBe('http://127.0.0.1/a.mpd?sig=a%252Fb');
    expect(loadManifest('http://127.0.0.1/my%20show.mpd').url).toBe('http://127.0.0.1/my%20show.mpd');
  });
});

describe('DashLoader downloads', () => {
  // A DASH download with no postProcessor keeps no second copy of its pieces while it loads.
  it('keeps no pieces of what it loads, and passes the answer on as it came', async () => {
    const details = loadManifest('http://127.0.0.1/a.mpd');
    const entry = new DownloadEntry(details);
    entry.status = DownloadStatus.DOWNLOAD_INITIATED;
    entry.onChunk(new Uint8Array([1, 2]), 0, {status: 200});
    expect(entry.pieces).toBe(null);
    const response = {url: details.url, status: 200, headers: {}, data: 'mpd'};
    expect(await details.postProcessor(entry, response)).toBe(response);
  });

  // dash.js asks for the manifest to play on (a live one again and again): at the default
  // priority, a tab giving the line to another (setYield) cancelled it.
  it('asks for the manifest at the priority playback has', () => {
    loadManifest('http://127.0.0.1/a.mpd');
    expect(manifestPriority).toBe(PLAYBACK_PRIORITY);
  });
});

describe('DashLoader and DashFragment, one segment through both paths', () => {
  // The "Fragment not found" fallback stores under the URL as dash.js has it: no second download.
  const SEGMENT_URL = 'http://127.0.0.1/seg%20one.m4s';

  /**
   * A request dash.js makes for segment 7 of the video representation.
   * @param {string} url - The segment's address, as the manifest writes it.
   * @return {Object}
   */
  function dashRequest(url) {
    return {
      url,
      method: 'GET',
      headers: {},
      customData: {
        request: {
          type: 'MediaSegment',
          index: 7,
          startTime: 14,
          responseType: 'arraybuffer',
          url,
          representation: {id: 'v1', adaptation: {type: 'video'}},
        },
        ...ends(),
      },
    };
  }

  it('keeps no copy of a segment the store has no place for in a live stream, or in one of several periods', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const forgottenIn = async (dynamic, periods) => {
      const getFile = vi.fn(() => ({abort() {}}));
      const forgetCompletedFile = vi.fn();
      const player = {
        source: {headers: {}},
        client: {getFragment: () => null, getFragments: () => []},
        dash: dashOf(dynamic, periods),
        getClient: () => ({downloadManager: {getFile, forgetCompletedFile}}),
      };
      const [request, response] = [dashRequest(SEGMENT_URL), {status: 0}];
      dashLoaderFactory(player)().load(request, response);
      // The player may be gone by the time it comes.
      player.dash = null;
      await getFile.mock.calls[0][1].onSuccess({responseURL: SEGMENT_URL, getDataFromBlob: async () => new ArrayBuffer(1)}, null);
      expect(heardOf(request, response)).toBe('success');
      return forgetCompletedFile.mock.calls.map(([details]) => details.url);
    };
    const {url} = new DashFragment({...dashRequest(SEGMENT_URL).customData.request, level: 'video-v1', duration: 4}).getContext();
    expect(await forgottenIn(true, 1)).toEqual([url]);
    expect(await forgottenIn(false, 4)).toEqual([url]);
    // The race above: its place comes with the manifest's segments, and takes this download over.
    expect(await forgottenIn(false, 1)).toEqual([]);
  });

  it('names the segment as the store does, so its bytes are not downloaded twice', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getFile = vi.fn(() => ({abort() {}}));
    const player = {
      source: {headers: {}},
      // The store does not have the segment yet: the race the fallback is for.
      client: {getFragment: () => null, getFragments: () => []},
      dash: dashOf(false, 1),
      getClient: () => ({downloadManager: {getFile}}),
    };
    dashLoaderFactory(player)().load(dashRequest(SEGMENT_URL));
    const stored = new DashFragment({...dashRequest(SEGMENT_URL).customData.request, level: 'video-v1', duration: 4});
    expect(getFile.mock.calls[0][0].url).toBe(stored.getContext().url);
  });

  it('takes a range with no end ("first-") to the file\'s end, on both paths', () => {
    // its end is not NaN: a Range is sent
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getFile = vi.fn(() => ({abort() {}}));
    const player = {
      source: {headers: {}},
      client: {getFragment: () => null, getFragments: () => []},
      dash: dashOf(false, 1),
      getClient: () => ({downloadManager: {getFile}}),
    };
    const request = dashRequest('http://127.0.0.1/v1.mp4');
    request.customData.request.range = '52000-';
    dashLoaderFactory(player)().load(request);
    const stored = new DashFragment({...request.customData.request, level: 'video-v1', duration: 4});
    for (const context of [getFile.mock.calls[0][0], stored.getContext()]) {
      expect([context.rangeStart, context.rangeEnd]).toEqual([52000, undefined]);
    }
  });
});

describe('DashLoader, a segment that keeps failing', () => {
  // A dead segment (an expired token's 403) ends in an error, not endless retries behind a spinner.

  /**
   * A player whose store holds every segment, with the download's callbacks recorded.
   * @return {Object}
   */
  function makeSegmentPlayer() {
    const requestFragment = vi.fn(() => ({abort() {}}));
    const player = {
      source: {headers: {}},
      loadedManifests: new Set(),
      emit: vi.fn(),
      client: {getFragment: () => ({request: {url: 'http://127.0.0.1/seg7.m4s'}}), getFragments: () => []},
      fragmentRequester: {requestFragment},
      dash: dashOf(false, 1),
      getClient: () => ({downloadManager: {getFile: vi.fn(() => ({abort() {}}))}}),
    };
    return {player, requestFragment};
  }

  /**
   * A request dash.js makes for media segment 7 of the video representation.
   * @return {Object}
   */
  function segmentRequest() {
    return {
      url: 'http://127.0.0.1/seg7.m4s',
      method: 'GET',
      headers: {},
      customData: {
        request: {
          type: 'MediaSegment',
          index: 7,
          startTime: 14,
          responseType: 'arraybuffer',
          url: 'http://127.0.0.1/seg7.m4s',
          representation: {id: 'v1', adaptation: {type: 'video'}},
        },
        ...ends(),
      },
    };
  }

  it('reports it as an abort twice, then as an error the player shows', () => {
    const {player, requestFragment} = makeSegmentPlayer();
    const load = dashLoaderFactory(player)();
    const heard = [];
    for (let n = 0; n < 4; n++) {
      const request = segmentRequest();
      const response = {status: 0};
      load.load(request, response);
      requestFragment.mock.calls[n][1].onFail({});
      heard.push(heardOf(request, response));
    }
    expect(heard).toEqual(['abort', 'abort', 'error', 'error']);
    expect(player.emit).toHaveBeenCalledWith('error', expect.stringContaining('video-v1:7'));
  });

  it('ends the search for a single file\'s index at its first failure: dash.js asks once and hears of no abort', () => {
    const getFile = vi.fn(() => ({abort() {}}));
    const {player} = makeSegmentPlayer();
    player.client.getFragment = () => null;
    player.getClient = () => ({downloadManager: {getFile}});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = dashLoaderFactory(player)();
    // As SegmentBaseLoader asks: no number, and no init data known yet.
    const searched = {id: 'de', adaptation: {type: 'audio'}, hasInitialization: () => false};
    const known = {...searched, hasInitialization: () => true};
    const heard = [
      ['InitializationSegment', searched, NaN],
      ['MediaSegment', known, NaN],
      ['InitializationSegment', known, NaN],
      ['MediaSegment', known, 3],
    ].map(([type, representation, index], n) => {
      const request = segmentRequest();
      Object.assign(request.customData.request, {type, representation, index});
      const response = {status: 0};
      load.load(request, response);
      getFile.mock.calls[n][1].onFail({});
      return heardOf(request, response);
    });
    expect(heard).toEqual(['error', 'error', 'abort', 'abort']);
    expect(player.emit).not.toHaveBeenCalled();
  });

  it('starts counting again once the segment has loaded', () => {
    const {player, requestFragment} = makeSegmentPlayer();
    const load = dashLoaderFactory(player)();
    const outcomes = ['fail', 'fail', 'success', 'fail', 'fail'];
    const heard = outcomes.map((outcome, n) => {
      const request = segmentRequest();
      const response = {status: 0};
      load.load(request, response);
      if (outcome === 'fail') {
        requestFragment.mock.calls[n][1].onFail({});
      } else {
        requestFragment.mock.calls[n][1].onSuccess({responseURL: request.url}, new ArrayBuffer(1));
      }
      return heardOf(request, response);
    });
    expect(heard).toEqual(['abort', 'abort', 'success', 'abort', 'abort']);
    expect(player.emit).not.toHaveBeenCalled();
  });

  it('counts the next period\'s segment at the same place on its own', () => {
    // failures are counted per period
    const {player, requestFragment} = makeSegmentPlayer();
    let url = 'http://127.0.0.1/seg7.m4s';
    player.client.getFragment = () => ({request: {url}});
    const load = dashLoaderFactory(player)();
    const heard = [];
    for (const next of ['http://127.0.0.1/seg7.m4s', 'http://127.0.0.1/seg7.m4s', 'http://127.0.0.1/p2/seg7.m4s']) {
      url = next;
      const request = segmentRequest();
      request.url = request.customData.request.url = next;
      const response = {status: 0};
      load.load(request, response);
      requestFragment.mock.calls.at(-1)[1].onFail({});
      heard.push(heardOf(request, response));
    }
    expect(heard).toEqual(['abort', 'abort', 'abort']);
    expect(player.emit).not.toHaveBeenCalled();
  });

  it('ends a request whose loading threw, instead of leaving dash.js waiting for it', () => {
    const {player} = makeSegmentPlayer();
    player.client.getFragment = () => {
      throw new Error('store gone');
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const request = segmentRequest();
    const response = {status: 0};
    dashLoaderFactory(player)().load(request, response);
    expect(request.customData.onloadend).toHaveBeenCalledTimes(1);
    expect(heardOf(request, response)).toBe('error');
  });
});

describe('dash.js\'s own loader of low-latency segments', () => {
  it('gets no local address a stream of the internet names', () => {
    const load = vi.fn();
    const loader = lowLatencyLoaderFactory({source: {url: 'https://cdn.example/a.mpd'}}).call({parent: {load}});
    const local = {url: 'http://192.168.1.1/1.m4s', customData: ends()};
    const answer = {status: 0};
    loader.load(local, answer);
    expect(load).not.toHaveBeenCalled();
    expect(heardOf(local, answer)).toBe('error');

    const segment = {url: 'https://cdn.example/1.m4s', customData: ends()};
    loader.load(segment, answer);
    expect(load).toHaveBeenCalledExactlyOnceWith(segment, answer);
  });
});

describe('DashLoader, how a request ends for dash.js', () => {
  // dash.js's stock HTTPLoader gives the loader the request's ends: customData.onloadend and
  // onabort.

  /**
   * A player whose store holds segment 7, and a request for it.
   * @return {Object}
   */
  function segment() {
    const requestFragment = vi.fn(() => ({abort() {}}));
    const player = {
      source: {headers: {}},
      emit: vi.fn(),
      client: {getFragment: () => ({request: {url: 'http://127.0.0.1/seg7.m4s'}}), getFragments: () => []},
      fragmentRequester: {requestFragment},
    };
    const request = {
      url: 'http://127.0.0.1/seg7.m4s',
      method: 'GET',
      headers: {},
      customData: {
        request: {
          type: 'MediaSegment',
          index: 7,
          startTime: 14,
          responseType: 'arraybuffer',
          url: 'http://127.0.0.1/seg7.m4s',
          representation: {id: 'v1', adaptation: {type: 'video'}},
        },
        ...ends(),
      },
    };
    const response = {status: 0};
    dashLoaderFactory(player)().load(request, response);
    return {callbacks: requestFragment.mock.calls[0][1], request, response};
  }

  it('puts the answer in dash.js\'s response before onloadend', () => {
    const {callbacks, request, response} = segment();
    const data = new ArrayBuffer(4);
    request.customData.onloadend.mockImplementation(() => {
      // What HTTPLoader reads in its onloadend.
      expect(response).toMatchObject({status: 200, data, url: 'http://127.0.0.1/moved/seg7.m4s'});
    });
    callbacks.onSuccess({responseURL: 'http://127.0.0.1/moved/seg7.m4s'}, data);
    expect(request.customData.onloadend).toHaveBeenCalledTimes(1);
    expect(request.customData.onabort).not.toHaveBeenCalled();
  });

  it('tells an abort through onabort, and nothing else', () => {
    const {callbacks, request} = segment();
    callbacks.onAbort({});
    expect(request.customData.onabort).toHaveBeenCalledTimes(1);
    expect(request.customData.onloadend).not.toHaveBeenCalled();
  });

  it('tells nothing of a request dash.js has aborted itself (its abort takes onloadend away)', () => {
    const {callbacks, request} = segment();
    request.customData.onloadend = undefined;
    expect(() => callbacks.onSuccess({responseURL: request.url}, new ArrayBuffer(1))).not.toThrow();
  });
});

describe('dash.js\'s HTTPLoader, what DashLoader relies on', () => {
  // DashLoader ends requests through dash.js's own, unpatched HTTPLoader (endsOf). An update of
  // dash.js that changes how HTTPLoader takes a loader's answer fails here, in its own PR.
  const dash = fs.readFileSync(new URL('../../node_modules/dashjs/dist/modern/esm/dash.all.debug.js', import.meta.url), 'utf8');
  /**
   * A webpack module's code: not its comments (a patch that cut code out could leave it there
   * as comments), its whitespace made single spaces.
   * @param {string} name - Its source path in the bundle.
   * @return {string}
   */
  const codeOf = (name) => {
    const start = dash.indexOf(`"${name}":`);
    expect(start, name).toBeGreaterThan(0);
    return dash.slice(start, dash.indexOf('\n/***/ "./', start + 1))
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, ' ');
  };
  const httpLoader = codeOf('./src/streaming/net/HTTPLoader.js');

  it('hands the loader the request and its response', () => {
    expect(httpLoader).toContain('loader.load(httpRequest, httpResponse);');
  });

  it('puts its own ends of the request in customData', () => {
    expect(httpLoader).toContain('httpRequest.customData.onloadend = _onloadend;');
    expect(httpLoader).toContain('httpRequest.customData.onabort = _onabort;');
  });

  it('takes a 2xx with a body as the answer, and passes its data and URL on', () => {
    expect(httpLoader).toContain('commonMediaResponse.status >= 200 && commonMediaResponse.status <= 299');
    expect(httpLoader).toContain('config.success(commonMediaResponse.data, commonMediaResponse.statusText, commonMediaResponse.url);');
  });

  it('retries as many times as its settings say for the request\'s type (DashPlayer sets 0)', () => {
    expect(httpLoader).toMatch(/getRetryAttemptsForType\(config\.request\.type\)/);
    expect(httpLoader).toContain('if (remainingAttempts > 0) {');
    // DashPlayer zeroes every key of streaming.retryAttempts: a release that read retries from
    // elsewhere would bring dash.js's own 3 back without a word.
    expect(codeOf('./src/streaming/models/MediaPlayerModel.js')).toContain('settings.get().streaming.retryAttempts[type]');
  });

  it('aborts a request through the loader\'s customData.abort, onabort left to tell it', () => {
    // DashLoader's abort: its download's onAbort calls customData.onabort (endsOf). HTTPLoader's
    // abort takes onloadend and onprogress away first, not onabort.
    expect(httpLoader).toContain('reqData.onloadend = reqData.onprogress = undefined;');
    expect(httpLoader).toContain('reqData.abort();');
    expect(httpLoader).not.toMatch(/onabort = (undefined|null)/);
  });

  it('hears of no abort where it looks for a single file\'s index (isIndexSearch)', () => {
    const loader = codeOf('./src/dash/SegmentBaseLoader.js');
    expect(loader.match(/urlLoader\.load\(\{ request: request, success: onload, error: onerror \}\);/g)).toHaveLength(2);
    expect(loader.match(/urlLoader\.load\(/g)).toHaveLength(2);
  });
});

describe('DashLoader, a manifest of several periods', () => {
  // Segment keys include the period: period 2's first segment is not period 1's from the store.

  /**
   * A request dash.js makes for segment 0 of representation 1 of a period.
   * @param {string} url - The segment's address in that period.
   * @param {string} [range] - Its byte range, for a SegmentBase representation.
   * @return {Object}
   */
  function firstSegment(url, range) {
    return {
      url,
      method: 'GET',
      headers: {},
      customData: {
        request: {
          type: 'MediaSegment',
          index: 0,
          startTime: 600,
          responseType: 'arraybuffer',
          url,
          range,
          representation: {id: '1', adaptation: {type: 'video'}},
        },
        ...ends(),
      },
    };
  }

  /**
   * A player whose store holds period 1's segment 0 of representation 1.
   * @param {Object} stored - The stored fragment's request.
   * @return {Object}
   */
  function makePlayer(stored) {
    const requestFragment = vi.fn(() => ({abort() {}}));
    const getFile = vi.fn(() => ({abort() {}}));
    const getFragment = vi.fn(() => ({request: stored}));
    const player = {
      source: {headers: {}},
      loadedManifests: new Set(),
      emit: vi.fn(),
      client: {getFragment, getFragments: () => []},
      dash: dashOf(false, 2),
      fragmentRequester: {requestFragment},
      getClient: () => ({downloadManager: {getFile}}),
    };
    return {player, requestFragment, getFile, getFragment};
  }

  it('downloads the next period\'s segment, not the stored one of this period', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {player, requestFragment, getFile, getFragment} = makePlayer({url: 'http://127.0.0.1/p1/v1-0.m4s'});
    dashLoaderFactory(player)().load(firstSegment('http://127.0.0.1/p2/v1-0.m4s'));
    warn.mockRestore();

    expect(getFragment).toHaveBeenCalledWith('video-1', 0);
    expect(requestFragment).not.toHaveBeenCalled();
    expect(getFile).toHaveBeenCalledTimes(1);
    expect(getFile.mock.calls[0][0].url).toBe('http://127.0.0.1/p2/v1-0.m4s');
    // A segment from the store is asked for at playback's priority: not cancelled by a seek or a
    // yield.
    expect(getFile.mock.calls[0][2]).toBe(PLAYBACK_PRIORITY);
  });

  it('tells segments of one file apart by their byte range', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {player, requestFragment, getFile} = makePlayer({url: 'http://127.0.0.1/v1.mp4', range: '900-1899'});
    dashLoaderFactory(player)().load(firstSegment('http://127.0.0.1/v1.mp4', '52000-60999'));
    warn.mockRestore();

    expect(requestFragment).not.toHaveBeenCalled();
    expect(getFile.mock.calls[0][0].rangeStart).toBe(52000);
  });

  it('serves the stored segment for a request for its own bytes', () => {
    const {player, requestFragment, getFile} = makePlayer({url: 'http://127.0.0.1/v1.mp4', range: '900-1899'});
    dashLoaderFactory(player)().load(firstSegment('http://127.0.0.1/v1.mp4', '900-1899'));

    expect(requestFragment).toHaveBeenCalledTimes(1);
    expect(getFile).not.toHaveBeenCalled();
  });
});

describe('DashLoader, what dash.js calls on it', () => {
  // DashLoader has every method of dash.js's XHRLoader (read from the npm file):
  // resetInitialSettings and any added later.
  const dash = fs.readFileSync(new URL('../../node_modules/dashjs/dist/modern/esm/dash.all.debug.js', import.meta.url), 'utf8');
  const opening = dash.indexOf('instance = {', dash.indexOf('function XHRLoader() {'));
  const methods = dash.slice(opening + 'instance = {'.length, dash.indexOf('};', opening))
      .split(',').map((name) => name.trim()).filter(Boolean);

  it('knows the methods of dash.js\'s XHRLoader', () => {
    expect(methods).toEqual(['load', 'abort', 'getXhr', 'reset', 'resetInitialSettings']);
  });

  it('has each of them', () => {
    const loader = dashLoaderFactory({})();
    for (const name of methods) {
      expect(typeof loader[name], name).toBe('function');
    }
  });

  it('lets dash.js reset it after a decode error', () => {
    const loader = dashLoaderFactory({})();
    expect(() => loader.resetInitialSettings()).not.toThrow();
    expect(() => loader.reset()).not.toThrow();
    expect(loader.getXhr()).toBeNull();
  });
});
