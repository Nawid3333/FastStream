// @ts-check
// The subtitles a page's own player offers, for content.js: the files it lists, and cues it has already read.
// eslint-disable-next-line no-unused-vars
const PageSubtitles = (() => {
  /**
   * chosen: the one the page's player shows.
   * @typedef {{url: string, label: string, language: string, chosen: boolean}} SubtitleFile
   * @typedef {{id: string, text: string, label: string, language: string, chosen: boolean}} SubtitleText
   */
  const {field, call, number, items, values, pageSide, globals, plainText} = PageObjects;

  const MAX_FILES = 64;
  const MAX_TEXTS = 16;
  const MAX_CUES = 20000;
  // Characters of one track's text.
  const MAX_TEXT = 2 * 1024 * 1024;
  const KINDS = ['subtitles', 'captions'];
  // What FastStream reads; no .ass.
  const FILE_NAME = /\.(vtt|srt|ttml|dfxp)$/i;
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
    if (typeof url !== 'string' || !url.trim()) return null;
    try {
      const parsed = new URL(url.trim(), base);
      return /^https?:$/.test(parsed.protocol) ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  /** The files found, each address once. */
  class Files {
    /** @param {string} base - The page's address, for relative ones. */
    constructor(base) {
      this.base = base;
      /** @type {Map<string, SubtitleFile>} */
      this.byUrl = new Map();
    }

    /**
     * @param {{url: *, label?: *, language?: *, kind?: *, chosen?: *}} entry - As the player has it. Without a kind,
     *   one from a list of subtitles.
     */
    add({url, label, language, kind, chosen}) {
      if (kind && !KINDS.includes(kind)) return;
      const address = addressOf(url, this.base);
      if (!address || this.byUrl.size >= MAX_FILES || this.byUrl.has(address.href)) return;
      this.byUrl.set(address.href, {
        url: address.href,
        label: plainText(label, 80),
        language: languageOf(language),
        chosen: !!chosen,
      });
    }
  }

  /**
   * Playerjs's subtitle string: "[English]url,[German]url", or one address. An entry may carry backups ("url or url").
   * @param {string} text
   * @return {Array<{url: string, label: string}>}
   */
  function parsePlayerjsSubtitle(text) {
    if (!text.startsWith('[')) return FILE_NAME.test(text.split(/[?#]/)[0]) ? [{url: text, label: ''}] : [];
    const entries = [];
    for (const [, label, urls] of text.matchAll(/\[([^\]]{0,80})\]\s*([^,\s[][^,]*)/g)) {
      const url = urls.split(/\s+or\s+/)[0].trim();
      // A bracket in other words is no list.
      if (/^(https?:)?\//.test(url) || FILE_NAME.test(url.split(/[?#]/)[0])) entries.push({url, label});
      if (entries.length >= MAX_FILES) break;
    }
    return entries;
  }

  /**
   * @param {Document} doc
   * @param {Files} files
   */
  function fromScripts(doc, files) {
    // subtitle:"..." in a script, "subtitle":"..." in JSON.
    const pattern = /\bsubtitle["']?\s*:\s*(?:"([^"\n]+)"|'([^'\n]+)')/g;
    for (const script of doc.querySelectorAll('script:not([src])')) {
      const text = script.textContent || '';
      if (!text.includes('subtitle')) continue;
      for (const match of text.matchAll(pattern)) {
        parsePlayerjsSubtitle((match[1] || match[2]).replace(/\\\//g, '/')).forEach((entry) => files.add(entry));
      }
    }
  }

  /**
   * The lists the page's player objects hold.
   * @param {*} page - window.wrappedJSObject.
   * @param {Files} files
   * @param {(track: *) => void} addText - Takes a track that may hold its cues without a file.
   */
  function fromPlayers(page, files, addText) {
    // Artplayer: option.subtitle, and the lists its docs build of settings and controls ({html, url} in a selector).
    for (const art of items(field(field(page, 'Artplayer'), 'instances'))) {
      const option = field(art, 'option');
      const subtitle = field(option, 'subtitle');
      const playing = field(subtitle, 'url');
      for (const entry of [...items(field(option, 'settings')), ...items(field(option, 'controls'))]) {
        for (const choice of items(field(entry, 'selector'))) {
          const url = field(choice, 'url');
          // Any choice may have a url: a quality's is a video.
          if (!FILE_NAME.test(addressOf(url, files.base)?.pathname || '')) continue;
          files.add({url, label: field(choice, 'html'), chosen: url === playing});
        }
      }
      files.add({url: playing, label: field(subtitle, 'name'), chosen: true});
    }

    // JW Player: the playing item's tracks [{file, label, kind}], thumbnails and chapters among them.
    let jw;
    try {
      jw = typeof field(page, 'jwplayer') === 'function' ? page.jwplayer() : null;
    } catch (e) {
      // Not set up, or not a JW Player after all.
    }
    const shown = field(items(call(jw, 'getCaptionsList'))[number(call(jw, 'getCurrentCaptions'))], 'label');
    for (const track of items(field(call(jw, 'getPlaylistItem'), 'tracks'))) {
      const label = field(track, 'label');
      files.add({
        url: field(track, 'file'),
        label,
        language: field(track, 'language'),
        kind: field(track, 'kind'),
        chosen: !!label && label === shown,
      });
    }

    // Video.js draws subtitles itself: its tracks are no text tracks of the <video>.
    for (const player of values(call(field(page, 'videojs'), 'getPlayers'))) {
      for (const track of items(call(player, 'remoteTextTracks'))) {
        const url = field(track, 'src');
        if (url) {
          files.add({
            url,
            label: field(track, 'label'),
            language: field(track, 'language'),
            kind: field(track, 'kind') || 'metadata',
            chosen: field(track, 'mode') === 'showing',
          });
        } else {
          addText(track);
        }
      }
    }

    // OvenPlayer: the playing item's tracks [{file, label, lang, kind}].
    for (const player of items(call(field(page, 'OvenPlayer'), 'getPlayerList'))) {
      const item = items(call(player, 'getPlaylist'))[number(call(player, 'getCurrentPlaylist'))];
      const playing = field(items(call(player, 'getCaptionList'))[number(call(player, 'getCurrentCaption'))], 'file');
      for (const track of items(field(item, 'tracks'))) {
        const url = field(track, 'file');
        files.add({
          url,
          label: field(track, 'label'),
          language: field(track, 'lang'),
          kind: field(track, 'kind'),
          chosen: !!url && url === playing,
        });
      }
    }

    // xgplayer keeps no list of its players: whichever of the page's variables holds one ({config.texttrack, media}).
    for (const value of globals(page)) {
      const config = field(value, 'config');
      const texttrack = field(config, 'texttrack') || field(config, 'textTrack');
      if (!texttrack || field(field(value, 'media'), 'tagName') !== 'VIDEO') continue;
      for (const track of items(field(texttrack, 'list') || texttrack)) {
        files.add({
          url: field(track, 'url') || field(track, 'src'),
          label: field(track, 'text') || field(track, 'label'),
          language: field(track, 'language') || field(track, 'srclang'),
          chosen: field(track, 'isDefault'),
        });
      }
    }
  }

  /**
   * The lists the page's player elements hold.
   * @param {Document} doc
   * @param {Files} files
   * @param {(track: *) => void} addText
   */
  function fromPlayerElements(doc, files, addText) {
    // DPlayer: its menu's items, then the one it plays, in a <track> of kind "metadata".
    const playing = field(doc.querySelector('track.dplayer-subtrack'), 'src');
    for (const item of Array.from(doc.querySelectorAll('.dplayer-subtitles-item[data-subtitle]')).slice(0, MAX_FILES)) {
      const url = item.getAttribute('data-subtitle');
      files.add({url, label: item.textContent, chosen: !!url && addressOf(url, files.base)?.href === playing});
    }
    files.add({url: playing, chosen: true});

    // Vidstack: a <media-player>'s textTracks.
    for (const player of Array.from(doc.querySelectorAll('media-player')).slice(0, 10)) {
      for (const track of items(field(pageSide(player), 'textTracks'))) {
        const url = field(track, 'src');
        if (url) {
          files.add({
            url,
            label: field(track, 'label'),
            language: field(track, 'language'),
            kind: field(track, 'kind') || 'metadata',
            chosen: field(track, 'mode') === 'showing',
          });
        } else {
          addText(track);
        }
      }
    }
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
   * What the page's players offer. Reads only what the page holds: nothing is asked for, clicked or switched.
   * @param {Document} doc
   * @param {*} page - The page's own window, or null.
   * @param {string} base - The page's address, for relative URLs.
   * @param {Array<HTMLVideoElement>} videos
   * @param {Array<HTMLTrackElement>} trackElements - Whose files content.js reads.
   * @return {{files: Array<SubtitleFile>, texts: Array<SubtitleText>}}
   */
  function find(doc, page, base, videos, trackElements) {
    const files = new Files(base);
    /** @type {Array<SubtitleText>} */
    const texts = [];
    let textsRead = 0;
    const ofElements = new Set(trackElements.map((element) => element.track));
    /** @param {*} track @param {?HTMLVideoElement} [video] */
    const addText = (track, video = videos[0]) => {
      if (!KINDS.includes(field(track, 'kind')) || ofElements.has(track) || !(number(field(field(track, 'cues'), 'length')) > 0)) return;
      if (++textsRead > MAX_TEXTS) return;
      // A plain file has no pieces: its cues are all there are.
      const text = textOf(track, /^https?:/.test(video?.currentSrc || '') ? null : Number(video?.duration));
      if (!text) return;
      const label = plainText(field(track, 'label'), 80);
      const language = languageOf(field(track, 'language'));
      texts.push({id: `cues:${texts.length}:${language}:${label}`, text, label, language, chosen: field(track, 'mode') === 'showing'});
    };
    const readers = [
      () => page && fromPlayers(page, files, addText),
      () => fromPlayerElements(doc, files, addText),
      () => fromScripts(doc, files),
      // A player of the page's own that reads its files itself and gives the <video> the cues.
      () => videos.slice(0, 10).forEach((video) => items(video.textTracks).forEach((track) => addText(track, video))),
    ];
    for (const read of readers) {
      try {
        read();
      } catch (e) {
        // The others' count.
        console.warn('Reading a page player\'s subtitles failed', e);
      }
    }
    return {files: [...files.byUrl.values()], texts};
  }

  return {find, textOf, parsePlayerjsSubtitle};
})();
