// @ts-check
// Reads the objects a page's own player keeps, for the content scripts after it. The page wrote them: nothing read
// here throws, runs a getter of the window, or goes on without end.
// eslint-disable-next-line no-unused-vars
const PageObjects = (() => {
  // A list longer than this is read to here.
  const MAX_ITEMS = 100;
  // The page's globals read when looking for a player its variable holds.
  const MAX_GLOBALS = 5000;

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
   * Calls a page object's method without arguments. Reflect.apply is this script's own: the page's
   * Function.prototype.apply could not read this script's argument list.
   * @param {*} object
   * @param {string} name
   * @return {*} Undefined when it throws or is no function.
   */
  function call(object, name) {
    try {
      const method = field(object, name);
      return typeof method === 'function' ? Reflect.apply(method, object, []) : undefined;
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
   * @param {*} value - A registry keyed by id.
   * @return {Array<*>}
   */
  function values(value) {
    try {
      return value && typeof value === 'object' ? Object.keys(value).slice(0, MAX_ITEMS).map((key) => field(value, key)) : [];
    } catch (e) {
      return [];
    }
  }

  /**
   * @param {*} element
   * @return {*} Its page-side object, where a custom element keeps its properties.
   */
  function pageSide(element) {
    return field(element, 'wrappedJSObject') || element;
  }

  /**
   * The page's own variables that hold objects: data properties only, so no getter of the window runs. A const or a
   * module's variable is not on the window.
   * @param {*} page
   * @return {Array<*>}
   */
  function globals(page) {
    const out = [];
    try {
      for (const name of Object.getOwnPropertyNames(page).slice(0, MAX_GLOBALS)) {
        const descriptor = Object.getOwnPropertyDescriptor(page, name);
        if (descriptor && 'value' in descriptor && descriptor.value && typeof descriptor.value === 'object') out.push(descriptor.value);
      }
    } catch (e) {
      // A window that refuses to be listed.
    }
    return out;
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
    return text.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
  }

  return {field, call, number, items, values, pageSide, globals, plainText};
})();
