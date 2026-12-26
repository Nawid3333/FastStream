// @ts-check
// The subtitles a page's own player offers, for content.js: the files it lists, and cues it has already read.
// eslint-disable-next-line no-unused-vars
const PageSubtitles = (() => {
  /**
   * chosen: the one the page's player shows.
   * @typedef {{url: string, label: string, language: string, chosen: boolean}} SubtitleFile
   * @typedef {{id: string, text: string, label: string, language: string, chosen: boolean}} SubtitleText
   */
  const {field, call, data, number, items, globals, plainText, look, walk, around} = PageObjects;
  /** @typedef {ReturnType<typeof look>} Look */
  /** @typedef {{object: *, key: string, up: ?Place, entry: boolean, depth: number}} Place */

  const MAX_FILES = 64;
  // Met before those of other videos go (settle): a season's.
  const MAX_MET = 2048;
  const MAX_TEXTS = 16;
  const MAX_CUES = 20000;
  // Characters of one track's text.
  const MAX_TEXT = 2 * 1024 * 1024;
  // Characters of a script (longer: a bundle written into the page, no setup), and of a setup string in one.
  const MAX_SCRIPT = 512 * 1024;
  const MAX_SETUP = 64 * 1024;
  const KINDS = ['subtitles', 'captions'];
  // What FastStream reads; no .ass.
  const FILE_NAME = /\.(vtt|srt|ttml|dfxp)$/i;
  const VIDEO_NAME = /\.(m3u8|mpd|mp4|m4v|webm|mkv|mov)$/i;
  // An address may name no type, or a script's; any other is another file.
  const OTHER_NAME = /\.(?!php|aspx?|jsp|cgi)[a-z][a-z0-9]{1,4}$/i;
  const FILE_KEYS = /(file|src|url|uri|source|link)$/i;
  // Not "sub": films are "eng sub", channels have "subs".
  const SUBTITLE_WORD = /subtitle|caption|subenc|text_?track/i;
  // Cue files that are none: a seek bar's pictures, a chapter list.
  const OTHER_CUES = /thumb|sprite|storyboard|preview|chapter|trickplay/i;
  // What a menu shows, before what may be an id.
  const LABELS = ['label', 'html', 'display', 'displayName', 'title', 'text', 'languageName', 'LanguageName', 'name', 'language', 'lang'];
  const LANGUAGES = ['srclang', 'language', 'lang', 'languageCode', 'code', 'locale'];
  const CHOSEN = ['default', 'isDefault', 'selected', 'active'];
  // How much of the video cues must span when they may have come with a stream's pieces: those are only as far as
  // the page has loaded.
  const WHOLE_SPAN = 0.75;

  /**
   * @param {*} value
   * @return {string} A language tag, or ''.
   */
  function languageOf(value) {
    return typeof value === 'string' && /^[a-z]{2,3}([-_][a-z0-9]{1,8}){0,3}$/i.test(value) ? value : '';
  }

  /**
   * @param {*} url
   * @param {string} base
   * @return {?URL} An http(s) address, or null.
   */
  function addressOf(url, base) {
    // Any value of the page's comes here: only what can be one is parsed.
    if (typeof url !== 'string' || url.length > 4096 || !/^\s*[^\s<>{}]*[/.][^\s<>{}]*\s*$/.test(url)) return null;
    try {
      const parsed = new URL(url.trim(), base);
      return /^https?:$/.test(parsed.protocol) ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  /** @param {string} url @return {string} Without what a session adds to it. */
  const fileOf = (url) => url.split(/[?#]/)[0];
  /** @param {string} url @return {string} As it is asked for. */
  const bare = (url) => url.split('#')[0];

  /** The files found, each address once. */
  class Files {
    /**
     * @param {string} base - The page's address, for relative ones.
     * @param {Array<string>} playing - What the video plays, as far as known.
     */
    constructor(base, playing) {
      this.base = base;
      this.playing = new Set(playing.map(fileOf));
      // As asked for: a site can have one file name for all its videos.
      this.requested = new Set(playing.map(bare));
      /** @type {Map<string, SubtitleFile & {place: ?Place}>} */
      this.byUrl = new Map();
      /** @type {Map<Place, Array<string>>} The videos named in an entry of a list. */
      this.videos = new Map();
      /** @type {Array<Place>} Tracks that hold cues and name no file. */
      this.tracks = [];
      // Whether a list was found: a file on its own may be the one shown, of a list further out.
      this.listed = false;
    }

    /**
     * @param {{url: *, label?: *, language?: *, chosen?: *}} file - Known to be a subtitle file.
     * @param {?Place} [place]
     */
    add({url, label, language, chosen}, place = null) {
      const address = addressOf(url, this.base);
      if (!address) return;
      const known = this.byUrl.get(address.href);
      if (known) {
        known.chosen ||= !!chosen;
      } else if (this.byUrl.size < MAX_MET) {
        this.byUrl.set(address.href, {url: address.href, label: plainText(label, 80), language: languageOf(language), chosen: !!chosen, place});
      }
    }

    /**
     * @param {URL} address
     * @return {boolean} Whether it speaks of subtitles by itself: not by the page's own name, nor as a link to a page
     *   about them, which has no number.
     */
    saysSubtitles({origin, pathname, search}) {
      const file = pathname + search;
      return /\d/.test(file) && SUBTITLE_WORD.test(origin === new URL(this.base).origin ? file : origin + file);
    }

    /**
     * Takes an object that looks like a subtitle file, whatever the player: an address that names one, or that is
     * spoken of as one, and beside it a name or a language.
     * @param {Place} place
     * @param {Map<string, *>} own
     */
    meet(place, own) {
      const addresses = Array.from(own, ([key, value]) => ({key, address: addressOf(value, this.base)}))
          .flatMap(({key, address}) => address ? [{key, address}] : []);
      const videos = addresses.filter(({address}) => VIDEO_NAME.test(address.pathname)).map(({address}) => bare(address.href));
      if (videos.length) {
        for (let at = /** @type {?Place} */ (place); at; at = at.up) if (at.entry) this.videos.set(at, [...this.videos.get(at) || [], ...videos]);
        return;
      }
      if (own.has('cues_') || own.has('cues')) this.tracks.push(place);

      const under = [place.key, place.up?.key, place.up?.up?.key].join(' ');
      const spoken = SUBTITLE_WORD.test(under) || KINDS.includes(own.get('kind'));
      const file = addresses.find(({address}) => FILE_NAME.test(address.pathname)) || addresses.find(({key, address}) =>
        FILE_KEYS.test(key) && !OTHER_NAME.test(address.pathname) &&
          (spoken || SUBTITLE_WORD.test(key) || this.saysSubtitles(address)));
      if (!file) return;
      // A getter too, now that it is one: Video.js's tracks have their names by it.
      const read = (/** @type {string} */ name) => own.get(name) ?? field(place.object, name);
      const kind = read('kind');
      const label = LABELS.map(read).find((value) => typeof value === 'string' && value) || '';
      const language = LANGUAGES.map(read).find(languageOf);
      if ((kind && !KINDS.includes(kind)) || !(label || language) ||
          OTHER_CUES.test(`${under} ${label} ${file.address.pathname.split('/').pop()}`)) return;
      const chosen = CHOSEN.some((name) => own.get(name) === true) || read('mode') === 'showing' || SUBTITLE_WORD.test(place.key);
      this.add({url: file.address.href, label, language, chosen}, place);
      this.listed ||= place.entry;
    }

    /**
     * @param {string} text - Of an object in a script.
     * @return {number} 2: it names a file that plays, 1: one but for what follows its name, 0: none.
     */
    namesPlaying(text) {
      let named = 0;
      for (const [, double, single] of text.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)) {
        const value = (double ?? single).replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/\\\//g, '/');
        // Playerjs's "[720p]url,[480p]url or url" too.
        for (const part of value.split(/\[[^\]]{0,80}\]|,(?=\s*\[)|\s+or\s+/)) {
          const address = addressOf(part.trim().replaceAll(' ', '%20'), this.base);
          if (address && this.requested.has(bare(address.href))) return 2;
          if (address && this.playing.has(fileOf(address.href))) named = 1;
        }
      }
      return named;
    }

    /**
     * Drops what belongs to another video, the next episodes or the other films of a page: an entry of a list that
     * names a video that does not play, or one of several with subtitles of their own.
     */
    settle() {
      /** @param {?Place} place @return {Array<Place>} The entries it is in; a React child without a key is none. */
      const within = (place) => {
        const out = [];
        for (let at = place?.up; at; at = at.up) if (at.entry && !(data(at.object, '$$typeof') && !data(at.object, 'key'))) out.push(at);
        return out;
      };
      /** @type {Map<*, Set<Place>>} The entries with subtitles, by their list. */
      const having = new Map();
      for (const {place} of this.byUrl.values()) {
        for (const at of within(place)) having.set(at.up?.object, (having.get(at.up?.object) || new Set()).add(at));
      }
      // The lists that name what plays to the letter: there an entry with the same file but another query is another video.
      const exact = new Set();
      for (const [at, videos] of this.videos) if (videos.some((video) => this.requested.has(video))) exact.add(at.up?.object);
      const ofAnother = (/** @type {?Place} */ place) => within(place).some((at) => {
        const videos = this.videos.get(at) || [];
        const plays = videos.some((video) => exact.has(at.up?.object) ? this.requested.has(video) : this.playing.has(fileOf(video)));
        return !plays && (videos.length > 0 || Number(having.get(at.up?.object)?.size) > 1);
      });
      for (const [url, {place}] of this.byUrl) if (ofAnother(place)) this.byUrl.delete(url);
      this.tracks = this.tracks.filter((place) => !ofAnother(place));
      this.listed &&= this.byUrl.size > 0;
    }
  }

  /**
   * Playerjs's subtitle string: "[English]url,[German]url", or one address. An entry may carry backups ("url or url").
   * @param {string} text
   * @return {Array<{url: string, label: string}>}
   */
  function parsePlayerjsSubtitle(text) {
    if (!text.startsWith('[')) return FILE_NAME.test(fileOf(text)) ? [{url: text, label: ''}] : [];
    const entries = [];
    let tried = 0;
    for (const [, label, urls] of text.slice(0, MAX_SETUP).matchAll(/\[([^\]]{0,80})\]\s*([^,\s[][^,]*)/g)) {
      if (++tried > 2 * MAX_FILES) break;
      const url = urls.split(/\s+or\s+/)[0].trim();
      // A bracket in other words is no list.
      if (/^(https?:)?\//.test(url) || FILE_NAME.test(fileOf(url))) entries.push({url, label});
      if (entries.length >= MAX_FILES) break;
    }
    return entries;
  }

  /**
   * @param {string} text - A script's.
   * @param {number} at - Where one of an object's fields begins.
   * @param {number} length - The field's.
   * @return {string} The object's text around it, up to the next brace each way.
   */
  function objectAround(text, at, length) {
    const before = text.slice(Math.max(0, at - MAX_SETUP), at);
    const after = text.slice(at + length, at + length + MAX_SETUP);
    const end = after.search(/[{}]/);
    return `${before.slice(Math.max(before.lastIndexOf('{'), before.lastIndexOf('}')) + 1)} ${end === -1 ? after : after.slice(0, end)}`;
  }

  /**
   * Playerjs: its setup string, in a script; it is a string to its player too.
   * @param {Document} doc
   * @param {Files} files
   * @param {Look} left
   */
  function fromScripts(doc, files, left) {
    /** @type {Array<{entries: ReturnType<typeof parsePlayerjsSubtitle>, plays: number}>} */
    const setups = [];
    // subtitle:"..." in a script, "subtitle":"..." in JSON.
    const pattern = /\bsubtitle["']?\s{0,20}:\s{0,20}(?:"([^"\n]+)"|'([^'\n]+)')/g;
    for (const script of doc.querySelectorAll('script:not([src])')) {
      const text = script.textContent || '';
      if (performance.now() > left.until) break;
      if (text.length > MAX_SCRIPT || !text.includes('subtitle')) continue;
      for (const match of text.matchAll(pattern)) {
        if (performance.now() > left.until) break;
        const entries = parsePlayerjsSubtitle((match[1] || match[2]).slice(0, MAX_SETUP).replace(/\\\//g, '/'));
        if (entries.length) setups.push({entries, plays: files.namesPlaying(objectAround(text, match.index, match[0].length))});
      }
    }
    // Of a playlist's, one for each episode, only that of the one that plays.
    const most = Math.max(...setups.map(({plays}) => plays));
    for (const {entries, plays} of setups) if (plays === most) entries.forEach((entry) => files.add(entry));
  }

  /**
   * DPlayer, held by no element: its menu's items, then the one it plays, in a <track> of kind "metadata".
   * @param {Element} player
   * @param {Files} files
   */
  function fromMenu(player, files) {
    const playing = field(player.querySelector('track.dplayer-subtrack'), 'src');
    for (const item of Array.from(player.querySelectorAll('.dplayer-subtitles-item[data-subtitle]')).slice(0, MAX_FILES)) {
      const url = item.getAttribute('data-subtitle');
      files.add({url, label: item.textContent, chosen: !!url && addressOf(url, files.base)?.href === playing});
    }
    files.add({url: playing, chosen: true});
  }

  /**
   * @param {*} container - A player's element, in the page.
   * @param {Array<?Element|undefined>} elements - The video, and what took its place.
   * @return {boolean} Whether the player may be the video's: it holds one of them, or no other video, or does not tell.
   */
  function holds(container, elements) {
    return !container || !elements.some(Boolean) || !call(container, 'querySelector', ['video']) ||
      elements.some((element) => !!element && call(container, 'contains', [field(element, 'wrappedJSObject') || element]));
  }

  /**
   * @param {Object<string, *>} variables - The page's.
   * @param {Array<?Element|undefined>} elements - holds's.
   * @return {Object<string, *>} Those that are no player of another video (Artplayer, DPlayer, xgplayer, Video.js).
   */
  function ofVideo(variables, elements) {
    return Object.fromEntries(Object.entries(variables).filter(([, value]) =>
      [data(data(value, 'template'), '$container'), ...['container', 'root', 'el_'].map((key) => data(value, key))]
          .every((container) => holds(container, elements))));
  }

  /**
   * @param {*} page
   * @param {Array<?Element|undefined>} elements - holds's.
   * @return {Array<*>} What plays in the players that keep it in a closure, by the player's own call: not in another
   *   video's.
   */
  function opened(page, elements) {
    const jw = call(page, 'jwplayer');
    return [
      ...(holds(call(jw, 'getContainer'), elements) ? [call(jw, 'getPlaylistItem')] : []),
      ...items(field(field(page, 'Artplayer'), 'instances'))
          .filter((art) => holds(field(field(art, 'template'), '$container'), elements))
          .map((art) => field(art, 'option')),
      ...items(call(field(page, 'OvenPlayer'), 'getPlayerList'))
          .filter((player) => holds(call(player, 'getContainerElement'), elements))
          .map((player) => items(call(player, 'getPlaylist'))[number(call(player, 'getCurrentPlaylist'))]),
    ];
  }

  /**
   * @param {number} seconds
   * @return {string} As WebVTT writes it.
   */
  function vttTime(seconds) {
    const ms = Math.round(seconds * 1000);
    const part = (/** @type {number} */ value, /** @type {number} */ digits) => String(value).padStart(digits, '0');
    return `${part(Math.floor(ms / 3600000), 2)}:${part(Math.floor(ms / 60000) % 60, 2)}:${part(Math.floor(ms / 1000) % 60, 2)}.${part(ms % 1000, 3)}`;
  }

  /**
   * A track's cues as a WebVTT file.
   * @param {*} track - A TextTrack, or a player's own object like one.
   * @param {?number} videoLength - For cues that may be a part only: the video's seconds, NaN for unknown.
   * @return {?string} Null for none, or a part.
   */
  function textOf(track, videoLength = null) {
    const lines = ['WEBVTT', ''];
    let length = 0;
    let first = Infinity;
    let last = 0;
    for (const cue of items(field(track, 'cues'), MAX_CUES)) {
      const start = field(cue, 'startTime');
      const end = field(cue, 'endTime');
      const text = field(cue, 'text');
      if (typeof text !== 'string' || typeof start !== 'number' || typeof end !== 'number' ||
          !(start >= 0) || !(end > start) || end === Infinity) continue;
      // An empty line ends a cue, an arrow makes a line its time.
      const body = text.replace(/\r\n?/g, '\n').replace(/\n\s*\n/g, '\n').replaceAll('-->', '--&gt;').trim();
      if (!body) continue;
      length += body.length;
      if (length > MAX_TEXT) return null;
      lines.push(`${vttTime(start)} --> ${vttTime(end)}`, body, '');
      first = Math.min(first, start);
      last = Math.max(last, end);
    }
    if (length === 0) return null;
    return videoLength === null || last - first >= videoLength * WHOLE_SPAN ? lines.join('\n') : null;
  }

  /**
   * What the page's player offers, by the nearest list to the video: around it, then in the page's players and
   * variables. Reads only what the page holds: nothing is asked for, clicked or switched.
   * @param {Document} doc
   * @param {*} page - The page's own window, or null.
   * @param {string} base - The page's address, for relative URLs.
   * @param {Array<HTMLVideoElement>} videos - The one that counts first.
   * @param {Array<HTMLTrackElement>} trackElements - Whose files content.js reads.
   * @param {{playing?: Array<string>, standIn?: ?Element}} [known] - playing: the streams the page asked for; standIn:
   *   what took the first video's place in the page.
   * @return {{files: Array<SubtitleFile>, texts: Array<SubtitleText>}}
   */
  function find(doc, page, base, videos, trackElements, {playing = [], standIn = null} = {}) {
    const video = videos[0];
    const files = new Files(base, [...playing, video?.currentSrc || '']);
    const left = look();
    const search = (/** @type {Array<*>} */ roots) => {
      if (files.listed) return;
      walk(roots, (place, own) => files.meet(place, own), left);
      files.settle();
    };
    const readers = [
      // Quick, and before the walks, which may take all the time there is.
      () => {
        // The video's own may be out of the page, FastStream in its place.
        const own = video?.closest?.('.dplayer');
        for (const player of own ? [own] : Array.from(doc.querySelectorAll('.dplayer')).slice(0, MAX_TEXTS)) {
          if (holds(field(player, 'wrappedJSObject') || player, [video, standIn])) fromMenu(player, files);
        }
      },
      () => fromScripts(doc, files, left),
      () => {
        if (video && page) for (const roots of around(video, left, standIn)) if (!files.listed) search(roots);
      },
      () => page && search(opened(page, [video, standIn])),
      () => page && search([ofVideo(globals(page), [video, standIn])]),
    ];
    for (const read of readers) {
      try {
        read();
      } catch (e) {
        // The others' count.
        console.warn('Reading a page player\'s subtitles failed', e);
      }
    }
    const found = [...files.byUrl.values()].slice(0, MAX_FILES).map(({place, ...file}) => file);
    // JW Player tells the one it shows by its label.
    const jw = page && call(page, 'jwplayer');
    const captions = items(call(jw, 'getCaptionsList'));
    const shown = field(captions[number(call(jw, 'getCurrentCaptions'))], 'label');
    if (captions.length && holds(call(jw, 'getContainer'), [video, standIn])) found.forEach((file) => file.chosen = !!file.label && file.label === shown);
    return {files: found, texts: textsOf(files.tracks.map(({object}) => object), videos, trackElements)};
  }

  /**
   * @param {Array<*>} held - A player's own tracks.
   * @param {Array<HTMLVideoElement>} videos
   * @param {Array<HTMLTrackElement>} trackElements
   * @return {Array<SubtitleText>} The cues the page read itself: its player's, and those it gave a <video>.
   */
  function textsOf(held, videos, trackElements) {
    /** @type {Array<SubtitleText>} */
    const texts = [];
    let read = 0;
    const known = new Set(trackElements.map((element) => element.track));
    const add = (/** @type {*} */ track, video = videos[0]) => {
      if (!KINDS.includes(field(track, 'kind')) || field(track, 'src') || known.has(track) ||
          !(number(field(field(track, 'cues'), 'length')) > 0)) return;
      known.add(track);
      if (++read > MAX_TEXTS) return;
      // A plain file has no pieces: its cues are all there are.
      const text = textOf(track, /^https?:/.test(video?.currentSrc || '') ? null : Number(video?.duration));
      if (!text) return;
      const label = plainText(field(track, 'label'), 80);
      const language = languageOf(field(track, 'language'));
      texts.push({id: `cues:${texts.length}:${language}:${label}`, text, label, language, chosen: field(track, 'mode') === 'showing'});
    };
    held.forEach((track) => add(track));
    videos.slice(0, 10).forEach((video) => items(video.textTracks).forEach((track) => add(track, video)));
    return texts;
  }

  return {find, textOf, parsePlayerjsSubtitle};
})();
