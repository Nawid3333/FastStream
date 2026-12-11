import vm from 'node:vm';
import {describe, expect, it} from 'vitest';

// The script's text, as a module of this repository (vite's ?raw), not a file read at run
// time: running what a read returned is CodeQL's js/code-injection (local sources).
import source from '../../chrome/custom/instagram_inject.js?raw';

// instagram_inject.js runs in Instagram's page and reads every XHR response for a
// video_dash_manifest. A response with the key but only empty values (media still being
// processed), or one that is not an object at all, threw a TypeError inside the page's
// own XHR handling, before the guard written for it.

/**
 * Runs the script against a stand-in XMLHttpRequest, and the page's fetch.
 * @param {function(...*): Promise<Response>} [fetch] - The page's fetch.
 * @param {Object} [json] - The page's JSON, to watch what is parsed.
 * @return {{posted: Array<Object>, errors: Array<Array<*>>, respond: function(string): void,
 *   window: {fetch: function(...*): Promise<Response>}, XHR: Function}}
 */
function load(fetch, json, page = {}) {
  const posted = [];
  // The page: its JSON script tags, and whether it is still being parsed.
  const ready = [];
  const document = {
    readyState: page.loading ? 'loading' : 'complete',
    querySelectorAll: (selector) => (selector === 'script[type="application/json"]' ?
      (page.scripts || []).map((textContent) => ({textContent})) : []),
    addEventListener: (type, listener) => {
      if (type === 'DOMContentLoaded') ready.push(listener);
    },
  };
  const errors = [];
  class FakeXHR {
    constructor() {
      this.listeners = [];
      this.readyState = 0;
      this.responseType = '';
      this.responseText = '';
    }
    open() {}
    addEventListener(type, listener) {
      if (type === 'readystatechange') this.listeners.push(listener);
    }
  }
  const context = {
    XMLHttpRequest: FakeXHR,
    document,
    window: {postMessage: (data) => posted.push(data), fetch},
    console: {error: (...args) => errors.push(args), log() {}},
    ...(json ? {JSON: json} : {}),
  };
  vm.runInNewContext(source, context);
  return {
    posted,
    errors,
    // The page parsed: what waited for DOMContentLoaded runs.
    parsed: () => ready.splice(0).forEach((listener) => listener()),
    window: context.window,
    XHR: context.XMLHttpRequest,
    respond(text) {
      const xhr = new context.XMLHttpRequest();
      xhr.open('GET', '/graphql');
      xhr.readyState = 4;
      xhr.responseText = text;
      for (const listener of xhr.listeners) listener({});
    },
  };
}

describe('instagram_inject.js', () => {
  it('posts the manifest a reel opened by its address has in the page\'s data', () => {
    // Live check: signed out, a reel's page brings its video_dash_manifest in a
    // JSON script tag, no response holds it, and FastStream got only the byte-range pieces.
    const page = load(undefined, undefined, {loading: true, scripts: [
      JSON.stringify({require: [['ScheduledServerJS', {user: {name: 'x'}}]]}),
      JSON.stringify({require: [{items: [{video_dash_manifest: '<MPD reel/>'}]}]}),
    ]});
    // Read once the page is parsed: the script runs before its tags exist.
    expect(page.posted).toEqual([]);
    page.parsed();
    expect(page.posted).toEqual([{type: 'fs_source_detected', value: '<MPD reel/>', ext: 'mpd'}]);
  });

  it('reads the page\'s data at once when it is parsed already', () => {
    const page = load(undefined, undefined, {scripts: [JSON.stringify({a: {video_dash_manifest: '<MPD/>'}})]});
    expect(page.posted).toEqual([{type: 'fs_source_detected', value: '<MPD/>', ext: 'mpd'}]);
  });

  it('parses no response that cannot hold a manifest', () => {
    // Every text response of Instagram's was parsed, for a key few of them hold.
    let parsed = 0;
    const page = load(undefined, {
      parse: (text) => {
        parsed++;
        return JSON.parse(text);
      },
      stringify: JSON.stringify,
    });
    page.respond(JSON.stringify({data: {user: {name: 'x', posts: [1, 2, 3]}}}));
    page.respond('<html>not json</html>');
    expect(parsed).toBe(0);
    page.respond(JSON.stringify({b: [{video_dash_manifest: '<MPD/>'}]}));
    expect(parsed).toBe(1);
    expect(page.posted).toEqual([{type: 'fs_source_detected', value: '<MPD/>', ext: 'mpd'}]);
  });


  it('posts the first manifest that has a value', () => {
    const page = load();
    page.respond(JSON.stringify({a: {video_dash_manifest: ''}, b: [{video_dash_manifest: '<MPD/>'}]}));
    expect(page.posted).toEqual([{type: 'fs_source_detected', value: '<MPD/>', ext: 'mpd'}]);
  });

  it('posts nothing, and throws nothing, when every manifest is empty', () => {
    const page = load();
    expect(() => page.respond(JSON.stringify({video_dash_manifest: '', x: {video_dash_manifest: null}})))
        .not.toThrow();
    expect(page.posted).toEqual([]);
  });

  it('ignores a JSON response that is not an object', () => {
    const page = load();
    for (const text of ['42', '"text"', 'null', 'true']) {
      expect(() => page.respond(text), text).not.toThrow();
    }
    expect(page.posted).toEqual([]);
  });

  it('ignores a response without a manifest, and one that is not JSON', () => {
    const page = load();
    expect(() => page.respond('{"data": {"user": 1}}')).not.toThrow();
    expect(() => page.respond('<html>')).not.toThrow();
    expect(page.posted).toEqual([]);
  });

  it('logs no error for a response that has nothing to do with video', () => {
    // Every JSON response of the page put "No video_dash_manifest found" in its console.
    const page = load();
    page.respond('{"data": {"user": 1}}');
    expect(page.errors).toEqual([]);
  });

  /**
   * A finished request of another responseType, whose responseText throws as a browser's
   * does for anything but '' and 'text'.
   * @param {Object} page - load()'s result.
   * @param {string} type - The responseType.
   * @param {*} response - xhr.response.
   */
  function respondAs(page, type, response) {
    const xhr = new page.XHR();
    xhr.open('GET', '/graphql');
    xhr.readyState = 4;
    xhr.responseType = type;
    xhr.response = response;
    Object.defineProperty(xhr, 'responseText', {get() {
      throw new Error('InvalidStateError: responseText is only for a text response');
    }});
    for (const listener of xhr.listeners) listener({});
  }

  it('reads a JSON-typed response from its parsed value, never its responseText', () => {
    // Read responseText for every non-arraybuffer request: a 'json' one threw in the page.
    const page = load();
    expect(() => respondAs(page, 'json', {a: {video_dash_manifest: '<MPD/>'}})).not.toThrow();
    expect(page.posted).toEqual([{type: 'fs_source_detected', value: '<MPD/>', ext: 'mpd'}]);
    expect(() => respondAs(page, 'json', null)).not.toThrow();
  });

  it('leaves a blob or document response alone', () => {
    const page = load();
    expect(() => respondAs(page, 'blob', {})).not.toThrow();
    expect(() => respondAs(page, 'document', {})).not.toThrow();
    expect(page.posted).toEqual([]);
  });
});

describe('instagram_inject.js, responses loaded with fetch', () => {
  const MANIFEST = JSON.stringify({data: {video_dash_manifest: '<MPD/>'}});

  /**
   * Lets the script's reading of a response finish.
   */
  async function settle() {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  }

  it('posts the manifest of a JSON response, and the page still reads its own response', async () => {
    // XHR only: what Instagram loaded with fetch was never seen.
    const response = new Response(MANIFEST, {headers: {'Content-Type': 'application/json; charset=utf-8'}});
    const page = load(async () => response);
    const got = await page.window.fetch('/graphql/query');
    expect(got).toBe(response);
    expect(await got.text()).toBe(MANIFEST);
    await settle();
    expect(page.posted).toEqual([{type: 'fs_source_detected', value: '<MPD/>', ext: 'mpd'}]);
  });

  it('reads a JavaScript or HTML response too', async () => {
    const page = load(async (url) => new Response(MANIFEST, {headers: {'Content-Type': url}}));
    await page.window.fetch('text/javascript; charset=utf-8');
    await page.window.fetch('text/html');
    await settle();
    expect(page.posted).toHaveLength(2);
  });

  it('copies no video, image or bytes response', async () => {
    let copies = 0;
    const page = load(async (url) => {
      const response = new Response(MANIFEST, {headers: {'Content-Type': url}});
      const clone = response.clone.bind(response);
      response.clone = () => {
        copies++;
        return clone();
      };
      return response;
    });
    // A stream may never end: its copy was read, and held, for as long as the page lived.
    for (const type of [
      'video/mp4',
      'image/jpeg',
      'application/octet-stream',
      '',
      'text/event-stream',
      'application/x-ndjson',
      'application/json-seq',
      'application/stream+json',
    ]) {
      await page.window.fetch(type);
    }
    await settle();
    expect(copies).toBe(0);
    expect(page.posted).toEqual([]);
  });

  it('passes the page\'s arguments on, and its failure back unchanged', async () => {
    const calls = [];
    const failure = new TypeError('NetworkError');
    const page = load(async (...args) => {
      calls.push(args);
      throw failure;
    });
    await expect(page.window.fetch('/a', {method: 'POST'})).rejects.toBe(failure);
    await settle();
    expect(calls).toEqual([['/a', {method: 'POST'}]]);
    expect(page.posted).toEqual([]);
  });

  it('leaves a page without fetch as it was', () => {
    const page = load(undefined);
    expect(page.window.fetch).toBeUndefined();
  });
});
