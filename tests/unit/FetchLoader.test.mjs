import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {FetchLoader, fetchPriorityOf, isRefusal, retryAfterMs} from '../../chrome/player/network/FetchLoader.mjs';
import {PageFetch} from '../../chrome/player/network/PageFetch.mjs';

// FetchLoader is the network primitive for HLS, DASH and MP4 loads: its retry, backoff, timeout and
// abort state machine.

/** Builds a config object matching StandardDownloader's defaults, small enough to keep tests fast. */
function makeConfig(overrides) {
  return {
    timeout: 1000,
    maxRetry: 3,
    retryDelay: 100,
    maxRetryDelay: 800,
    ...overrides,
  };
}

/** Builds a request object matching what DownloadEntry.getRequest() produces. */
function makeRequest(overrides) {
  return {
    url: 'https://example.com/fragment.ts',
    responseType: 'arraybuffer',
    headers: {},
    ...overrides,
  };
}

/** Collects every callback invocation FetchLoader makes, in order. */
function makeCallbackRecorder() {
  const calls = [];
  return {
    calls,
    onSuccess: (...args) => calls.push({type: 'onSuccess', args}),
    onError: (...args) => calls.push({type: 'onError', args}),
    onProgress: (...args) => calls.push({type: 'onProgress', args}),
    onTimeout: (...args) => calls.push({type: 'onTimeout', args}),
  };
}

/** A fetch() mock that resolves with a real Response, once, for every call. */
function fetchResolving(body, init) {
  return vi.fn(async () => new Response(body, init));
}

/**
 * A fetch() mock whose returned promise never settles on its own, but
 * rejects with an AbortError as soon as the passed-through AbortSignal
 * fires - the same contract a real fetch() honours for an aborted request.
 */
function fetchHangingUntilAborted() {
  return vi.fn((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    });
  }));
}

describe('FetchLoader', () => {
  beforeEach(() => {
    globalThis.self = globalThis;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete globalThis.chrome;
  });

  it('resolves arraybuffer responses and reports stats.loaded/total', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    vi.stubGlobal('fetch', fetchResolving(bytes.buffer, {status: 200, headers: {'content-length': '5'}}));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig());
    await vi.runAllTimersAsync();

    expect(recorder.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
    const [response, stats] = recorder.calls[1].args;
    expect(new Uint8Array(response.data)).toEqual(bytes);
    expect(stats.loaded).toBe(5);
    expect(stats.total).toBe(5);
    expect(stats.aborted).toBe(false);
  });

  /** A body that comes in these pieces. */
  const inPieces = (pieces) => new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(new Uint8Array(piece));
      controller.close();
    },
  });

  // MP4Player feeds a range to mp4box as it downloads (progressive): the first frame needs the
  // moov and its own bytes, not the whole megabyte.
  it('gives a range\'s pieces as they come, with their place, before its whole answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(inPieces([[1, 2, 3], [4, 5], [6]]),
        {status: 206, headers: {'content-range': 'bytes 0-5/100', 'content-length': '6'}})));
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    recorder.onChunk = (chunk, offset, answer) => recorder.calls.push({type: 'onChunk', args: [Array.from(chunk), offset, answer]});
    loader.addCallbacks(recorder);
    loader.load(makeRequest({rangeStart: 0, rangeEnd: 6}), makeConfig());
    await vi.runAllTimersAsync();

    expect(recorder.calls.map((c) => c.type)).toEqual(['onChunk', 'onChunk', 'onChunk', 'onProgress', 'onSuccess']);
    expect(recorder.calls.slice(0, 3).map((c) => [c.args[0], c.args[1]])).toEqual([[[1, 2, 3], 0], [[4, 5], 3], [[6], 5]]);
    expect(recorder.calls[0].args[2]).toMatchObject({status: 206, contentRange: 'bytes 0-5/100'});
    expect(recorder.calls[0].args[2].headers['content-range']).toBe('bytes 0-5/100');
  });

  it('gives no pieces of a whole file sent for a range, nor of a text', async () => {
    const pieces = (response, request) => {
      vi.stubGlobal('fetch', vi.fn(async () => response));
      const loader = new FetchLoader();
      const recorder = makeCallbackRecorder();
      let count = 0;
      recorder.onChunk = () => count++;
      loader.addCallbacks(recorder);
      loader.load(makeRequest(request), makeConfig());
      return vi.runAllTimersAsync().then(() => count);
    };
    // A server that ignores Range: its answer is cut to the range, at its end only.
    expect(await pieces(new Response(inPieces([[1, 2], [3, 4]]), {status: 200}), {rangeStart: 0, rangeEnd: 4})).toBe(0);
    expect(await pieces(new Response(inPieces([[1, 2]]), {status: 206, headers: {'content-range': 'bytes 0-1/9'}}),
        {rangeStart: 0, rangeEnd: 2, responseType: 'text'})).toBe(0);
    // A 206 without Content-Range says nothing about the file: whole at its end.
    expect(await pieces(new Response(inPieces([[1, 2]]), {status: 206}), {rangeStart: 0, rangeEnd: 2})).toBe(0);
  });

  it('decodes text responses when responseType is not arraybuffer', async () => {
    vi.stubGlobal('fetch', fetchResolving('hello world', {status: 200}));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({responseType: 'text'}), makeConfig());
    await vi.runAllTimersAsync();

    const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
    expect(response.data).toBe('hello world');
  });

  it('lowercases response headers into a plain object', async () => {
    vi.stubGlobal('fetch', fetchResolving(new ArrayBuffer(0), {
      status: 200,
      headers: {'Content-Type': 'video/mp2t'},
    }));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig());
    await vi.runAllTimersAsync();

    const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
    expect(response.headers['content-type']).toBe('video/mp2t');
  });

  it('asks fetch() for the priority its config gives, as it is at each attempt', async () => {
    // Firefox queues a host's requests beyond its six connections by priority: what
    // playback waits for goes out 'high' (StandardDownloader), and a retry of a download
    // playback started waiting for meanwhile goes out 'high' too.
    const fetchMock = fetchHangingUntilAborted();
    vi.stubGlobal('fetch', fetchMock);
    let priority = 'auto';

    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest(), makeConfig({timeout: 100, maxRetry: 2, fetchPriority: () => priority}));
    await vi.advanceTimersByTimeAsync(10);
    priority = 'high';
    await vi.advanceTimersByTimeAsync(1000);

    const asked = fetchMock.mock.calls.map(([, init]) => init.priority);
    expect(asked.length).toBeGreaterThanOrEqual(2);
    expect(asked[0]).toBe('auto');
    expect(asked.slice(1).every((value) => value === 'high')).toBe(true);
  });

  it('reads the priority from a value or a function, and nothing else', () => {
    expect(fetchPriorityOf({})).toBe('auto');
    expect(fetchPriorityOf({fetchPriority: 'high'})).toBe('high');
    expect(fetchPriorityOf({fetchPriority: () => 'low'})).toBe('low');
    // fetch() throws on a value it does not know.
    expect(fetchPriorityOf({fetchPriority: 'urgent'})).toBe('auto');
  });

  it('fetches past Firefox\'s HTTP cache, every attempt', async () => {
    // Through the cache, an attempt first waits for its cache entry: on the Windows CI
    // runner 2 to 5 s behind the cache's own writes, so a stalled load's retries stalled
    // too before reaching the server (loader-retry.e2e.mjs). 'no-store' opens none.
    const fetchMock = fetchHangingUntilAborted();
    vi.stubGlobal('fetch', fetchMock);

    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest(), makeConfig({timeout: 100, maxRetry: 1}));
    await vi.advanceTimersByTimeAsync(1000);

    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [, init] of fetchMock.mock.calls) expect(init.cache).toBe('no-store');
  });

  it('reports a 4xx as a final error without retrying', async () => {
    const fetchMock = fetchResolving(new ArrayBuffer(0), {status: 404, statusText: 'Not Found'});
    vi.stubGlobal('fetch', fetchMock);

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig());
    await vi.runAllTimersAsync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
    expect(loader.stats.error).toEqual({code: 404, text: 'Not Found'});
  });

  it('lets a final error\'s unread body go at once', async () => {
    // A retry's teardown aborts its attempt; a final error left the body held until garbage
    // collection, and its connection with it.
    const cancel = vi.fn();
    const body = new ReadableStream({pull() {}, cancel});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {status: 403, statusText: 'Forbidden'})));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig());
    await vi.runAllTimersAsync();

    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('counts 499 as a 4xx too (it was retried: "< 499")', async () => {
    const fetchMock = fetchResolving(new ArrayBuffer(0), {status: 499, statusText: 'Client Closed Request'});
    vi.stubGlobal('fetch', fetchMock);

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig());
    await vi.runAllTimersAsync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
  });

  it('retries a 5xx up to maxRetry, doubling the backoff each time, then errors', async () => {
    const fetchMock = fetchResolving(new ArrayBuffer(0), {status: 503, statusText: 'Unavailable'});
    vi.stubGlobal('fetch', fetchMock);

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    // retryDelay starts at 100, doubles each retry, capped at maxRetryDelay 800.
    loader.load(makeRequest(), makeConfig({maxRetry: 3, retryDelay: 100, maxRetryDelay: 800}));
    await vi.runAllTimersAsync();

    // initial attempt + 3 retries
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(loader.stats.retry).toBe(3);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
  });

  it('grows retryDelay exponentially up to the configured cap', () => {
    const loader = new FetchLoader();
    loader.request = makeRequest();
    loader.config = makeConfig({retryDelay: 100, maxRetryDelay: 800});
    loader.retryDelay = 100;
    loader.stats.retry = 0;

    loader.retry();
    expect(loader.retryDelay).toBe(200);
    loader.retry();
    expect(loader.retryDelay).toBe(400);
    loader.retry();
    expect(loader.retryDelay).toBe(800);
    loader.retry();
    expect(loader.retryDelay).toBe(800); // capped, not 1600
  });

  it('retries after a rejected fetch (network failure), same as a bad status', async () => {
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++;
      if (call === 1) {
        throw new TypeError('Failed to fetch');
      }
      return new Response(new Uint8Array([9]).buffer, {status: 200, headers: {'content-length': '1'}});
    }));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig());
    await vi.runAllTimersAsync();

    expect(call).toBe(2);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
  });

  it('retries at once when the network is back, instead of waiting out the backoff (retryNow)', async () => {
    // Offline, every attempt fails at once and the wait doubles to 32 s (StandardDownloader's
    // 1 s .. 64 s): the download waited that long after the network came back.
    let online = false;
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++;
      if (!online) throw new TypeError('NetworkError when attempting to fetch resource.');
      return new Response(new Uint8Array([9]).buffer, {status: 200, headers: {'content-length': '1'}});
    }));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({maxRetry: 6, retryDelay: 1000, maxRetryDelay: 64000}));
    // 1 + 2 + 4 s: the fourth attempt failed, the next waits 8 s.
    await vi.advanceTimersByTimeAsync(7100);
    expect(call).toBe(4);
    expect(recorder.calls).toEqual([]);

    online = true;
    expect(loader.retryNow()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toBe(5);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
    // The waiting timer went with it: no sixth attempt later.
    await vi.advanceTimersByTimeAsync(20000);
    expect(call).toBe(5);
    // Nothing waits now: a second call does nothing.
    expect(loader.retryNow()).toBe(false);
  });

  describe('a server that gives no answer at all', () => {
    const player = {timeout: 10000, maxRetry: 6, retryDelay: 1000, maxRetryDelay: 64000};
    /** @return {Promise<{at: number[], calls: string[], retries: number}>} When it was asked, in s, and how it ended. */
    const asked = async (config, answer) => {
      const start = performance.now();
      const at = [];
      vi.stubGlobal('fetch', vi.fn(async () => {
        at.push(Math.round((performance.now() - start) / 1000));
        const status = answer(at.at(-1));
        if (!status) throw new TypeError('NetworkError when attempting to fetch resource.');
        return new Response(new Uint8Array([9]).buffer, {status});
      }));
      const loader = new FetchLoader();
      const recorder = makeCallbackRecorder();
      loader.addCallbacks(recorder);
      loader.load(makeRequest(), makeConfig(config));
      await vi.runAllTimersAsync();
      return {at, calls: recorder.calls.map((call) => call.type), retries: loader.stats.retry};
    };

    it('is asked every 4 s at least, and given up as late as before', async () => {
      // Waits of 8, 16 and 32 s: back after 18 s, it was asked again at 31 s.
      const {at, calls, retries} = await asked(player, () => 0);
      expect(at.slice(0, 7)).toEqual([0, 1, 3, 7, 11, 15, 19]);
      expect(at.at(-1)).toBe(63);
      expect(Math.max(...at.slice(1).map((time, i) => time - at[i]))).toBe(4);
      expect(calls).toEqual(['onError']);
      expect(retries).toBe(6);
      expect((await asked(player, (time) => (time < 18 ? 0 : 200))).at.at(-1)).toBe(19);
    });

    it('waits out the time a server that answers is given, and counts it as the next retry', async () => {
      expect((await asked(player, () => 502)).at).toEqual([0, 1, 3, 7, 15, 31, 63]);
      // Answered within a longer wait, at 11 s: the next wait is the 16 s that would have come at 15 s.
      expect((await asked(player, (time) => (time < 11 ? 0 : time < 20 ? 502 : 200))).at).toEqual([0, 1, 3, 7, 11, 27]);
    });

    it('is asked no more often where there are few retries', async () => {
      expect((await asked({...player, maxRetry: 0}, () => 0)).at).toEqual([0]);
      expect((await asked({...player, maxRetry: 2}, () => 0)).at).toEqual([0, 1, 3]);
    });
  });

  it('retryNow keeps a wait the server asked for (a 503 or 429 answer)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', {status: 503, headers: {'retry-after': '5'}})));
    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest(), makeConfig({maxRetry: 3, retryDelay: 100, maxRetryDelay: 10000}));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(loader.retryNow()).toBe(false);
    await vi.advanceTimersByTimeAsync(4000);
    expect(fetch).toHaveBeenCalledTimes(1);
    loader.abort();
  });

  it('retryNow keeps the wait after a stall (an answer that stopped coming)', async () => {
    vi.stubGlobal('fetch', fetchHangingUntilAborted());
    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest(), makeConfig({timeout: 500, maxRetry: 6, retryDelay: 1000}));
    await vi.advanceTimersByTimeAsync(600);
    expect(loader.stats.retry).toBe(1);
    expect(loader.retryNow()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    loader.abort();
  });

  it('retryNow does nothing while an attempt runs, nor after an abort', async () => {
    vi.stubGlobal('fetch', fetchHangingUntilAborted());
    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest(), makeConfig());
    expect(loader.retryNow()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    loader.abort();

    // A failed attempt waits for its retry; an abort takes the retry away.
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('NetworkError when attempting to fetch resource.');
    }));
    const failing = new FetchLoader();
    failing.addCallbacks(makeCallbackRecorder());
    failing.load(makeRequest(), makeConfig());
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    failing.abort();
    expect(failing.retryNow()).toBe(false);
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a timeout-triggered retry can still succeed (stats.aborted must not latch true)', async () => {
    // First attempt hangs forever (simulating a stalled connection); once
    // config.timeout elapses, loadtimeout() retries. The second attempt
    // resolves successfully. Before this rewrite, abortInternal() (called to
    // tear down the stalled attempt) unconditionally set stats.aborted=true
    // with nothing to ever reset it, so the retried attempt's own
    // readystatechange/onSuccess would have been silently swallowed by the
    // `if (stats.aborted) return;` guard. This pins the fix.
    let call = 0;
    vi.stubGlobal('fetch', vi.fn((url, init) => {
      call++;
      if (call === 1) {
        return new Promise(() => {}); // never resolves - simulates a stall
      }
      return Promise.resolve(new Response(new Uint8Array([7]).buffer, {
        status: 200,
        headers: {'content-length': '1'},
      }));
    }));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({timeout: 500, maxRetry: 3, retryDelay: 50}));
    await vi.runAllTimersAsync();

    expect(call).toBe(2);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
    expect(loader.stats.aborted).toBe(false);
  });

  // The stall tests above use a fetch() that never settles. A real fetch() does settle once
  // retry() aborts its controller: it rejects with an AbortError. That rejection belongs
  // to an attempt that retry() has already replaced, so it must not count as a second
  // failure - before this was handled, it went to handleLoadFailure(), which called
  // retry() again: one stall cost two retries, doubled the backoff twice and cancelled
  // the retry that was already scheduled.
  it('a stall that a real fetch() reports as an AbortError costs one retry, not two', async () => {
    const starts = [];
    let call = 0;
    vi.stubGlobal('fetch', vi.fn((url, init) => {
      call++;
      starts.push(Date.now());
      if (call === 1) {
        return fetchHangingUntilAborted()(url, init);
      }
      return Promise.resolve(new Response(new Uint8Array([7]).buffer, {status: 200}));
    }));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({timeout: 500, maxRetry: 6, retryDelay: 50, maxRetryDelay: 800}));
    await vi.runAllTimersAsync();

    expect(call).toBe(2);
    expect(loader.stats.retry).toBe(1);
    // The retry waits the configured delay after the stall, not twice that.
    expect(starts[1] - starts[0]).toBe(500 + 50);
    expect(loader.retryDelay).toBe(100);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
  });

  it('a stall retried once never reports an error before the retry succeeds', async () => {
    // maxRetry 1: the stale AbortError does not report onError beside the retry's onSuccess
    let call = 0;
    vi.stubGlobal('fetch', vi.fn((url, init) => {
      call++;
      if (call === 1) {
        return fetchHangingUntilAborted()(url, init);
      }
      return Promise.resolve(new Response(new Uint8Array([7]).buffer, {status: 200}));
    }));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({timeout: 500, maxRetry: 1, retryDelay: 50}));
    await vi.runAllTimersAsync();

    expect(call).toBe(2);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
  });

  it('a body that stalls mid-transfer is retried once per stall', async () => {
    // Headers arrive, then the body stops. The stall timer fires, retry() aborts the
    // controller, and the pending reader.read() rejects - the same stale AbortError, from
    // readBody() instead of fetch().
    let call = 0;
    vi.stubGlobal('fetch', vi.fn((url, init) => {
      call++;
      if (call === 1) {
        const body = new ReadableStream({
          start(streamController) {
            streamController.enqueue(new Uint8Array([1, 2]));
            init.signal.addEventListener('abort', () => {
              streamController.error(new DOMException('The operation was aborted.', 'AbortError'));
            });
          },
        });
        return Promise.resolve(new Response(body, {status: 200}));
      }
      return Promise.resolve(new Response(new Uint8Array([1, 2, 3]).buffer, {status: 200}));
    }));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({timeout: 500, maxRetry: 6, retryDelay: 50}));
    await vi.runAllTimersAsync();

    expect(call).toBe(2);
    expect(loader.stats.retry).toBe(1);
    const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
    expect(new Uint8Array(response.data)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it.each([
    ['arraybuffer', 64, 17],
    ['text', 4, 17],
  ])('ends an answer that never does, without a retry (%s)', async (responseType, megabytes, pieces) => {
    // One piece over and over: the test holds no more than that.
    const piece = new Uint8Array(megabytes * 1024 * 1024);
    let sent = 0;
    const cancel = vi.fn();
    const fetch = vi.fn(async () => new Response(new ReadableStream({
      pull(controller) {
        if (++sent > 40) controller.close();
        else controller.enqueue(piece);
      },
      cancel,
    }, {highWaterMark: 0}), {status: 200}));
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({responseType}), makeConfig({maxRetry: 6}));
    await vi.runAllTimersAsync();

    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
    expect(loader.stats.error.code).toBe(413);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sent).toBe(pieces);
    expect(cancel).toHaveBeenCalled();
  });

  it('waits firstByteTimeout for an answer\'s body to start, and timeout between its pieces', async () => {
    // A server slow to begin (12 s to its first byte, as some do) against one that stops part-way.
    const times = [];
    vi.stubGlobal('fetch', vi.fn((url, init) => {
      times.push(Date.now());
      if (times.length === 1) {
        return new Promise((resolve) => self.setTimeout(() => resolve(new Response(new Uint8Array([1, 2, 3]).buffer, {status: 200})), 12000));
      }
      return Promise.resolve(new Response(new Uint8Array([9]).buffer, {status: 200}));
    }));
    const slow = new FetchLoader();
    const recorder = makeCallbackRecorder();
    slow.addCallbacks(recorder);
    slow.load(makeRequest(), makeConfig({timeout: 10000, firstByteTimeout: 30000, maxRetry: 6}));
    await vi.runAllTimersAsync();
    expect(times).toHaveLength(1);
    expect(new Uint8Array(recorder.calls.find((c) => c.type === 'onSuccess').args[0].data)).toEqual(new Uint8Array([1, 2, 3]));

    // One piece, then nothing.
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
    }), {status: 200}))));
    const stopped = new FetchLoader();
    const stoppedRecorder = makeCallbackRecorder();
    stopped.addCallbacks(stoppedRecorder);
    stopped.load(makeRequest(), makeConfig({timeout: 10000, firstByteTimeout: 30000, maxRetry: 0}));
    await vi.advanceTimersByTimeAsync(9999);
    expect(stoppedRecorder.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(stoppedRecorder.calls.map((c) => c.type)).toEqual(['onTimeout']);
    expect(stopped.stats.error.text).toBe('No data for 10 s');
  });

  it('waits firstByteTimeout for the first byte, else timeout, and names the wait that ran out', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({timeout: 200, firstByteTimeout: 3000, maxRetry: 0}));
    await vi.advanceTimersByTimeAsync(2999);
    expect(recorder.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(loader.stats.error).toEqual({code: 0, text: 'No data for 3 s'});

    const plain = new FetchLoader();
    const plainRecorder = makeCallbackRecorder();
    plain.addCallbacks(plainRecorder);
    plain.load(makeRequest(), makeConfig({timeout: 200, maxRetry: 0}));
    await vi.advanceTimersByTimeAsync(199);
    expect(plainRecorder.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(plain.stats.error).toEqual({code: 0, text: 'No data for 0.2 s'});
  });

  it('asks how long the first byte may take before each try', async () => {
    const times = [];
    vi.stubGlobal('fetch', vi.fn(() => {
      times.push(Date.now());
      return new Promise(() => {});
    }));
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    const start = Date.now();
    loader.load(makeRequest(), makeConfig({timeout: 10000, firstByteTimeout: (retries) => (retries ? 30000 : 5000), maxRetry: 2, retryDelay: 1000}));
    await vi.runAllTimersAsync();
    // Nothing for 5 s, a second's wait, then the usual 30 s.
    expect(times.map((time) => time - start)).toEqual([0, 6000]);
    expect(Date.now() - start).toBe(36000);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onTimeout']);
  });

  it('gives a try up at once when the wait for its first byte is over by what came meanwhile', async () => {
    const times = [];
    vi.stubGlobal('fetch', vi.fn(() => {
      times.push(Date.now());
      return times.length === 1 ? new Promise(() => {}) : Promise.resolve(new Response(new Uint8Array([9]).buffer, {status: 200}));
    }));
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    const start = Date.now();
    // Nothing known of the host at first; its other answers have come after 6.5 s.
    const wait = () => (Date.now() - start < 6500 ? 30000 : 5000);
    loader.load(makeRequest(), makeConfig({timeout: 10000, firstByteTimeout: wait, maxRetry: 6, retryDelay: 1000}));
    await vi.runAllTimersAsync();
    expect(times.map((time) => time - start)).toEqual([0, 8000]);
    expect(recorder.calls.map((c) => c.type)).toContain('onSuccess');
  });

  it('gives up with onTimeout once retry.maxRetry/2 stall-retries are exhausted', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    // maxRetry/2 = 1: one stall-retry is allowed, the second timeout gives up.
    loader.load(makeRequest(), makeConfig({timeout: 200, maxRetry: 2, retryDelay: 50}));
    await vi.runAllTimersAsync();

    expect(recorder.calls.map((c) => c.type)).toEqual(['onTimeout']);
    expect(loader.stats.aborted).toBe(true);
    expect(loader.stats.error).toEqual({code: 0, text: 'No data for 0.2 s'});
  });

  it('abort() during an in-flight request suppresses every later callback', async () => {
    vi.stubGlobal('fetch', fetchHangingUntilAborted());

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig());

    await vi.advanceTimersByTimeAsync(0); // let loadInternal reach the fetch() call
    loader.abort();
    await vi.runAllTimersAsync();

    expect(recorder.calls).toEqual([]);
    expect(loader.stats.aborted).toBe(true);
  });

  it('sends SET_HEADERS before fetch() for browser-restricted headers, only when running as an extension', async () => {
    const order = [];
    globalThis.chrome = {
      extension: {},
      runtime: {
        sendMessage: vi.fn(async (msg) => {
          order.push({step: 'sendMessage', msg});
        }),
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => {
      order.push({step: 'fetch'});
      return new Response(new ArrayBuffer(0), {status: 200});
    }));

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({headers: {referer: 'https://origin.example/'}}), makeConfig());
    await vi.runAllTimersAsync();

    expect(order.map((o) => o.step)).toEqual(['sendMessage', 'fetch']);
    expect(order[0].msg).toMatchObject({
      type: 'SET_HEADERS',
      url: 'https://example.com/fragment.ts',
      commands: [{operation: 'set', header: 'referer', value: 'https://origin.example/'}],
    });
  });

  it('does not fetch a load aborted while SET_HEADERS was on its way', async () => {
    let answer;
    globalThis.chrome = {
      extension: {},
      runtime: {sendMessage: vi.fn(() => new Promise((resolve) => (answer = resolve)))},
    };
    const fetchMock = fetchResolving(new ArrayBuffer(0), {status: 200});
    vi.stubGlobal('fetch', fetchMock);

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({headers: {referer: 'https://origin.example/'}}), makeConfig());
    await vi.advanceTimersByTimeAsync(0);
    expect(globalThis.chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);

    loader.abort();
    answer();
    await vi.runAllTimersAsync();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(recorder.calls).toEqual([]);
  });

  it('does not call SET_HEADERS outside an extension context, and still sends the request', async () => {
    const fetchMock = fetchResolving(new ArrayBuffer(0), {status: 200});
    vi.stubGlobal('fetch', fetchMock);

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({headers: {referer: 'https://origin.example/'}}), makeConfig());
    await vi.runAllTimersAsync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
  });

  it('sets a Range header from rangeStart/rangeEnd', async () => {
    const fetchMock = fetchResolving(new ArrayBuffer(0), {status: 200});
    vi.stubGlobal('fetch', fetchMock);

    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest({rangeStart: 100, rangeEnd: 200}), makeConfig());
    await vi.runAllTimersAsync();

    const init = fetchMock.mock.calls[0][1];
    expect(init.headers['Range']).toBe('bytes=100-199');
  });

  it('asks for the rest of the file from rangeStart when the range has no end', async () => {
    // It sent no Range header, and the file from its first byte came back as the range.
    const fetchMock = fetchResolving(new ArrayBuffer(0), {status: 206});
    vi.stubGlobal('fetch', fetchMock);
    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest({rangeStart: 100}), makeConfig());
    await vi.runAllTimersAsync();
    expect(fetchMock.mock.calls[0][1].headers['Range']).toBe('bytes=100-');
  });

  it('fails at once, without retrying, for a header fetch() cannot send', async () => {
    // A name with a space (a custom header) made a real fetch() reject with a TypeError,
    // which was retried like a network error, six times over a minute.
    const fetchMock = vi.fn(async (url, init) => {
      new Headers(init.headers);
      return new Response(new ArrayBuffer(0), {status: 200});
    });
    vi.stubGlobal('fetch', fetchMock);

    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({headers: {'x-bad name': 'value'}}), makeConfig());
    await vi.runAllTimersAsync();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(loader.stats.retry).toBe(0);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
  });

  describe('a server that ignores Range and sends the whole file (200)', () => {
    // It was taken for the range asked for: the file's first bytes, labelled as a range
    // further in.
    const file = Uint8Array.from({length: 100}, (_, i) => i);

    /** The data a range of `file` came back as. */
    async function loadRange(rangeStart, rangeEnd, body = file, headers = {}) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {status: 200, headers})));
      const loader = new FetchLoader();
      const recorder = makeCallbackRecorder();
      loader.addCallbacks(recorder);
      loader.load(makeRequest({rangeStart, rangeEnd}), makeConfig());
      await vi.runAllTimersAsync();
      return {recorder, loader};
    }

    it('gives the range asked for, cut out of the file', async () => {
      const {recorder, loader} = await loadRange(10, 20);
      const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
      expect([...new Uint8Array(response.data)]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
      expect(loader.stats.loaded).toBe(10);
    });

    it('stops reading the file once the range is in', async () => {
      // A body that would go on for ever after its first 30 bytes.
      let cancelled = false;
      let sent = 0;
      const endless = new ReadableStream({
        pull(controller) {
          if (sent < 30) {
            controller.enqueue(file.slice(sent, sent + 10));
            sent += 10;
            return;
          }
          return new Promise(() => {});
        },
        cancel() {
          cancelled = true;
        },
      });
      const {recorder} = await loadRange(5, 15, endless);
      const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
      expect([...new Uint8Array(response.data)]).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
      expect(cancelled).toBe(true);
    });

    // Only the range is kept as it comes (the bytes before it were held in RAM, and the
    // whole again, to cut it out): the cut must be right wherever the chunks break.
    it('cuts the range out of chunks that break anywhere', async () => {
      for (const size of [1, 3, 7, 64]) {
        let sent = 0;
        const chunked = new ReadableStream({
          pull(controller) {
            if (sent >= file.length) {
              controller.close();
              return;
            }
            controller.enqueue(file.slice(sent, sent + size));
            sent += size;
          },
        });
        const {recorder} = await loadRange(33, 71, chunked);
        const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
        expect([...new Uint8Array(response.data)]).toEqual([...file.slice(33, 71)]);
      }
    });

    // The memory the cut saves: the body was put together in one buffer the size of all that
    // was read, the file up to the range's end, and the range cut out of it after.
    it('puts the range together in a buffer of its own size, not of the file read up to it', async () => {
      const sizes = [];
      vi.stubGlobal('Uint8Array', new Proxy(Uint8Array, {
        construct(target, args) {
          // The loader's own buffers (made right there): the test's Response copies its body too.
          if (typeof args[0] === 'number' && new Error().stack.split('\n')[2].includes('FetchLoader.mjs')) sizes.push(args[0]);
          return Reflect.construct(target, args);
        },
      }));
      let response;
      try {
        const {recorder} = await loadRange(60, 70);
        [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
      } finally {
        vi.unstubAllGlobals();
      }
      expect([...new Uint8Array(response.data)]).toEqual([...file.slice(60, 70)]);
      expect(Math.max(0, ...sizes)).toBeLessThanOrEqual(10);
    });

    it('fails a range that starts past the end of the file', async () => {
      const {recorder, loader} = await loadRange(200, 300);
      expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
      expect(loader.stats.error.code).toBe(416);
    });

    it('takes a 200 that says it is the range as the range, as before', async () => {
      const range = file.slice(10, 20);
      for (const headers of [{'content-range': 'bytes 10-19/100'}, {'content-length': '10'}]) {
        const {recorder} = await loadRange(10, 20, range, headers);
        const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
        expect(new Uint8Array(response.data)).toEqual(range);
      }
    });

    it('gives the rest of the file for a range with no end', async () => {
      const {recorder} = await loadRange(90, undefined);
      const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
      expect([...new Uint8Array(response.data)]).toEqual([90, 91, 92, 93, 94, 95, 96, 97, 98, 99]);
    });

    it('leaves a whole-file request alone', async () => {
      const {recorder} = await loadRange(undefined, undefined);
      const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
      expect(new Uint8Array(response.data)).toEqual(file);
    });
  });

  // A broken server or proxy that answers each range with 206, no Content-Range and the rest of
  // the file: it was read to its end (the rest of a 2 GB file for each 1 MB range), all of it held
  // in RAM and stored, and MP4Player cut the range out only then.
  it('stops reading a 206 without Content-Range once the range is in', async () => {
    let pulled = 0;
    let cancelled = false;
    const rest = new ReadableStream({
      pull(controller) {
        if (pulled === 10) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024).fill(pulled++));
      },
      cancel() {
        cancelled = true;
      },
    }, {highWaterMark: 0});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rest, {status: 206, headers: {'content-length': '10240'}})));
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({rangeStart: 4096, rangeEnd: 4096 + 2048}), makeConfig());
    await vi.runAllTimersAsync();

    const [response, stats] = recorder.calls.find((c) => c.type === 'onSuccess').args;
    expect(response.status).toBe(206);
    expect(response.data.byteLength).toBe(2048);
    expect([...new Uint8Array(response.data, 1020, 8)]).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    expect(stats.loaded).toBe(2048);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(3);
  });

  it('takes a 206 without Content-Range that is no longer than the range as it is', async () => {
    const range = Uint8Array.from({length: 10}, (_, i) => i);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(range, {status: 206})));
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({rangeStart: 0, rangeEnd: 20}), makeConfig());
    await vi.runAllTimersAsync();

    const [response] = recorder.calls.find((c) => c.type === 'onSuccess').args;
    expect(new Uint8Array(response.data)).toEqual(range);
  });
});

// A download cut on the way (the line drops, or stalls) asks for the rest, not the whole range
// again: on a slow, unstable line a cut megabyte cost the megabyte. The rest is taken only when
// it is the same file from the next byte; anything else loads the range whole, as before.
describe('FetchLoader, a download cut on the way', () => {
  beforeEach(() => {
    globalThis.self = globalThis;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const FILE = Uint8Array.from({length: 100}, (_, i) => i);

  /** A body that gives these bytes, then fails as a dropped connection does. */
  const cutAfter = (bytes) => {
    let sent = false;
    return new ReadableStream({
      pull(controller) {
        // Read first, then the error (an error at once drops what is queued).
        if (!sent) {
          sent = true;
          controller.enqueue(new Uint8Array(bytes));
        } else {
          controller.error(new TypeError('NetworkError when attempting to fetch resource.'));
        }
      },
    });
  };

  /**
   * A server for FILE: answers each Range from the file, a request without one with all of it;
   * `first` decides the first answer.
   * @param {(init: Object) => Response} first
   * @param {Object} [headers] - On every answer after the first.
   * @return {{fetch: Function, ranges: Array<?string>}}
   */
  function server(first, headers = {}) {
    const ranges = [];
    const fetch = vi.fn(async (url, init) => {
      const range = init.headers?.Range ?? null;
      ranges.push(range);
      if (ranges.length === 1) return first(init);
      const asked = /^bytes=(\d+)-(\d*)$/.exec(range || '');
      if (!asked) return new Response(FILE.slice().buffer, {status: 200, headers: {'content-length': '100', ...headers}});
      const start = Number(asked[1]);
      const end = asked[2] ? Number(asked[2]) + 1 : 100;
      return new Response(FILE.slice(start, end).buffer, {
        status: 206,
        headers: {'content-range': `bytes ${start}-${end - 1}/100`, 'content-length': String(end - start), ...headers},
      });
    });
    return {fetch, ranges};
  }

  /**
   * @param {Object} request
   * @param {Object} [config]
   * @return {Promise<{loader: FetchLoader, recorder: Object, data: ?Uint8Array}>}
   */
  async function load(request, config = {}) {
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    recorder.onChunk = (chunk, offset, answer) => recorder.calls.push({type: 'onChunk', args: [Array.from(chunk), offset, answer]});
    loader.addCallbacks(recorder);
    loader.load(makeRequest(request), makeConfig(config));
    await vi.runAllTimersAsync();
    const success = recorder.calls.find((c) => c.type === 'onSuccess');
    return {loader, recorder, data: success ? new Uint8Array(success.args[0].data) : null};
  }

  it('asks for the rest of a range, and gives the range whole', async () => {
    const {fetch, ranges} = server(() => new Response(cutAfter(FILE.slice(10, 25)),
        {status: 206, headers: {'content-range': 'bytes 10-49/100', 'etag': '"v1"'}}), {'etag': '"v1"'});
    vi.stubGlobal('fetch', fetch);
    const {loader, data} = await load({rangeStart: 10, rangeEnd: 50});
    expect(ranges).toEqual(['bytes=10-49', 'bytes=25-49']);
    expect(data).toEqual(FILE.slice(10, 50));
    expect(loader.stats.retry).toBe(1);
    expect(loader.received).toBeNull();
  });

  it('goes on with the pieces where the cut left them, as parts of the first answer', async () => {
    const {fetch} = server(() => new Response(cutAfter(FILE.slice(0, 15)),
        {status: 206, headers: {'content-range': 'bytes 0-39/100'}}));
    vi.stubGlobal('fetch', fetch);
    const {recorder} = await load({rangeStart: 0, rangeEnd: 40});
    const pieces = recorder.calls.filter((c) => c.type === 'onChunk');
    expect(pieces.map((c) => [c.args[0].length, c.args[1]])).toEqual([[15, 0], [25, 15]]);
    expect(pieces.every((c) => c.args[2].contentRange === 'bytes 0-39/100')).toBe(true);
  });

  it('resumes a whole file whose server offers ranges', async () => {
    const {fetch, ranges} = server(() => new Response(cutAfter(FILE.slice(0, 30)),
        {status: 200, headers: {'content-length': '100', 'accept-ranges': 'bytes', 'last-modified': 'Tue, 17 Nov 2026 10:00:00 GMT'}}),
    {'last-modified': 'Tue, 17 Nov 2026 10:00:00 GMT'});
    vi.stubGlobal('fetch', fetch);
    const {data} = await load({});
    expect(ranges).toEqual([null, 'bytes=30-99']);
    expect(data).toEqual(FILE);
  });

  it('resumes after a stall, from what the stalled answer gave', async () => {
    const fetch = server((init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(FILE.slice(0, 20));
        init.signal.addEventListener('abort', () => controller.error(new DOMException('The operation was aborted.', 'AbortError')));
      },
    }), {status: 206, headers: {'content-range': 'bytes 0-59/100'}}));
    vi.stubGlobal('fetch', fetch.fetch);
    const {data, loader} = await load({rangeStart: 0, rangeEnd: 60}, {timeout: 500, maxRetry: 6, retryDelay: 50});
    expect(fetch.ranges).toEqual(['bytes=0-59', 'bytes=20-59']);
    expect(data).toEqual(FILE.slice(0, 60));
    expect(loader.stats.loaded).toBe(60);
  });

  it('loads the range whole again when the rest is of another file', async () => {
    for (const [first, later] of [
      [{'etag': '"v1"'}, {'etag': '"v2"'}],
      [{'last-modified': 'Mon, 16 Nov 2026 10:00:00 GMT'}, {'last-modified': 'Tue, 17 Nov 2026 10:00:00 GMT'}],
    ]) {
      const {fetch, ranges} = server(() => new Response(cutAfter(FILE.slice(0, 10)),
          {status: 206, headers: {'content-range': 'bytes 0-39/100', ...first}}), later);
      vi.stubGlobal('fetch', fetch);
      const {data} = await load({rangeStart: 0, rangeEnd: 40});
      expect(ranges).toEqual(['bytes=0-39', 'bytes=10-39', 'bytes=0-39']);
      expect(data).toEqual(FILE.slice(0, 40));
    }
  });

  it('loads the range whole again when the server answers the rest otherwise', async () => {
    const answers = [
      // Ignores the Range now: the whole file.
      () => new Response(FILE.slice().buffer, {status: 200}),
      // From another byte, or of another size.
      () => new Response(FILE.slice(12, 40).buffer, {status: 206, headers: {'content-range': 'bytes 12-39/100'}}),
      () => new Response(FILE.slice(10, 40).buffer, {status: 206, headers: {'content-range': 'bytes 10-39/120'}}),
      // Compressed: its bytes are not the file's.
      () => new Response(FILE.slice(10, 40).buffer, {status: 206, headers: {'content-range': 'bytes 10-39/100', 'content-encoding': 'gzip'}}),
      () => new Response('', {status: 416}),
    ];
    for (const rest of answers) {
      const ranges = [];
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        ranges.push(init.headers.Range);
        if (ranges.length === 1) return new Response(cutAfter(FILE.slice(0, 10)), {status: 206, headers: {'content-range': 'bytes 0-39/100'}});
        if (ranges.length === 2) return rest();
        return new Response(FILE.slice(0, 40).buffer, {status: 206, headers: {'content-range': 'bytes 0-39/100'}});
      }));
      const {data} = await load({rangeStart: 0, rangeEnd: 40});
      expect(ranges).toEqual(['bytes=0-39', 'bytes=10-39', 'bytes=0-39']);
      expect(data).toEqual(FILE.slice(0, 40));
    }
  });

  it('starts over, as before, when the answer cannot be resumed', async () => {
    const firsts = [
      // A whole file without Accept-Ranges, or of no known length.
      [() => new Response(cutAfter(FILE.slice(0, 10)), {status: 200, headers: {'content-length': '100'}}), {}, null],
      [() => new Response(cutAfter(FILE.slice(0, 10)), {status: 200, headers: {'accept-ranges': 'bytes'}}), {}, null],
      // A range whose answer starts elsewhere, or says no size.
      [() => new Response(cutAfter(FILE.slice(0, 10)), {status: 206, headers: {'content-range': 'bytes 0-39/*'}}), {rangeStart: 0, rangeEnd: 40}, 'bytes=0-39'],
      // Compressed.
      [() => new Response(cutAfter(FILE.slice(0, 10)), {status: 206, headers: {'content-range': 'bytes 0-39/100', 'content-encoding': 'br'}}), {rangeStart: 0, rangeEnd: 40}, 'bytes=0-39'],
    ];
    for (const [first, request, again] of firsts) {
      const {fetch, ranges} = server(first);
      vi.stubGlobal('fetch', fetch);
      const {data} = await load(request);
      expect(ranges).toEqual([again, again]);
      expect(data).toEqual(request.rangeEnd ? FILE.slice(0, 40) : FILE);
    }
  });

  it('resumes as often as it is cut, each time from where the last one stopped', async () => {
    const ranges = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      ranges.push(init.headers.Range);
      const start = Number(/^bytes=(\d+)-/.exec(init.headers.Range)[1]);
      const headers = {'content-range': `bytes ${start}-79/100`};
      if (start < 60) return new Response(cutAfter(FILE.slice(start, start + 20)), {status: 206, headers});
      return new Response(FILE.slice(start, 80).buffer, {status: 206, headers});
    }));
    const {data} = await load({rangeStart: 0, rangeEnd: 80}, {maxRetry: 6});
    expect(ranges).toEqual(['bytes=0-79', 'bytes=20-79', 'bytes=40-79', 'bytes=60-79']);
    expect(data).toEqual(FILE.slice(0, 80));
  });

  it('keeps nothing once the load is aborted', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(cutAfter(FILE.slice(0, 10)),
        {status: 206, headers: {'content-range': 'bytes 0-39/100'}})));
    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest({rangeStart: 0, rangeEnd: 40}), makeConfig());
    await vi.advanceTimersByTimeAsync(0);
    expect(loader.received?.length).toBe(10);
    loader.abort();
    expect(loader.received).toBeNull();
  });

  it('gives a resumed whole file with the first answer\'s status, headers and address', async () => {
    const {fetch} = server(() => {
      const response = new Response(cutAfter(FILE.slice(0, 30)),
          {status: 200, headers: {'content-length': '100', 'accept-ranges': 'bytes', 'content-type': 'video/mp4'}});
      Object.defineProperty(response, 'url', {value: 'https://cdn.test/first.mp4'});
      return response;
    });
    vi.stubGlobal('fetch', fetch);
    const {recorder} = await load({});
    const answer = recorder.calls.find((c) => c.type === 'onSuccess').args[0];
    expect(answer.status).toBe(200);
    expect(answer.url).toBe('https://cdn.test/first.mp4');
    expect(answer.headers['content-type']).toBe('video/mp4');
    expect(answer.headers['content-range']).toBeUndefined();
  });

  it('counts a resumed load against the range\'s size while the rest comes', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (++calls === 1) return new Response(cutAfter(FILE.slice(10, 25)), {status: 206, headers: {'content-range': 'bytes 10-49/100'}});
      // The rest: 5 of its 25 bytes, then nothing yet.
      return new Response(new ReadableStream({start: (controller) => controller.enqueue(FILE.slice(25, 30))}),
          {status: 206, headers: {'content-range': 'bytes 25-49/100', 'content-length': '25'}});
    }));
    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest({rangeStart: 10, rangeEnd: 50}), makeConfig({timeout: 60000}));
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(2);
    expect([loader.stats.loaded, loader.stats.total]).toEqual([20, 40]);
    loader.abort();
  });

  it('starts the whole load again with no stall timer of the refused rest left', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      if (calls === 1) return new Response(cutAfter(FILE.slice(0, 10)), {status: 206, headers: {'content-range': 'bytes 0-39/100'}});
      if (calls === 2) return new Response('', {status: 416});
      return new Response(FILE.slice(0, 40).buffer, {status: 206, headers: {'content-range': 'bytes 0-39/100'}});
    }));
    const recorder = makeCallbackRecorder();
    const loader = new FetchLoader();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({rangeStart: 0, rangeEnd: 40}), makeConfig({timeout: 500}));
    await vi.runAllTimersAsync();
    expect(calls).toBe(3);
    expect(recorder.calls.filter((c) => c.type === 'onSuccess')).toHaveLength(1);
    expect(recorder.calls.some((c) => c.type === 'onTimeout')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps nothing once the load fails for good', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (!init.headers.Range || init.headers.Range === 'bytes=0-39') {
        return new Response(cutAfter(FILE.slice(0, 10)), {status: 206, headers: {'content-range': 'bytes 0-39/100'}});
      }
      return new Response('', {status: 503});
    }));
    const recorder = makeCallbackRecorder();
    const loader = new FetchLoader();
    loader.addCallbacks(recorder);
    loader.load(makeRequest({rangeStart: 0, rangeEnd: 40}), makeConfig({maxRetry: 0}));
    await vi.runAllTimersAsync();
    expect(recorder.calls.some((c) => c.type === 'onError')).toBe(true);
    expect(loader.received).toBeNull();
    expect(loader.receiving).toBeNull();
  });

  it('reads a text whole, every attempt', async () => {
    const {fetch, ranges} = server(() => new Response(cutAfter([35, 69, 88]), {status: 206, headers: {'content-range': 'bytes 0-39/100'}}));
    vi.stubGlobal('fetch', fetch);
    await load({rangeStart: 0, rangeEnd: 40, responseType: 'text'});
    expect(ranges).toEqual(['bytes=0-39', 'bytes=0-39']);
  });
});

// A server that is overloaded or limits its clients answers 503 or 429 with a Retry-After:
// how long to wait. The retry of a 503 waits at least that (up to maxRetryDelay), and a
// final error hands it to the DownloadManager, which holds every download back for it.
describe('FetchLoader, a range asked for from a byte in it (tailFrom)', () => {
  beforeEach(() => {
    globalThis.self = globalThis;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const FILE = Uint8Array.from({length: 100}, (_, i) => i);

  /**
   * A server for FILE that answers each Range; `answer` may answer a request (by its number) otherwise.
   * @param {(range: ?string, n: number) => ?Response} [answer]
   * @param {(n: number) => Object} [headers]
   */
  function server(answer = () => null, headers = () => ({})) {
    const ranges = [];
    const fetch = vi.fn(async (url, init) => {
      const range = init.headers?.Range ?? null;
      ranges.push(range);
      const own = answer(range, ranges.length);
      if (own) return own;
      const asked = /^bytes=(\d+)-(\d*)$/.exec(range || '');
      const start = Number(asked[1]);
      const end = asked[2] ? Number(asked[2]) + 1 : 100;
      return new Response(FILE.slice(start, end).buffer, {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${end - 1}/100`,
          'content-length': String(end - start),
          ...headers(ranges.length),
        },
      });
    });
    return {fetch, ranges};
  }

  async function load(request) {
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    recorder.onChunk = (chunk, offset, answer) => recorder.calls.push({type: 'onChunk', args: [Array.from(chunk), offset, answer]});
    loader.addCallbacks(recorder);
    loader.load(makeRequest(request), makeConfig());
    await vi.runAllTimersAsync();
    const success = recorder.calls.find((c) => c.type === 'onSuccess');
    return {loader, recorder, success, data: success ? new Uint8Array(success.args[0].data) : null};
  }

  it('asks for the tail first, then its head, and gives the range whole as its own answer', async () => {
    const {fetch, ranges} = server();
    vi.stubGlobal('fetch', fetch);
    const {success, data} = await load({rangeStart: 10, rangeEnd: 80, tailFrom: 40});
    expect(ranges).toEqual(['bytes=40-79', 'bytes=10-39']);
    expect(data).toEqual(FILE.slice(10, 80));
    expect(success.args[0].status).toBe(206);
    expect(success.args[0].headers).toMatchObject({'content-range': 'bytes 10-79/100', 'content-length': '70'});
  });

  it('gives the tail\'s pieces as they come, with the tail\'s place, and none of its head', async () => {
    const {fetch} = server();
    vi.stubGlobal('fetch', fetch);
    const {recorder} = await load({rangeStart: 10, rangeEnd: 80, tailFrom: 40});
    const pieces = recorder.calls.filter((c) => c.type === 'onChunk');
    expect(pieces.map((c) => [c.args[0], c.args[1], c.args[2].contentRange])).toEqual([[Array.from(FILE.slice(40, 80)), 0, 'bytes 40-79/100']]);
    expect(recorder.calls.findIndex((c) => c.type === 'onChunk')).toBeLessThan(recorder.calls.findIndex((c) => c.type === 'onSuccess'));
  });

  it('loads the range as usual from a server that answers the tail with the whole file', async () => {
    const {fetch, ranges} = server((range, n) => n === 1 ?
      new Response(FILE.slice().buffer, {status: 200, headers: {'content-length': '100'}}) : null);
    vi.stubGlobal('fetch', fetch);
    const {data, loader} = await load({rangeStart: 10, rangeEnd: 80, tailFrom: 40});
    expect(ranges).toEqual(['bytes=40-79', 'bytes=10-79']);
    expect(data).toEqual(FILE.slice(10, 80));
    expect(loader.stats.retry).toBe(0);
  });

  it('loads the range whole when its head is of another file than its tail', async () => {
    const {fetch, ranges} = server(undefined, (n) => ({'etag': n === 1 ? '"v1"' : '"v2"'}));
    vi.stubGlobal('fetch', fetch);
    const {data, success} = await load({rangeStart: 10, rangeEnd: 80, tailFrom: 40});
    expect(ranges).toEqual(['bytes=40-79', 'bytes=10-39', 'bytes=10-79']);
    expect(data).toEqual(FILE.slice(10, 80));
    expect(success.args[0].headers['content-range']).toBe('bytes 10-79/100');
  });

  it('loads the range whole when its head ends short of what its Content-Range says', async () => {
    const {fetch, ranges} = server((range, n) => n === 2 ?
      new Response(FILE.slice(10, 30).buffer, {status: 206, headers: {'content-range': 'bytes 10-39/100'}}) : null);
    vi.stubGlobal('fetch', fetch);
    const {data} = await load({rangeStart: 10, rangeEnd: 80, tailFrom: 40});
    expect(ranges).toEqual(['bytes=40-79', 'bytes=10-39', 'bytes=10-79']);
    expect(data).toEqual(FILE.slice(10, 80));
  });

  it('resumes a head cut on the way, and keeps the tail', async () => {
    let sent = false;
    const cut = new ReadableStream({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(FILE.slice(10, 20));
        } else {
          controller.error(new TypeError('NetworkError when attempting to fetch resource.'));
        }
      },
    });
    const {fetch, ranges} = server((range, n) => n === 2 ?
      new Response(cut, {status: 206, headers: {'content-range': 'bytes 10-39/100'}}) : null);
    vi.stubGlobal('fetch', fetch);
    const {data} = await load({rangeStart: 10, rangeEnd: 80, tailFrom: 40});
    expect(ranges).toEqual(['bytes=40-79', 'bytes=10-39', 'bytes=20-39']);
    expect(data).toEqual(FILE.slice(10, 80));
  });

  it('asks for the tail again after a tail that failed', async () => {
    const {fetch, ranges} = server((range, n) => n === 1 ? new Response('', {status: 503}) : null);
    vi.stubGlobal('fetch', fetch);
    const {data} = await load({rangeStart: 10, rangeEnd: 80, tailFrom: 40});
    expect(ranges).toEqual(['bytes=40-79', 'bytes=40-79', 'bytes=10-39']);
    expect(data).toEqual(FILE.slice(10, 80));
  });

  it('takes no tail outside the range, nor for a text', async () => {
    for (const request of [
      {rangeStart: 10, rangeEnd: 80, tailFrom: 10},
      {rangeStart: 10, rangeEnd: 80, tailFrom: 80},
      {rangeStart: 10, rangeEnd: 80, tailFrom: 40, responseType: 'text'},
    ]) {
      const {fetch, ranges} = server();
      vi.stubGlobal('fetch', fetch);
      await load(request);
      expect(ranges).toEqual(['bytes=10-79']);
    }
  });
});

describe('FetchLoader and Retry-After', () => {
  beforeEach(() => {
    globalThis.self = globalThis;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const failing = (status, statusText, retryAfter) => vi.fn(async () =>
    new Response(new ArrayBuffer(0), {status, statusText, headers: {'Retry-After': retryAfter}}));

  it('reads a number of seconds or a date, and nothing else', () => {
    const now = Date.parse('2026-10-06T12:00:00Z');
    expect(retryAfterMs('5', now)).toBe(5000);
    expect(retryAfterMs(' 0 ', now)).toBe(0);
    expect(retryAfterMs('Tue, 06 Oct 2026 12:00:30 GMT', now)).toBe(30000);
    expect(retryAfterMs('Tue, 06 Oct 2026 11:00:00 GMT', now)).toBe(0);
    for (const value of [null, '', 'soon', 'later today']) expect(retryAfterMs(value, now), value).toBe(null);
  });

  it('holds the waits after a Retry-After whole, also when no answer comes any more', async () => {
    const times = [];
    vi.stubGlobal('fetch', vi.fn(() => {
      times.push(Date.now());
      return times.length === 1 ? Promise.resolve(new Response(new ArrayBuffer(0), {status: 503, headers: {'Retry-After': '10'}})) :
        Promise.reject(new TypeError('NetworkError'));
    }));
    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    const start = Date.now();
    loader.load(makeRequest(), makeConfig({maxRetry: 3, retryDelay: 1000, maxRetryDelay: 64000}));
    await vi.runAllTimersAsync();
    // 10 s as it asked, then twice as long each time: no tries between them.
    expect(times.map((time) => Math.round((time - start) / 1000))).toEqual([0, 10, 30, 70]);
  });

  it('retries a 503 no sooner than its Retry-After', async () => {
    const fetchMock = failing(503, 'Unavailable', '3');
    vi.stubGlobal('fetch', fetchMock);
    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest(), makeConfig({maxRetry: 1, retryDelay: 100, maxRetryDelay: 5000}));
    await vi.advanceTimersByTimeAsync(2900);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('waits no longer than maxRetryDelay, whatever the 503 asks', async () => {
    const fetchMock = failing(503, 'Unavailable', '3600');
    vi.stubGlobal('fetch', fetchMock);
    const loader = new FetchLoader();
    loader.addCallbacks(makeCallbackRecorder());
    loader.load(makeRequest(), makeConfig({maxRetry: 1, retryDelay: 100, maxRetryDelay: 800}));
    await vi.advanceTimersByTimeAsync(900);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // A 429 was a final error at once, like any 4xx: the player saw a failed piece at the
  // server's first "slow down". It is retried after its Retry-After now, as a 503 is, and
  // each such answer is told at once (onSlowDown) - DownloadManager.slowDown.
  it('retries a 429 after its Retry-After, telling each answer at once, and hands the last one over', async () => {
    const fetchMock = failing(429, 'Too Many Requests', '7');
    vi.stubGlobal('fetch', fetchMock);
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    const slowDowns = [];
    recorder.onSlowDown = (retryAfter) => slowDowns.push(retryAfter);
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({maxRetry: 1, retryDelay: 100, maxRetryDelay: 64000}));
    await vi.advanceTimersByTimeAsync(6900);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(slowDowns).toEqual([7000]);
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(slowDowns).toEqual([7000, 7000]);
    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
    expect(loader.stats.error).toEqual({code: 429, text: 'Too Many Requests', retryAfter: 7000});
  });

  it('neither retries nor reports an answer whose slow-down took the loader away', async () => {
    const fetchMock = failing(503, 'Unavailable', '2');
    vi.stubGlobal('fetch', fetchMock);
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    // The manager halves, and this loader's downloader is one of those that go (retire).
    recorder.onSlowDown = () => loader.abort();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({maxRetry: 3, retryDelay: 100}));
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recorder.calls).toEqual([]);
  });

  // A refused link (403) is told at once so the player can get it anew
  // (FastStreamClient.linkRefused); the error still goes.
  it('tells a 401, 403 or 410 as a refused link, and no other failure', async () => {
    for (const [status, refused] of [[401, true], [403, true], [410, true], [404, false], [429, false], [500, false]]) {
      vi.stubGlobal('fetch', failing(status, 'No', null));
      const loader = new FetchLoader();
      const recorder = makeCallbackRecorder();
      const refusals = [];
      recorder.onRefused = (...args) => refusals.push(args);
      loader.addCallbacks(recorder);
      loader.load(makeRequest(), makeConfig({maxRetry: 0, retryDelay: 100}));
      await vi.runAllTimersAsync();
      expect(refusals, String(status)).toEqual(refused ? [[status, 'https://example.com/fragment.ts']] : []);
      expect(recorder.calls.map((c) => c.type), String(status)).toEqual(['onError']);
    }
  });
});

// What FastStream is refused is tried once more through the page (PageFetch.mjs), and a host the
// page could load goes that way from then on.
describe('FetchLoader through the page', () => {
  /**
   * A page that answers every request with these (each: [status, headers, body bytes]), in turn.
   * @param {Array<[number, Object<string, string>, number[]]>} answers
   */
  function pageAnswering(answers, afterMs = 0) {
    const seen = [];
    const connect = vi.fn(() => {
      const listeners = [];
      return {
        postMessage: (msg) => {
          if (typeof msg.id !== 'number') return;
          seen.push(msg);
          const [status, headers, body] = answers[Math.min(seen.length - 1, answers.length - 1)];
          const answered = afterMs ? new Promise((resolve) => setTimeout(resolve, afterMs)) : Promise.resolve();
          answered.then(() => {
            // ['error', message]: the page's fetch failed (a network error).
            if (status === 'error') {
              listeners.forEach((fn) => fn({id: msg.id, error: headers}));
              return;
            }
            listeners.forEach((fn) => fn({id: msg.id, status, headers, url: msg.url}));
            listeners.forEach((fn) => fn({id: msg.id, chunk: new Uint8Array(body)}));
            listeners.forEach((fn) => fn({id: msg.id, done: true}));
          });
        },
        disconnect: () => {},
        onMessage: {addListener: (fn) => listeners.push(fn)},
        onDisconnect: {addListener: () => {}},
      };
    });
    return {connect, seen};
  }

  beforeEach(() => {
    globalThis.self = globalThis;
    vi.useFakeTimers();
  });

  afterEach(() => {
    PageFetch.configure(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Loads one request, all timers run; its callbacks. */
  async function load(request = makeRequest(), config = makeConfig({maxRetry: 0})) {
    const loader = new FetchLoader();
    const recorder = makeCallbackRecorder();
    loader.addCallbacks(recorder);
    loader.load(request, config);
    await vi.runAllTimersAsync();
    return recorder;
  }

  it('loads a refused range through the page, and the host through it from then on', async () => {
    const page = pageAnswering([[206, {'content-range': 'bytes 0-2/10', 'content-type': 'video/mp4'}, [7, 8, 9]]]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    const direct = vi.fn(async () => new Response('Forbidden', {status: 403}));
    vi.stubGlobal('fetch', direct);

    const first = await load(makeRequest({rangeStart: 0, rangeEnd: 3}));
    expect(first.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
    const [response] = first.calls[1].args;
    expect(response.status).toBe(206);
    expect(Array.from(new Uint8Array(response.data))).toEqual([7, 8, 9]);
    // The page is asked for the same range; no header of FastStream's own goes with it.
    expect(page.seen[0]).toMatchObject({url: 'https://example.com/fragment.ts', headers: {Range: 'bytes=0-2'}});
    expect(PageFetch.routes('https://example.com/next.ts')).toBe(true);

    await load(makeRequest({url: 'https://example.com/next.ts'}));
    expect(direct).toHaveBeenCalledTimes(1);
    expect(page.seen.map((m) => m.url)).toEqual(['https://example.com/fragment.ts', 'https://example.com/next.ts']);
  });

  it('takes a web page where media was asked for as a refusal (a player address answering "Video not found")', async () => {
    const page = pageAnswering([[200, {'content-type': 'video/mp4'}, [1, 2]]]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<title>Video not found</title>', {status: 200, headers: {'content-type': 'text/html; charset=utf-8'}})));
    const recorder = await load();
    expect(Array.from(new Uint8Array(recorder.calls[1].args[0].data))).toEqual([1, 2]);
    expect(page.seen).toHaveLength(1);
  });

  it('keeps FastStream\'s own answer when the page is refused too, and routes nothing', async () => {
    const page = pageAnswering([[403, {}, []]]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', {status: 403})));
    const recorder = await load();
    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
    expect(recorder.calls[0].args[0].error.code).toBe(403);
    expect(recorder.calls[0].args[0].error.page).toBe('HTTP 403');
    expect(PageFetch.routes('https://example.com/fragment.ts')).toBe(false);
  });

  it('says why the page failed in the final error', async () => {
    const page = pageAnswering([['error', 'The page did not answer']]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', {status: 403})));
    const recorder = await load();
    expect(recorder.calls[0].args[0].error).toMatchObject({code: 403, page: 'The page did not answer'});
  });

  it('names the page once for a host that goes through it', async () => {
    const page = pageAnswering([[206, {'content-range': 'bytes 0-2/10', 'content-type': 'video/mp4'}, [7, 8, 9]], [403, {}, []]]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', {status: 403})));
    await load(makeRequest({rangeStart: 0, rangeEnd: 3}));
    const refused = await load(makeRequest({url: 'https://example.com/next.ts'}));
    expect(refused.calls[0].args[0].error).toMatchObject({code: 403, viaPage: true});
    expect(refused.calls[0].args[0].error.page).toBeUndefined();
  });

  const LOST = ['error', 'NetworkError when attempting to fetch resource.'];

  it('waits out a failure of the page\'s where the page has loaded this host\'s media, whatever the host says directly', async () => {
    // It took the host's 403, which FastStream's own request always gets there, for final: a worker's server away for 4 s failed
    // every part on its way for good, and took a connection away for each.
    const page = pageAnswering([[206, {'content-type': 'video/mp4'}, [1]], LOST, LOST, [502, {}, []], [429, {'retry-after': '1'}, []], [206, {'content-type': 'video/mp4'}, [7]]]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    const direct = vi.fn(async () => new Response('Forbidden', {status: 403}));
    vi.stubGlobal('fetch', direct);
    await load();
    const recorder = makeCallbackRecorder();
    recorder.onRefused = vi.fn();
    const loader = new FetchLoader();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({maxRetry: 6}));
    await vi.runAllTimersAsync();
    expect(recorder.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
    expect(Array.from(new Uint8Array(recorder.calls[1].args[0].data))).toEqual([7]);
    expect(page.seen).toHaveLength(6);
    // Asked for the link anew all the same, once: one that ran out can look like this to a page.
    expect(recorder.onRefused).toHaveBeenCalledExactlyOnceWith(403, 'https://example.com/fragment.ts');
  });

  it.each([
    ['after a try that refused nothing', [404, 403], LOST],
    ['when the refusal is the last word too', [403, 403], [404, {}, []]],
  ])('tells of a refused link once, %s', async (name, direct, last) => {
    // The first try asks the page alone, the next two the host and then the page.
    const page = pageAnswering([[206, {'content-type': 'video/mp4'}, [1]], LOST, LOST, last]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    const answers = [403, ...direct];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', {status: answers.shift() ?? 403})));
    await load();
    const recorder = makeCallbackRecorder();
    recorder.onRefused = vi.fn();
    const loader = new FetchLoader();
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({maxRetry: 2}));
    await vi.runAllTimersAsync();
    expect(recorder.onRefused).toHaveBeenCalledExactlyOnceWith(403, 'https://example.com/fragment.ts');
    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
  });

  it('stops waiting for the page once the link came anew', async () => {
    const page = pageAnswering([[206, {'content-type': 'video/mp4'}, [1]], ['error', 'NetworkError when attempting to fetch resource.']]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', {status: 403})));
    await load();
    const recorder = makeCallbackRecorder();
    const loader = new FetchLoader();
    // As a player set up again with the new link does.
    recorder.onRefused = vi.fn(() => loader.abort());
    loader.addCallbacks(recorder);
    loader.load(makeRequest(), makeConfig({maxRetry: 6}));
    await vi.runAllTimersAsync();
    expect(recorder.onRefused).toHaveBeenCalledTimes(1);
    expect(recorder.calls).toEqual([]);
    expect(page.seen).toHaveLength(3);
  });

  it('gives up on such a page after its last try, with the page\'s own reason', async () => {
    const page = pageAnswering([[206, {'content-type': 'video/mp4'}, [1]], ['error', 'NetworkError when attempting to fetch resource.']]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', {status: 403})));
    await load();
    const failed = await load(makeRequest(), makeConfig({maxRetry: 2}));
    expect(failed.calls.map((c) => c.type)).toEqual(['onError']);
    expect(failed.calls[0].args[0].error).toEqual({code: 0, text: 'NetworkError when attempting to fetch resource.', viaPage: true});
    expect(page.seen).toHaveLength(4);
  });

  it('gives the page its own time to answer: also when asked after a refusal, and when its route goes meanwhile', async () => {
    const firstByteTimeout = (retries, viaPage) => (viaPage ? 30000 : 5000);
    const page = pageAnswering([[206, {'content-range': 'bytes 0-0/9'}, [1]]], 8000);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    const direct = vi.fn(async () => new Response('Forbidden', {status: 403}));
    vi.stubGlobal('fetch', direct);
    const config = makeConfig({maxRetry: 6, firstByteTimeout});
    const refused = await load(makeRequest(), config);
    expect(refused.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
    expect([direct.mock.calls.length, page.seen.length]).toEqual([1, 1]);

    // Another download's failure takes the host's route away while this one waits.
    setTimeout(() => PageFetch.unroute('https://example.com/fragment.ts'), 1000);
    const routed = await load(makeRequest(), config);
    expect(routed.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
    expect([direct.mock.calls.length, page.seen.length]).toEqual([1, 2]);
  });

  it('names no page in an error that never went through one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', {status: 403})));
    const recorder = await load();
    expect(recorder.calls[0].args[0].error.page).toBeUndefined();
  });

  it('asks no page for a playlist answered as a web page, nor for a server error', async () => {
    const page = pageAnswering([[200, {}, [1]]]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('#EXTM3U', {status: 200, headers: {'content-type': 'text/html'}})));
    const playlist = await load(makeRequest({responseType: 'text'}));
    expect(playlist.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', {status: 500})));
    await load();
    expect(page.seen).toEqual([]);
  });

  it('takes a refused playlist from the page, and loads its host through the page only on media', async () => {
    const page = pageAnswering([[200, {'content-type': 'application/vnd.apple.mpegurl'}, [35, 69, 88, 84]]]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', {status: 403})));
    const recorder = await load(makeRequest({url: 'https://example.com/index.m3u8', responseType: 'text'}));
    expect(recorder.calls.map((c) => c.type)).toEqual(['onProgress', 'onSuccess']);
    expect(recorder.calls[1].args[0].data).toBe('#EXT');
    expect(PageFetch.routes('https://example.com/a.ts')).toBe(false);
  });

  it('takes no web page from the page, for a playlist neither: the refusal stands, for the link\'s renewal', async () => {
    // A site's "not found" page or an app's fallback page in place of the playlist would hide the
    // 403 the link's renewal (FreshLink) waits for.
    const page = pageAnswering([[200, {'content-type': 'text/html'}, [60]]]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', {status: 403})));
    const playlist = await load(makeRequest({url: 'https://example.com/index.m3u8', responseType: 'text'}));
    expect(playlist.calls.map((c) => c.type)).toEqual(['onError']);
    expect(playlist.calls[0].args[0].error.code).toBe(403);
    const media = await load();
    expect(media.calls[0].args[0].error.code).toBe(403);
    expect(PageFetch.routes('https://example.com/a.ts')).toBe(false);
  });

  it('goes direct again when the page refuses a routed host, and keeps the refusal', async () => {
    const page = pageAnswering([[206, {'content-range': 'bytes 0-0/9'}, [1]], [403, {}, []]]);
    PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
    const direct = vi.fn(async () => new Response('Forbidden', {status: 403}));
    vi.stubGlobal('fetch', direct);
    await load();
    expect(PageFetch.routes('https://example.com/fragment.ts')).toBe(true);

    const refused = await load();
    expect(refused.calls.map((c) => c.type)).toEqual(['onError']);
    expect(refused.calls[0].args[0].error.code).toBe(403);
    expect(direct).toHaveBeenCalledTimes(1);
    expect(PageFetch.routes('https://example.com/fragment.ts')).toBe(false);
  });

  it('goes direct again when the page cannot load a routed host, or gives a web page for media', async () => {
    for (const [answer, what] of [[['error', 'The page is gone'], 'a failure'], [[200, {'content-type': 'text/html'}, [60]], 'a web page']]) {
      const page = pageAnswering([[206, {'content-range': 'bytes 0-0/9'}, [1]], answer]);
      PageFetch.configure(null);
      PageFetch.configure({tabId: 1, frameId: 0}, page.connect);
      vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', {status: 403})));
      await load();
      expect(PageFetch.routes('https://example.com/fragment.ts'), what).toBe(true);
      const failed = await load();
      expect(failed.calls.map((c) => c.type), what).toEqual(['onError']);
      expect(PageFetch.routes('https://example.com/fragment.ts'), what).toBe(false);
    }
  });

  it('is as before without a page to load through', async () => {
    PageFetch.configure(null);
    const direct = vi.fn(async () => new Response('Forbidden', {status: 403}));
    vi.stubGlobal('fetch', direct);
    const recorder = await load();
    expect(recorder.calls.map((c) => c.type)).toEqual(['onError']);
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it('tells a refusal by its status, and a web page only where media was asked for', () => {
    for (const status of [401, 403, 404, 410]) {
      expect(isRefusal(new Response('', {status}), false), String(status)).toBe(true);
    }
    for (const status of [200, 206, 416, 429, 500, 503]) {
      expect(isRefusal(new Response('', {status}), true), String(status)).toBe(false);
    }
    const html = () => new Response('', {status: 200, headers: {'content-type': 'TEXT/HTML; charset=utf-8'}});
    expect(isRefusal(html(), true)).toBe(true);
    expect(isRefusal(html(), false)).toBe(false);
    expect(isRefusal(new Response('', {status: 200, headers: {'content-type': 'text/htmlx'}}), true)).toBe(false);
  });
});
