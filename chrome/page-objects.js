// @ts-check
// Reads the objects a page's own code keeps, for the content scripts after it. The page wrote them: nothing read
// here throws, runs a getter on the way, or goes on without end.
// eslint-disable-next-line no-unused-vars
const PageObjects = (() => {
  // A list longer than this is read to here, and an object with more names.
  const MAX_ITEMS = 100;
  const MAX_KEYS = 500;
  // The page's variables.
  const MAX_GLOBALS = 5000;
  // One look at a page, whose thread waits meanwhile: its state can hold far more.
  const LOOK_MS = 30;
  const LOOK_OBJECTS = 20000;
  const MAX_DEPTH = 12;
  // Components around a video, and hooks of one.
  const MAX_CHAIN = 300;
  // Back up or across a framework's tree, and to another video.
  const ELSEWHERE = /^(_owner|return|child|sibling|alternate|stateNode|deps|\$?parent|\$?root|appContext|__?(react|vue|vnode).*|.*(next|previous|related|recommend|similar|upcoming).*)$/i;

  /**
   * An object met on a walk, under `key` of `up`'s object; entry: that one is a list, or keeps it by a number or id.
   * @typedef {{object: *, key: string, up: ?Place, entry: boolean, depth: number}} Place
   * What one look at a page may still take, shared by its walks: each object is met once.
   * @typedef {{until: number, objects: number, seen: Set<*>}} Look
   */

  /**
   * @param {*} object
   * @param {string|number} key
   * @return {*} Undefined for a getter that throws or a dead object.
   */
  function field(object, key) {
    try {
      return object ? object[key] : undefined;
    } catch (e) {
      return undefined;
    }
  }

  /**
   * Calls a page object's method. Reflect.apply is this script's own: the page's Function.prototype.apply could not
   * read this script's argument list.
   * @param {*} object
   * @param {string} name
   * @param {Array<*>} [values] - The page's own, or plain ones.
   * @return {*} Undefined when it throws or is no function.
   */
  function call(object, name, values = []) {
    try {
      const method = field(object, name);
      return typeof method === 'function' ? Reflect.apply(method, object, values) : undefined;
    } catch (e) {
      return undefined;
    }
  }

  /**
   * @param {*} object
   * @param {string|symbol} key
   * @return {*} Undefined for a getter: none of the page's runs.
   */
  function data(object, key) {
    try {
      return Object.getOwnPropertyDescriptor(object, key)?.value;
    } catch (e) {
      return undefined;
    }
  }

  /**
   * @param {*} value
   * @return {number} 0 for what is none: Number() would run a page object's valueOf.
   */
  function number(value) {
    return typeof value === 'number' && !Number.isNaN(value) ? value : 0;
  }

  /**
   * @param {*} value - An array, or what is read like one.
   * @param {number} [max]
   * @return {Array<*>}
   */
  function items(value, max = MAX_ITEMS) {
    const out = [];
    const length = Math.min(number(field(value, 'length')), max);
    for (let i = 0; i < length; i++) out.push(field(value, i));
    return out;
  }

  /**
   * @param {*} object
   * @param {number} [max]
   * @return {Array<string|symbol>} The names of what it holds itself; a list's places.
   */
  function keysOf(object, max = MAX_KEYS) {
    try {
      return Array.isArray(object) ? Array.from({length: Math.min(number(data(object, 'length')), MAX_ITEMS)}, (_, i) => String(i)) :
        Reflect.ownKeys(object).slice(0, max);
    } catch (e) {
      return [];
    }
  }

  /**
   * The page's own variables, by name. A const or a module's variable is not on the window.
   * @param {*} page
   * @return {Object<string, *>}
   */
  function globals(page) {
    /** @type {Object<string, *>} */
    const out = {};
    for (const name of keysOf(page, MAX_GLOBALS)) {
      const value = data(page, name);
      if (typeof name === 'string' && value && value !== page && typeof value === 'object') out[name] = value;
    }
    return out;
  }

  /** @return {Look} */
  function look() {
    return {until: performance.now() + LOOK_MS, objects: LOOK_OBJECTS, seen: new Set()};
  }

  /**
   * Meets what the roots hold, the nearest first: data properties only, no function, no way back up a framework's
   * tree and none to another video (ELSEWHERE).
   * @param {Array<*>} roots
   * @param {(place: Place, own: Map<string, *>) => void} meet - own: what the object holds, by name.
   * @param {Look} left
   */
  function walk(roots, meet, left) {
    /** @type {Array<Place>} */
    const queue = [];
    const add = (/** @type {*} */ object, key = '', /** @type {?Place} */ up = null) => {
      if (!object || typeof object !== 'object' || left.seen.has(object) || ArrayBuffer.isView(object)) return;
      left.seen.add(object);
      queue.push({object, key, up, entry: !!up && (Array.isArray(up.object) || /\d/.test(key)), depth: up ? up.depth + 1 : 0});
    };
    roots.forEach((root) => add(root));
    for (let i = 0; i < queue.length && left.objects > 0 && performance.now() < left.until; i++) {
      left.objects--;
      const place = queue[i];
      const own = new Map();
      for (const key of keysOf(place.object)) {
        const value = data(place.object, key);
        if (value === undefined || value === null || typeof value === 'function') continue;
        const name = typeof key === 'symbol' ? key.description || '' : key;
        own.set(name, value);
        if (place.depth < MAX_DEPTH && !ELSEWHERE.test(name)) add(value, name, place);
      }
      meet(place, own);
    }
  }

  /**
   * React's components around an element, the nearest first: each one's properties, and its hooks' or its own state.
   * @param {*} element - Page-side.
   * @param {Look} left
   * @return {Generator<Array<*>>}
   */
  function* reactAround(element, left) {
    const key = keysOf(element).find((name) => typeof name === 'string' && name.startsWith('__reactFiber$'));
    const inTime = (/** @type {Array<*>} */ {length}) => length < MAX_CHAIN && performance.now() < left.until;
    const chain = [];
    for (let fiber = key && data(element, key); fiber && inTime(chain); fiber = data(fiber, 'return')) chain.push(fiber);
    // Each has a twin of the render before, with the video before's state: only the root knows which tree counts.
    let current = data(data(chain.pop(), 'stateNode'), 'current');
    const components = [];
    for (const fiber of chain.reverse()) {
      const twin = data(fiber, 'alternate');
      const before = [];
      let child = data(current, 'child');
      for (; child && child !== fiber && child !== twin && inTime(before); child = data(child, 'sibling')) before.push(child);
      components.push(current = child || fiber);
    }
    for (const component of components.reverse()) {
      const held = [data(component, 'memoizedProps')];
      let state = data(component, 'memoizedState');
      while (state && inTime(held)) {
        // A hook, or a class's state.
        const hook = data(state, 'baseQueue') !== undefined;
        const value = hook ? data(state, 'memoizedState') : state;
        // useMemo, which has no queue of updates, keeps [value, what it came from]: no list.
        const [first, from, ...more] = Array.isArray(value) && !data(state, 'queue') ? items(value) : [];
        held.push(!more.length && (from === null || Array.isArray(from)) ? first : value);
        state = hook ? data(state, 'next') : null;
      }
      yield held;
    }
  }

  /**
   * What the page's code keeps around an element, the nearest first: what hangs on the elements themselves (a player
   * library's player), then the components around it.
   * @param {*} element
   * @param {Look} left
   * @param {*} [standIn] - What took its place in the page, if it is out of it.
   * @return {Generator<Array<*>>} Roots, for a walk each.
   */
  function* around(element, left, standIn = null) {
    const pageSide = (/** @type {*} */ of) => field(of, 'wrappedJSObject') || of;
    const start = pageSide(element);
    let node = start;
    for (let i = 0; node && i < MAX_CHAIN; i++) {
      yield [node];
      node = field(node, 'parentNode') || field(node, 'host');
      if (!node && standIn) {
        node = field(pageSide(standIn), 'parentNode');
        standIn = null;
      }
    }
    yield* reactAround(start, left);
  }

  /**
   * @param {*} value - A label the page may have given as HTML.
   * @param {number} max
   * @return {string} Its text. Tags go in a loop: one pass left "<scr<b>ipt>" a tag.
   */
  function plainText(value, max) {
    let text = typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, max * 10) : '';
    let previous;
    do {
      previous = text;
      text = text.replace(/<[^<>]*>/g, '');
    } while (text !== previous);
    return text.replace(/\s+/g, ' ').replace(/[<>\p{Cc}\p{Cf}]/gu, '').trim().slice(0, max);
  }

  return {field, call, data, number, items, globals, plainText, look, walk, around};
})();
