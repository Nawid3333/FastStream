// A small stand-in DOM for content.js and overlay-guard.js, run in Node (vm): their bookkeeping,
// not Firefox's layout.

import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
// The scripts' text, which vitest includes when it loads this module (?raw): read at run
// time, the code run below was "user-provided" to CodeQL (js/code-injection).
import pageListenersSource from '../../chrome/page-listeners.js?raw';
import overlayGuardSource from '../../chrome/overlay-guard.js?raw';
import episodeLinksSource from '../../chrome/episode-links.js?raw';
import pageObjectsSource from '../../chrome/page-objects.js?raw';
import pageQualitiesSource from '../../chrome/page-qualities.js?raw';
import pageSubtitlesSource from '../../chrome/page-subtitles.js?raw';
import pageQualityControlSource from '../../chrome/page-quality-control.js?raw';
import pageWrittenQualitiesSource from '../../chrome/page-written-qualities.js?raw';
import contentSource from '../../chrome/content.js?raw';

const CAMEL_PROPERTIES = [
  'width',
  'height',
  'overflow',
  'margin',
  'contain',
  'display',
  'position',
  'zIndex',
  'border',
  'borderRadius',
  'boxShadow',
  'transition',
  'visibility',
  'top',
  'left',
  'right',
  'bottom',
  'opacity',
  'padding',
];

/** An element's inline style (CSSStyleDeclaration). */
export class FakeStyle {
  constructor(owner) {
    this.owner = owner;
    /** @type {Map<string, {value: string, priority: string}>} */
    this.props = new Map();
  }

  setProperty(name, value, priority = '') {
    this.owner.hasStyle = true;
    if (value === null || value === undefined || value === '') {
      this.props.delete(name);
      return;
    }
    this.props.set(name, {value: String(value), priority: priority || ''});
  }

  getPropertyValue(name) {
    return this.props.has(name) ? this.props.get(name).value : '';
  }

  getPropertyPriority(name) {
    return this.props.has(name) ? this.props.get(name).priority : '';
  }

  removeProperty(name) {
    const value = this.getPropertyValue(name);
    this.props.delete(name);
    return value;
  }

  /** How many properties it has, as a CSSStyleDeclaration's longhands. */
  get length() {
    return this.props.size;
  }

  /**
   * @param {number} index
   * @return {string} The name of the property at that place, '' past the end.
   */
  item(index) {
    return Array.from(this.props.keys())[index] ?? '';
  }

  get cssText() {
    return Array.from(this.props, ([name, {value, priority}]) =>
      `${name}: ${value}${priority ? ' !important' : ''};`).join(' ');
  }

  set cssText(text) {
    this.props.clear();
    for (const part of String(text).split(';')) {
      const colon = part.indexOf(':');
      if (colon === -1) continue;
      const name = part.slice(0, colon).trim();
      let value = part.slice(colon + 1).trim();
      let priority = '';
      if (value.endsWith('!important')) {
        priority = 'important';
        value = value.slice(0, -'!important'.length).trim();
      }
      if (name && value) this.props.set(name, {value, priority});
    }
  }
}

for (const camel of CAMEL_PROPERTIES) {
  const name = camel.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
  Object.defineProperty(FakeStyle.prototype, camel, {
    get() {
      return this.getPropertyValue(name);
    },
    set(value) {
      this.setProperty(name, value);
    },
  });
}

/**
 * Whether an element matches a selector: a tag or '*', then any number of .class and
 * [attr], [attr="value"], [attr^="value"] or [attr*="value"] (each with an optional i for
 * case), or a comma-separated list of those; and :not([attr]) at its end.
 * @param {FakeElement} el - The element.
 * @param {string} selector - The selector.
 * @return {boolean}
 */
function matches(el, selector) {
  return selector.split(',').some((one) => {
    const compound = /^\s*([a-zA-Z*][\w-]*)?((?:\.[\w-]+|\[[a-z-]+(?:[\^*]?="[^"]*"(?:\s+i)?)?\])*)(?::not\(\[([a-z-]+)\]\))?\s*$/.exec(one);
    if (!compound) throw new Error('contentDom: unsupported selector ' + one);
    const [, tag, parts, without] = compound;
    if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    if (without && el.getAttribute(without) !== null) return false;
    for (const [, className, attr, operator, value, caseless] of
      parts.matchAll(/\.([\w-]+)|\[([a-z-]+)(?:([\^*]?=)"([^"]*)"(\s+i)?)?\]/g)) {
      if (className) {
        if (!(el.getAttribute('class') || '').split(/\s+/).includes(className)) return false;
        continue;
      }
      let actual = el.getAttribute(attr);
      if (actual === null) return false;
      if (!operator) continue;
      let wanted = value;
      if (caseless) {
        actual = actual.toLowerCase();
        wanted = wanted.toLowerCase();
      }
      if (operator === '=' && actual !== wanted) return false;
      if (operator === '^=' && !actual.startsWith(wanted)) return false;
      if (operator === '*=' && !actual.includes(wanted)) return false;
    }
    return true;
  });
}

/** An element. Its box is `rect` ({x, y, width, height}, or a function giving one). */
export class FakeElement {
  constructor(doc, tagName) {
    this.ownerDocument = doc;
    this.tagName = tagName.toUpperCase();
    this.nodeType = 1;
    this.parentNode = null;
    this.children = [];
    this.attrs = new Map();
    this.hasStyle = false;
    this.style = new FakeStyle(this);
    this.dataset = {};
    this.classList = [];
    this.listeners = [];
    this.shadowRoot = null;
    this.id = '';
    this.rect = {x: 0, y: 0, width: 0, height: 0};
    // Paint order: later in the document is painted above, unless set.
    this.z = doc.nextZ++;
    if (this.tagName === 'IFRAME') {
      this.contentWindow = {postMessage() {}};
    }
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument;
  }

  // The document, the shadow root the element is in (a test's stand-in element whose
  // nodeType is 11), or the top of a tree out of the document.
  getRootNode() {
    let node = this;
    while (node.parentNode && node.nodeType !== 11) node = node.parentNode;
    return node;
  }

  get src() {
    return this.getAttribute('src') || '';
  }

  set src(value) {
    this.setAttribute('src', value);
  }

  getAttribute(name) {
    if (name === 'style') return this.hasStyle ? this.style.cssText : null;
    if (name === 'id') return this.id || null;
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }

  setAttribute(name, value) {
    if (name === 'style') {
      this.hasStyle = true;
      this.style.cssText = value;
    } else if (name === 'id') {
      this.id = String(value);
    } else {
      this.attrs.set(name, String(value));
    }
  }

  hasAttribute(name) {
    return this.getAttribute(name) !== null;
  }

  removeAttribute(name) {
    if (name === 'style') {
      this.hasStyle = false;
      this.style.props.clear();
    } else {
      this.attrs.delete(name);
    }
  }

  getBoundingClientRect() {
    const r = typeof this.rect === 'function' ? this.rect() : this.rect;
    return {
      x: r.x,
      y: r.y,
      left: r.x,
      top: r.y,
      width: r.width,
      height: r.height,
      right: r.x + r.width,
      bottom: r.y + r.height,
    };
  }

  get clientWidth() {
    return this.getBoundingClientRect().width;
  }

  get clientHeight() {
    return this.getBoundingClientRect().height;
  }

  /** @return {Array<FakeElement>} Every element below this one, in document order. */
  descendants() {
    const found = [];
    const walk = (el) => {
      for (const child of el.children) {
        found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelectorAll(selector) {
    return this.descendants().filter((el) => matches(el, selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  matches(selector) {
    return matches(this, selector);
  }

  contains(other) {
    for (let node = other; node; node = node.parentNode) {
      if (node === this) return true;
    }
    return false;
  }

  appendChild(node) {
    return this.insertBefore(node, null);
  }

  insertBefore(node, ref) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const at = ref ? this.children.indexOf(ref) : this.children.length;
    if (at === -1) throw new Error('contentDom: insertBefore a node that is not a child');
    this.children.splice(at, 0, node);
    node.parentNode = this;
    this.ownerDocument.mutated(this);
    return node;
  }

  removeChild(node) {
    const at = this.children.indexOf(node);
    if (at === -1) throw new Error('contentDom: removeChild of a node that is not a child');
    this.children.splice(at, 1);
    node.parentNode = null;
    this.ownerDocument.mutated(this);
    return node;
  }

  replaceChild(node, old) {
    this.insertBefore(node, old);
    return this.removeChild(old);
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  replaceWith(node) {
    if (this.parentNode) this.parentNode.replaceChild(node, this);
  }

  addEventListener(type, listener) {
    this.listeners.push({type, listener});
  }

  removeEventListener(type, listener) {
    this.listeners = this.listeners.filter((l) => l.type !== type || l.listener !== listener);
  }

  pause() {
    this.paused = true;
  }
}

/** A document: <html> with <head> and <body>. */
export class FakeDocument {
  constructor() {
    this.nodeType = 9;
    this.nextZ = 0;
    this.listeners = [];
    this.observers = new Set();
    this.parentNode = null;
    this.fullscreenEnabled = true;
    this.fullscreenElement = null;
    this.baseURI = 'https://site.example/page';
    this.documentElement = this.createElement('html');
    this.documentElement.parentNode = this;
    this.head = this.createElement('head');
    this.body = this.createElement('body');
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tagName) {
    return new FakeElement(this, tagName);
  }

  querySelectorAll(selector) {
    return [this.documentElement, ...this.documentElement.descendants()].filter((el) => matches(el, selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  /**
   * The elements whose box holds a point, topmost first (by `z`); an element with
   * pointer-events: none is left out, as Firefox's hit test leaves it out.
   * @param {number} x - The point.
   * @param {number} y - The point.
   * @return {Array<FakeElement>}
   */
  elementsFromPoint(x, y) {
    return this.querySelectorAll('*').filter((el) => {
      if (el.style.getPropertyValue('pointer-events') === 'none' || el.pointerEventsNone) return false;
      const r = el.getBoundingClientRect();
      return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    }).sort((a, b) => b.z - a.z);
  }

  addEventListener(type, listener) {
    this.listeners.push({type, listener});
  }

  removeEventListener() {}

  /**
   * Runs the MutationObservers that see a change of a node's children once the current task
   * is done, as Firefox does (with no records: the scripts' own lists are what is tested).
   * An observer sees it when it watches the node or a node above it in the same tree: not
   * from outside a shadow root (a stand-in node of type 11) the node is in.
   * @param {Object} parent - The node whose children changed.
   */
  mutated(parent) {
    for (let node = parent; node; node = node.nodeType === 11 ? null : node.parentNode) {
      for (const observer of this.observers) {
        if (observer.targets.has(node)) (this.mutationsDue ??= new Set()).add(observer);
      }
    }
    if (this.mutationQueued || !this.mutationsDue?.size) return;
    this.mutationQueued = true;
    queueMicrotask(() => {
      this.mutationQueued = false;
      const due = [...this.mutationsDue];
      this.mutationsDue.clear();
      for (const observer of due) {
        if (this.observers.has(observer)) observer.callback([], observer);
      }
    });
  }
}

/**
 * A page with content.js (and overlay-guard.js, which it uses) loaded in it.
 * @param {Object} [options]
 * @param {string} [options.hostname] - The page's host.
 * @param {Array<Object>} [options.entries] - Its Resource Timing entries.
 * @param {Object<string, string>} [options.responses] - What its requests get, by URL.
 * @param {boolean} [options.observer] - Whether it has PerformanceObserver, which is told
 *   of every entry, where the timeline (getEntriesByType) keeps the first 250.
 * @param {boolean} [options.inFrame] - Whether it is a frame in another page (window.top is not its window).
 * @param {Object} [options.location] - Its location when the scripts start (about:blank for a frame a page writes).
 * @return {Object} The page: its document, what content.js sent, and how to talk to it.
 */
export function loadContentScript({
  hostname = 'site.example',
  entries = [],
  responses = {},
  observer = false,
  inFrame = false,
  location = null,
} = {}) {
  const document = new FakeDocument();
  const sent = [];
  let onMessage = null;
  const windowListeners = [];
  const timers = [];
  const intervals = new Map();
  let now = 0;

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
    }
    observe(target) {
      this.targets.add(target);
      document.observers.add(this);
    }
    disconnect() {
      this.targets.clear();
      document.observers.delete(this);
    }
  }

  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
    }
    observe() {}
    disconnect() {}
  }

  class FakeIntersectionObserver {
    constructor(callback) {
      this.callback = callback;
    }
    observe(el) {
      // Everything with a box is on screen.
      const r = el.getBoundingClientRect();
      Promise.resolve().then(() => this.callback([{intersectionRatio: r.width > 0 && r.height > 0 ? 1 : 0}], this));
    }
    disconnect() {}
  }

  const context = {
    document,
    location: location || {
      hostname,
      href: `https://${hostname}/page`,
      protocol: 'https:',
      origin: `https://${hostname}`,
      pathname: '/page',
      search: '',
    },
    navigator: {userActivation: {isActive: false}},
    performance: {
      timeOrigin: 1000,
      // The page's clock is the harness's (advance()).
      now: () => now,
      getEntriesByType: (type) => (type === 'resource' ? entries.slice(0, 250) : []),
    },
    screen: {width: 1920, height: 1080},
    innerWidth: 1280,
    innerHeight: 720,
    crypto: webcrypto,
    URL,
    URLSearchParams,
    TextDecoder,
    Node: {ELEMENT_NODE: 1},
    ShadowRoot: class ShadowRoot {},
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    IntersectionObserver: FakeIntersectionObserver,
    // Answers with `responses` (URL -> text or a function making the Response; 404 otherwise); a
    // bad host rejects, as fetch() does.
    fetch: async (url, init) => {
      if (url.startsWith('http://[')) throw new TypeError(`${url} is not a valid URL.`);
      if (typeof responses[url] === 'function') return responses[url](init);
      const found = url in responses;
      return new Response(found ? responses[url] : '', {status: found ? 200 : 404});
    },
    AbortController,
    AbortSignal,
    Blob,
    console: {log() {}, error() {}, warn() {}, debug() {}, info() {}},
    setTimeout: (fn, ms = 0) => {
      timers.push({at: now + ms, fn});
      return timers.length;
    },
    clearTimeout: () => {},
    setInterval: (fn) => {
      const id = intervals.size ? Math.max(...intervals.keys()) + 1 : 1;
      intervals.set(id, fn);
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
    addEventListener: (type, listener) => windowListeners.push({type, listener}),
    removeEventListener: () => {},
    parent: {postMessage() {}},
    // An element's `computed` gives any other property too (transform, contain).
    getComputedStyle: (el) => ({
      ...el.computed,
      display: el.style.getPropertyValue('display') || el.computed?.display || 'block',
      position: el.style.getPropertyValue('position') || el.computed?.position || 'static',
      overflow: el.computed?.overflow || 'visible',
      zIndex: 'auto',
      border: '',
      borderRadius: '',
      boxShadow: '',
    }),
    chrome: {
      runtime: {
        getURL: (file) => 'moz-extension://test/' + file,
        lastError: undefined,
        onMessage: {addListener: (listener) => {
          onMessage = listener;
        }},
        sendMessage: (message, callback) => {
          sent.push(message);
          if (callback) {
            callback(undefined);
            return undefined;
          }
          return Promise.resolve(undefined);
        },
      },
    },
  };
  if (observer) {
    context.PerformanceObserver = class {
      constructor(callback) {
        this.callback = callback;
      }
      observe() {
        queueMicrotask(() => this.callback({getEntries: () => entries}, this));
      }
    };
  }
  context.window = context;
  context.top = inFrame ? {} : context;
  vm.createContext(context);
  for (const [file, source] of [
    ['chrome/page-listeners.js', pageListenersSource],
    ['chrome/overlay-guard.js', overlayGuardSource],
    ['chrome/episode-links.js', episodeLinksSource],
    ['chrome/page-qualities.js', pageQualitiesSource],
    ['chrome/page-objects.js', pageObjectsSource],
    ['chrome/page-subtitles.js', pageSubtitlesSource],
    ['chrome/page-written-qualities.js', pageWrittenQualitiesSource],
    ['chrome/page-quality-control.js', pageQualityControlSource],
    ['chrome/content.js', contentSource],
  ]) {
    vm.runInContext(source, context, {filename: file});
  }

  return {
    document,
    window: context,
    sent,
    timers,
    /** overlay-guard.js's OverlayGuard. */
    overlayGuard: vm.runInContext('OverlayGuard', context),
    /** Runs every interval timer once (the overlay guard's checks). */
    runIntervals() {
      for (const fn of [...intervals.values()]) fn();
    },
    /**
     * Sends content.js a message, as the background does.
     * @param {Object} request - The message.
     * @return {Promise<*>} Its answer; undefined when it gives none.
     */
    send(request) {
      return new Promise((resolve) => {
        // Copied when sent, as Firefox copies it: what the script changes after is not in it.
        const sendResponse = (response) => resolve(response === undefined ? undefined : structuredClone(response));
        const async = onMessage(request, {id: 'test'}, sendResponse);
        if (async !== true) resolve(undefined);
      });
    },
    /**
     * Fires an event at the window's listeners (pointerdown, keydown...), trusted unless
     * the event says otherwise, as Firefox's own input is.
     * @param {string} type - The event type.
     * @param {Object} [event] - Its fields.
     */
    dispatchWindow(type, event = {}) {
      for (const {type: listening, listener} of windowListeners) {
        if (listening === type) listener({type, isTrusted: true, composedPath: () => [], ...event});
      }
    },
    /**
     * Fires an event at the document's listeners (a media event, which content.js takes in
     * the capture phase), trusted unless the event says otherwise.
     * @param {string} type - The event type.
     * @param {Object} [event] - Its fields (target: the element).
     */
    dispatchDocument(type, event = {}) {
      for (const {type: listening, listener} of document.listeners) {
        if (listening === type) listener({type, isTrusted: true, ...event});
      }
    },
    /**
     * Posts a message to the page's window, as a frame in it does.
     * @param {*} data - The message.
     * @param {Object} source - The window it comes from.
     */
    postMessage(data, source) {
      for (const {type, listener} of windowListeners) {
        if (type === 'message') listener({data, source});
      }
    },
    /**
     * Runs the timers due within this many milliseconds, in order.
     * @param {number} ms - How far to move the clock.
     */
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = timers.filter((t) => !t.done && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.done = true;
        now = due.at;
        due.fn();
      }
      now = until;
    },
  };
}
