// @ts-check
// The quality lists a page wrote out itself, in its inline scripts and its elements' attributes, found by the file it
// plays: a player no page variable holds, a menu of the page's own. For page-qualities.js.
// docs/notes/player.md, "Lists the page wrote out itself".
/* global PageObjects, PageQualityControl */
// eslint-disable-next-line no-unused-vars
const PageWrittenQualities = (() => {
  /** @typedef {{url: *, label: *}} Entry */
  /** @typedef {(url: *) => ?string} Resolve - An absolute http(s) address, or null. */
  /** @typedef {{text: string, quoted: boolean}} Value */
  /** @typedef {Map<string, Value>} Fields */

  // A page's own scripts are smaller; a page's whole saved state may not be.
  const MAX_TEXT = 4 * 1024 * 1024;
  const MAX_ATTRIBUTES = 50;
  const MAX_PEERS = 200;
  // A list longer than a quality menu is given up at the next entry.
  const MAX_LIST = 13;
  // Between two objects of an array.
  const MAX_GAP = 200;

  // Fields a quality is named in, the likeliest first.
  const LABEL_KEYS = ['label', 'quality', 'name', 'resolution', 'res', 'height', 'size', 'definition', 'html', 'text', 'title', 'desc', 'type'];
  // The ones a number alone ("720") names a height in.
  const NUMBER_KEYS = new Set(['label', 'quality', 'resolution', 'res', 'height', 'size', 'definition']);
  // What may differ between the files of one video. Anything else that does (a title, a poster, a length) says that
  // they are different videos.
  const TECHNICAL_KEY = /^(?:type|mime_?type|content_?type|format|ext|default|is_?default|selected|active|current|checked|width|height|w|h|fps|bit_?rate|bandwidth|codecs?|size|file_?size|index|idx|order|id|key|value|profile|cdn|origin)$/i;
  const LABEL_ATTRIBUTES = ['data-quality', 'data-res', 'data-resolution', 'data-label', 'data-height', 'data-size', 'label', 'title', 'value', 'aria-label'];
  const MEDIA_FILE = /\.(?:mp4|m4v|webm|mkv|mov|m3u8|mpd)(?:[?#]|$)/i;

  // An object with no other inside.
  const OBJECT = /\{([^{}]{8,4096})\}/g;
  // One of its fields: a key, then a string or a bare value (720, true, !0).
  const FIELD = /\s*(?:"([^"\\]{1,40})"|'([^'\\]{1,40})'|([\w$-]{1,40}))\s*:\s*(?:(?:"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'|`([^`\\$]*)`)\s*|([^\s"'`,][^"'`,]*))(?:,|$)/y;
  // Playerjs's string of files, "[360p]https://...,[720p]https://...", wherever it is written: also in JSON that is a
  // string itself, between \" and \".
  const FILE_STRING = /(?<!\\)(\\?)(["'`])(\[[^\]"'`]{1,40}\](?:(?!\1\2)(?:\\[\s\S]|[^\\])){8,65536})\1\2/g;

  /**
   * The quality a text names when it names nothing else; null for "Episode 720".
   * @param {*} text
   * @param {boolean} [number] - Whether a number alone counts.
   * @return {?string}
   */
  function qualityText(text, number = true) {
    const plain = PageObjects.plainText(text, 80);
    const label = PageQualityControl.qualityLabel(plain);
    return label && (number || !label.bare) ? plain : null;
  }

  /**
   * A string as its script means it ("https:\/\/", "\u0026").
   * @param {string} text
   * @return {string}
   */
  function unescaped(text) {
    return text.replace(/\\(?:u([\da-f]{4})|x([\da-f]{2})|([\s\S]))/gi, (_, unicode, hex, char) =>
      char ?? String.fromCharCode(parseInt(unicode || hex, 16)));
  }

  /**
   * @param {string} text - What is between an object's braces.
   * @return {?Fields} Null for anything but plain keys and values.
   */
  function fieldsOf(text) {
    /** @type {Fields} */
    const fields = new Map();
    const inner = text.trimEnd();
    FIELD.lastIndex = 0;
    while (FIELD.lastIndex < inner.length) {
      const match = FIELD.exec(inner);
      if (!match) return null;
      const bare = match[7];
      fields.set(match[1] ?? match[2] ?? match[3], bare === undefined ?
        {text: unescaped(match[4] ?? match[5] ?? match[6]), quoted: true} : {text: bare.trim(), quoted: false});
    }
    return fields.size ? fields : null;
  }

  /**
   * @param {Value|undefined} value
   * @param {Resolve} resolve
   * @return {?string} The address it is; null for a bare value.
   */
  function fileOf(value, resolve) {
    return value?.quoted ? resolve(value.text) : null;
  }

  /**
   * @param {Value|undefined} value
   * @return {boolean} A file the text does not say (a variable's name). Null and the like: the page has none.
   */
  function isUnsaid(value) {
    return !!value && !value.quoted && !/^(?:null|undefined|false|0)$/.test(value.text);
  }

  /**
   * The entries of one list of objects, told by the field that holds a file played.
   * @param {Array<?Fields>} list
   * @param {string[]} played
   * @param {Resolve} resolve
   * @return {?Entry[]} Null when they are no files of one video, one for each quality, or not all could be read.
   */
  function entriesOf(list, played, resolve) {
    const objects = /** @type {Fields[]} */ (list.filter(Boolean));
    if (objects.length < list.length) return null;
    let fileKey = '';
    const holder = objects.find((fields) => {
      for (const [key, value] of fields) {
        if (played.includes(fileOf(value, resolve) || '')) {
          fileKey = key;
          return true;
        }
      }
      return false;
    });
    if (!holder || objects.some((fields) => isUnsaid(fields.get(fileKey)))) return null;
    const files = objects.filter((fields) => fileOf(fields.get(fileKey), resolve));
    const labelKey = LABEL_KEYS.find((name) => {
      const labels = files.map((fields) => qualityText(fields.get(name)?.text, NUMBER_KEYS.has(name)));
      return labels.every(Boolean) && new Set(labels).size === labels.length;
    });
    if (files.length < 2 || !labelKey) return null;
    for (const key of new Set(files.flatMap((fields) => [...fields.keys()]))) {
      if (key === fileKey || key === labelKey || TECHNICAL_KEY.test(key)) continue;
      const values = files.map((fields) => fields.get(key)?.text);
      if (values.every((value) => value === values[0]) || values.every((value) => qualityText(value)) ||
          values.every((value) => MEDIA_FILE.test(value || ''))) {
        continue;
      }
      return null;
    }
    return files.map((fields) => ({url: fields.get(fileKey)?.text, label: qualityText(fields.get(labelKey)?.text)}));
  }

  /**
   * One object that maps qualities to files ({"1080p": "...", "720p": "..."}).
   * @param {Fields} fields
   * @param {string[]} played
   * @param {Resolve} resolve
   * @return {?Entry[]}
   */
  function mapOf(fields, played, resolve) {
    const qualities = [...fields].filter(([key]) => qualityText(key));
    if (qualities.some(([, value]) => isUnsaid(value))) return null;
    const entries = qualities.filter(([, value]) => fileOf(value, resolve))
        .map(([key, value]) => ({url: value.text, label: qualityText(key)}));
    return entries.length >= 2 && entries.some((entry) => played.includes(resolve(entry.url) || '')) ? entries : null;
  }

  /**
   * The lists in a script or in an attribute that holds a player's settings.
   * @param {string} text
   * @param {string[]} played
   * @param {Resolve} resolve
   * @param {(file: string) => ?Entry[]} parseFileString - Playerjs's.
   * @return {Entry[][]}
   */
  function inText(text, played, resolve, parseFileString) {
    /** @type {Entry[][]} */
    const lists = [];
    /** @type {Array<?Fields>} */
    let objects = [];
    // Of an array from its first entry on: one that cannot be read may be the best quality.
    let whole = false;
    let end = 0;
    const close = () => {
      const entries = whole && objects.length > 1 && /^[\s,]*\]/.test(text.slice(end, end + MAX_GAP)) ?
        entriesOf(objects, played, resolve) : null;
      if (entries) lists.push(entries);
      objects = [];
    };
    for (const match of text.matchAll(OBJECT)) {
      const fields = fieldsOf(match[1]);
      const start = match.index ?? 0;
      if (!objects.length || start - end > MAX_GAP || !/^[\s,]*$/.test(text.slice(end, start))) {
        close();
        whole = /\[\s*$/.test(text.slice(Math.max(0, start - MAX_GAP), start));
      }
      end = start + match[0].length;
      if (objects.length < MAX_LIST) objects.push(fields);
      const map = fields && mapOf(fields, played, resolve);
      if (map) lists.push(map);
    }
    close();
    for (const match of text.matchAll(FILE_STRING)) {
      const written = unescaped(match[3]);
      const entries = parseFileString(match[1] ? unescaped(written) : written);
      if (entries?.some((entry) => played.includes(entry.url))) lists.push(entries);
    }
    return lists;
  }

  /**
   * What an entry of the page's own menu is called: its text, else, without any, its attributes.
   * @param {Element} el
   * @return {?string}
   */
  function labelOf(el) {
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text) return text.length <= 40 ? qualityText(text) : null;
    for (const name of LABEL_ATTRIBUTES) {
      const label = qualityText(el.getAttribute(name));
      if (label) return label;
    }
    return null;
  }

  /**
   * The page's own menu, from the entry that names a file played in an attribute: the entries beside it name theirs
   * in the same one.
   * @param {Element} entry
   * @param {string} attribute
   * @return {?Entry[]}
   */
  function menuOf(entry, attribute) {
    if (/^(?:video|audio|source|iframe|embed|link|meta|script)$/i.test(entry.tagName)) return null;
    let list = entry.parentElement;
    for (let depth = 0; list && depth < 3; depth++, list = list.parentElement) {
      const peers = Array.from(list.getElementsByTagName(entry.tagName)).slice(0, MAX_PEERS)
          .filter((peer) => peer.hasAttribute(attribute));
      if (peers.length < 2) continue;
      if (peers.length >= MAX_LIST) return null;
      const labels = peers.map(labelOf);
      if (!labels.every(Boolean) || new Set(labels).size !== labels.length) return null;
      return peers.map((peer, i) => ({url: peer.getAttribute(attribute), label: labels[i]}));
    }
    return null;
  }

  /**
   * The last part of a file's address, as a page writes it whatever comes before: also with its spaces and letters
   * unescaped, which the browser asks for escaped. One too short to look for ("/v/1") goes with its path.
   * @param {string} url
   * @return {string[]}
   */
  function fileNames(url) {
    const names = [];
    try {
      const {pathname} = new URL(url);
      const last = pathname.split('/').filter(Boolean).pop() || '';
      names.push(last.length > 2 ? last : pathname);
      names.push(decodeURIComponent(names[0]));
    } catch (e) {
      // No address, or a "%" of the name's own.
    }
    return names;
  }

  /**
   * @param {Document} doc
   * @param {string} name - A file's.
   * @return {Attr[]} The attributes that hold it.
   */
  function attributesWith(doc, name) {
    /** @type {Attr[]} */
    const out = [];
    if (name.includes('"')) return out;
    // 7: an ordered snapshot.
    const found = doc.evaluate(`//@*[contains(., "${name}")]`, doc, null, 7, null);
    for (let i = 0; i < Math.min(found.snapshotLength, MAX_ATTRIBUTES); i++) out.push(/** @type {Attr} */ (found.snapshotItem(i)));
    return out;
  }

  /**
   * The lists the page wrote out that hold a file it plays.
   * @param {Document} doc
   * @param {string[]} played - The files' addresses.
   * @param {Resolve} resolve
   * @param {(file: string) => ?Entry[]} parseFileString
   * @return {Entry[][]}
   */
  function find(doc, played, resolve, parseFileString) {
    const names = [...new Set(played.flatMap(fileNames))].filter((name) => name.length > 2);
    /** @type {Entry[][]} */
    const lists = [];
    const texts = [];
    for (const name of names) {
      for (const attribute of attributesWith(doc, name)) {
        const value = attribute.value.trim();
        if (/^[[{]/.test(value)) {
          texts.push(value);
        } else if (attribute.ownerElement && played.includes(resolve(value) || '')) {
          const menu = menuOf(attribute.ownerElement, attribute.name);
          if (menu) lists.push(menu);
        }
      }
    }
    // A script may write a slash or a letter of these escaped.
    const odd = names.some((name) => /[^\w.~%-]/.test(name));
    for (const script of doc.querySelectorAll('script:not([src])')) {
      const text = script.textContent || '';
      if (text.length > MAX_TEXT) continue;
      const plain = odd && text.includes('\\') ? unescaped(text) : text;
      if (names.some((name) => plain.includes(name))) texts.push(text);
    }
    for (const text of texts) {
      if (text.length <= MAX_TEXT) lists.push(...inText(text, played, resolve, parseFileString));
    }
    return lists;
  }

  return {find};
})();
