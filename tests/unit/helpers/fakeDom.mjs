// A small stand-in DOM built from a page's HTML, for unit tests of page scripts that run in
// Node (vitest's environment is 'node', and no DOM library is installed). It knows the
// little those scripts use: ids, classes, data-* and other attributes, the element tree,
// simple selectors (tag, .class, #id, [attr], tag.class, and lists of those), listeners
// called directly by the test (no bubbling; the document's capture-phase listeners hear an
// element's event first, as in a browser), a window for the document, and focus. It is no browser: layout, CSS and
// events the script does not listen for are not there.

// Elements this HTML writes without a closing tag (an <option> inside a <datalist>).
const VOID = new Set(['input', 'br', 'meta', 'link', 'img', 'hr', 'source', 'option']);

const camel = (name) => name.replace(/-([a-z])/g, (m, c) => c.toUpperCase());

/**
 * @param {boolean|{capture?: boolean}} [options] - addEventListener's third argument.
 * @return {boolean} Whether it asks for the capture phase.
 */
const isCapture = (options) => options === true || !!(options && typeof options === 'object' && options.capture);

/**
 * An event as a test fires it: its properties, and what listeners do to it.
 * @param {string} type
 * @param {Object} target
 * @param {Object} props
 * @return {Object}
 */
function fakeEvent(type, target, props) {
  return {
    type,
    target,
    currentTarget: target,
    defaultPrevented: false,
    propagationStopped: false,
    immediatePropagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    stopImmediatePropagation() {
      this.propagationStopped = true;
      this.immediatePropagationStopped = true;
    },
    ...props,
  };
}

/**
 * Calls the listeners of a list until one stops the event's propagation at once.
 * @param {Function[]|undefined} list
 * @param {Object} self - What `this` is for them.
 * @param {Object} event
 */
function callListeners(list, self, event) {
  for (const fn of (list || []).slice()) {
    fn.call(self, event);
    if (event.immediatePropagationStopped) return;
  }
}

/** One element of the stand-in DOM. */
export class FakeElement {
  /**
   * @param {FakeDocument} doc - The document it belongs to.
   * @param {string} tag - Its tag name.
   * @param {Object<string, string>} [attrs] - Its attributes.
   */
  constructor(doc, tag, attrs = {}) {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    // Layout, as the test sets it: getBoundingClientRect() answers with `rect`.
    this.rect = {left: 0, top: 0, width: 0, height: 0};
    this.offsetLeft = 0;
    this.offsetTop = 0;
    this.clientWidth = 0;
    this.clientHeight = 0;
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
      values: () => [...classes],
    };
    for (const [name, value] of Object.entries(attrs)) {
      this.setAttribute(name, value);
    }
  }

  get className() {
    return this.classList.values().join(' ');
  }

  set className(value) {
    for (const name of this.classList.values()) this.classList.remove(name);
    this.classList.add(...String(value).split(/\s+/).filter(Boolean));
  }

  get id() {
    return this.attributes.id || '';
  }

  set id(value) {
    this.attributes.id = String(value);
  }

  setAttribute(name, value) {
    value = String(value);
    this.attributes[name] = value;
    if (name === 'class') {
      this.className = value;
    } else if (name.startsWith('data-')) {
      this.dataset[camel(name.slice(5))] = value;
    } else if (name === 'style') {
      for (const rule of value.split(';')) {
        const [prop, ...rest] = rule.split(':');
        if (prop.trim()) this.style[camel(prop.trim())] = rest.join(':').trim();
      }
    } else if (name === 'value') {
      this.value = value;
    } else if (name === 'hidden') {
      this.hidden = true;
    }
  }

  getAttribute(name) {
    if (name === 'class') return this.className;
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }

  hasAttribute(name) {
    return this.getAttribute(name) !== null;
  }

  removeAttribute(name) {
    delete this.attributes[name];
    if (name === 'hidden') this.hidden = false;
  }

  appendChild(child) {
    child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  // Elements only: no text nodes here.
  append(...children) {
    children.forEach((child) => this.appendChild(child));
  }

  insertBefore(child, reference) {
    if (!reference) return this.appendChild(child);
    child.remove();
    child.parentNode = this;
    this.children.splice(this.children.indexOf(reference), 0, child);
    return child;
  }

  removeChild(child) {
    if (child.parentNode !== this) throw new Error('fakeDom: not a child');
    child.remove();
    return child;
  }

  get firstChild() {
    return this.children[0] || null;
  }

  select() {}

  replaceChildren(...children) {
    for (const child of [...this.children]) child.remove();
    children.forEach((child) => this.appendChild(child));
  }

  remove() {
    if (this.parentNode) {
      const siblings = this.parentNode.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentNode = null;
    }
  }

  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument.documentElement;
  }

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this.listeners[type] || [];
    if (list.includes(fn)) list.splice(list.indexOf(fn), 1);
  }

  /**
   * Calls this element's listeners for an event, the way the browser would on its target.
   * @param {string} type - The event type.
   * @param {Object} [props] - The event's properties (key, code, button, ...).
   * @return {Object} The event, with what the listeners did to it.
   */
  fire(type, props = {}) {
    const event = fakeEvent(type, this, props);
    // The capture phase passes the document first: a listener there can stop the event
    // before it reaches this element.
    callListeners(this.ownerDocument.captureListeners[type], this.ownerDocument, event);
    if (!event.propagationStopped) callListeners(this.listeners[type], this, event);
    return event;
  }

  dispatchEvent(event) {
    for (const fn of (this.listeners[event.type] || []).slice()) fn.call(this, event);
    return true;
  }

  getBoundingClientRect() {
    const {left, top, width, height} = this.rect;
    return {left, top, width, height, right: left + width, bottom: top + height, x: left, y: top};
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
      this.fire('blur');
    }
  }

  click() {
    this.fire('click');
  }

  /**
   * @param {string} selector - A selector of the kinds listed at the top.
   * @return {boolean}
   */
  matches(selector) {
    return selector.split(',').some((part) => {
      const tokens = part.trim().match(/^[a-z0-9]+|\.[\w-]+|#[\w-]+|\[[\w-]+\]/gi) || [];
      if (tokens.join('') !== part.trim()) {
        throw new Error(`fakeDom: unsupported selector ${part}`);
      }
      return tokens.every((token) => {
        if (token[0] === '.') return this.classList.contains(token.slice(1));
        if (token[0] === '#') return this.id === token.slice(1);
        if (token[0] === '[') return this.hasAttribute(token.slice(1, -1));
        return this.tagName === token.toUpperCase();
      });
    });
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  /**
   * @param {string} selector
   * @return {?FakeElement} This element or the nearest one above it that matches.
   */
  closest(selector) {
    for (let node = this; node instanceof FakeElement; node = node.parentNode) {
      if (node.matches(selector)) return node;
    }
    return null;
  }

  get nextElementSibling() {
    const siblings = this.parentNode?.children || [];
    return siblings[siblings.indexOf(this) + 1] || null;
  }

  get previousElementSibling() {
    const siblings = this.parentNode?.children || [];
    return siblings[siblings.indexOf(this) - 1] || null;
  }
}

/** The document of a stand-in DOM. */
export class FakeDocument {
  /**
   * @param {string} html - The page's HTML.
   */
  constructor(html) {
    this.documentElement = new FakeElement(this, 'html');
    const stack = [this.documentElement];
    for (const match of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g)) {
      const [, closing, rawTag, rawAttrs] = match;
      const tag = rawTag.toLowerCase();
      if (closing) {
        const index = stack.map((el) => el.tagName).lastIndexOf(tag.toUpperCase());
        if (index > 0) stack.length = index;
        continue;
      }
      if (tag === 'html') {
        this.setAttributes(this.documentElement, rawAttrs);
        continue;
      }
      const el = new FakeElement(this, tag);
      this.setAttributes(el, rawAttrs);
      stack[stack.length - 1].appendChild(el);
      if (!VOID.has(tag) && !/\/\s*$/.test(rawAttrs)) stack.push(el);
    }
    this.body = this.documentElement.querySelector('body') || this.documentElement.appendChild(new FakeElement(this, 'body'));
    this.head = this.documentElement.querySelector('head');
    this.activeElement = this.body;
    this.listeners = {};
    // Listeners added for the capture phase: they hear the events of every element first.
    this.captureListeners = {};
    this.hidden = false;
    this.defaultView = new FakeWindow();
  }

  /**
   * @param {FakeElement} el
   * @param {string} raw - The text of a tag after its name.
   */
  setAttributes(el, raw) {
    for (const [, name, dq, sq, bare] of raw.matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      el.setAttribute(name, dq ?? sq ?? bare ?? '');
    }
  }

  getElementById(id) {
    return this.documentElement.querySelector('#' + id);
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }

  createElement(tag) {
    return new FakeElement(this, tag);
  }

  addEventListener(type, fn, options) {
    const store = isCapture(options) ? this.captureListeners : this.listeners;
    (store[type] ||= []).push(fn);
  }

  removeEventListener(type, fn, options) {
    const list = (isCapture(options) ? this.captureListeners : this.listeners)[type] || [];
    if (list.includes(fn)) list.splice(list.indexOf(fn), 1);
  }

  /**
   * Calls the document's own listeners for an event (one that reached the document): those
   * of the capture phase, then the others.
   * @param {string} type - The event type.
   * @param {Object} [props] - The event's properties.
   * @return {Object} The event.
   */
  fire(type, props = {}) {
    const event = fakeEvent(type, this, props);
    callListeners(this.captureListeners[type], this, event);
    if (!event.propagationStopped) callListeners(this.listeners[type], this, event);
    return event;
  }
}

/** The window of a stand-in document: its listeners, for the events a test fires at it. */
export class FakeWindow {
  constructor() {
    this.listeners = {};
  }

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this.listeners[type] || [];
    if (list.includes(fn)) list.splice(list.indexOf(fn), 1);
  }

  /**
   * Calls the window's listeners for an event at the window itself (its blur).
   * @param {string} type
   * @param {Object} [props]
   * @return {Object} The event.
   */
  fire(type, props = {}) {
    const event = fakeEvent(type, this, props);
    callListeners(this.listeners[type], this, event);
    return event;
  }
}

// The extension's pages as fixed files vitest includes: read at run time, their attribute names
// were "user-provided" to CodeQL.
const PAGES = import.meta.glob('../../../chrome/**/*.html', {query: '?raw', import: 'default', eager: true});

/**
 * A stand-in document for one of the extension's pages.
 * @param {string} path - The page, from the repository root.
 * @return {FakeDocument}
 */
export function loadPage(path) {
  const html = PAGES[`../../../${path}`];
  if (html === undefined) {
    throw new Error(`fakeDom: no page ${path} (only chrome/**/*.html)`);
  }
  return new FakeDocument(html);
}
