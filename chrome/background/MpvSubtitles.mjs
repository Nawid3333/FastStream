// @ts-check
import {Localize} from '../player/modules/Localize.mjs';
import {SubtitleUtils} from '../player/utils/SubtitleUtils.mjs';
import {StreamLengths} from './StreamLengths.mjs';

/** @typedef {import('../player/SubtitleTrack.mjs').SubtitleTrack} SubtitleTrack */
// The host takes at most this many tracks (MaxSubtitles in native-host/faststream-mpv-host.mjs).
export const MAX_TRACKS = 8;
// The most of a page's tracks read for one send: some may fail or hold no cue.
const MAX_READS = 16;
// mpv starts only once the tracks are read.
export const FETCH_TIMEOUT_MS = 4000;
// Twice what the helper takes of one track (MaxSubtitleChars, 1,048,576 characters): a larger file would not fit.
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Imported when first needed: vtt.js takes its window from the global scope when it loads.
 * @param {string} text
 * @param {string} label
 * @param {string} language
 * @return {Promise<SubtitleTrack>}
 */
async function loadTrack(text, label, language) {
  const {SubtitleTrack} = await import('../player/SubtitleTrack.mjs');
  const track = new SubtitleTrack(label, language);
  track.loadText(text);
  return track;
}

/**
 * @param {string|undefined} language
 * @return {string[]} Its name in English and in itself, lower case: many players list a label and no language.
 */
function languageNames(language) {
  if (!language) return [];
  try {
    const names = ['en', language].map((locale) => (new Intl.DisplayNames([locale], {type: 'language'}).of(language) || '').toLowerCase());
    return [...new Set(names)].filter(Boolean);
  } catch (e) {
    return []; // No language tag.
  }
}

/** A page's subtitles as mpv takes them: SubRip text with a label, fetched and read the player's way. */
export class MpvSubtitles {
  /**
   * @param {Object} [options]
   * @param {(url: string, init: Object) => Promise<Response>} [options.fetch]
   * @param {(url: string, commands: FSHeaderCommand[]) => Promise<unknown>} [options.setHeaders]
   * @param {(text: string, label: string, language: string) => Promise<SubtitleTrack>}
   *   [options.loadTrack]
   * @param {() => Promise<string|undefined>} [options.language] - The user's subtitle language.
   */
  constructor({
    fetch = (url, init) => globalThis.fetch(url, init),
    setHeaders = async () => {},
    loadTrack: load = loadTrack,
    language = async () => undefined,
  } = {}) {
    this.language = language;
    this.fetch = fetch;
    this.setHeaders = setHeaders;
    this.loadTrack = load;
  }

  /** @return {Promise<{language: string, names: string[]}>} The user's subtitle language, and what a player's list calls it. */
  async wanted() {
    const language = await this.language().catch(() => undefined) || '';
    return {language, names: languageNames(language)};
  }

  /**
   * The one the page's player shows first, then those in the user's language: a page can list more than mpv takes.
   * @param {Array<{source?: string, data?: string, headers?: Array<{name: string, value: string}>, label?: string,
   *   language?: string, chosen?: boolean, unread?: boolean}>} subs
   * @param {Map<string, ?{label: string, srt: string}>} [made] - Of an earlier call, by source: not read twice.
   * @return {Promise<Array<{label: string, srt: string}>>}
   */
  async toSrt(subs, made = new Map()) {
    /** @type {Map<string, typeof subs[0]>} */
    const byKey = new Map();
    for (const sub of Array.isArray(subs) ? subs : []) {
      const key = sub && (sub.source || sub.data);
      if (typeof key !== 'string' || !key || byKey.has(key) || sub.unread) continue;
      byKey.set(key, sub);
    }
    const {language, names} = await this.wanted();
    const rank = (/** @type {typeof subs[0]} */ {chosen, language: own, label}) => (chosen === true ? 100 : 0) +
      (Localize.getLanguageMatchLevel(typeof own === 'string' ? own : '', language) ||
        Number(typeof label === 'string' && names.some((name) => label.toLowerCase().startsWith(name))));
    const best = [...byKey].sort(([, a], [, b]) => rank(b) - rank(a)).slice(0, MAX_READS);
    const read = await Promise.all(best.map(async ([key, sub]) => {
      // One that could not be read is tried again only with the text the page has read since.
      if (!made.get(key) && (!made.has(key) || sub.data)) made.set(key, await this.readTrack(sub));
      return made.get(key) ?? null;
    }));
    // The same subtitles by two ways, a file the page asked for and its player's cues: once.
    const texts = new Set();
    return read.filter((track) => track !== null).filter(({srt}) => !texts.has(srt) && texts.add(srt)).slice(0, MAX_TRACKS);
  }

  /**
   * @param {{source?: string, data?: string, headers?: Array<{name: string, value: string}>, label?: string, language?: string}} sub
   * @return {Promise<?{label: string, srt: string}>}
   */
  async readTrack(sub) {
    try {
      // A string has at most as many UTF-16 units as its UTF-8 has bytes: longer is over the cap.
      if (typeof sub.data === 'string' && sub.data.length > MAX_FILE_BYTES) return null;
      const text = typeof sub.data === 'string' && sub.data ? sub.data : await this.fetchText(sub.source, sub.headers);
      if (!text) return null;
      const label = typeof sub.label === 'string' ? sub.label : '';
      const language = typeof sub.language === 'string' ? sub.language : '';
      const track = await this.loadTrack(text, label, language);
      if (!track.cues.length) return null;
      return {label: label || language, srt: SubtitleUtils.cuesToSrt(track.cues)};
    } catch (e) {
      console.warn('A subtitle track could not be read for mpv', sub.source, e);
      return null;
    }
  }

  /**
   * With the Origin and Referer the page's request had, as the player fetches it.
   * @param {*} url
   * @param {*} headers
   * @return {Promise<string>}
   */
  async fetchText(url, headers) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return '';
    }
    /** @type {FSHeaderCommand[]} */
    const commands = (Array.isArray(headers) ? headers : []).filter((header) => {
      const name = String(header?.name || '').toLowerCase();
      return (name === 'origin' || name === 'referer') && typeof header.value === 'string' && header.value;
    }).map((header) => ({operation: 'set', header: header.name.toLowerCase(), value: header.value}));
    if (commands.length > 0) {
      try {
        await this.setHeaders(url, commands);
      } catch (e) {
        // Refused: the request goes without them, as the player's does.
        console.warn('Header rule refused', e);
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      // Not cached: the page may be in a private window, and this request is not.
      const response = await this.fetch(url, {credentials: 'omit', cache: 'no-store', signal: controller.signal});
      if (!response.ok) {
        return '';
      }
      const bytes = await StreamLengths.readAtMost(response, MAX_FILE_BYTES + 1);
      if (bytes.length > MAX_FILE_BYTES) {
        console.warn('A subtitle file is too large to send to mpv, left out', url);
        return '';
      }
      const type = response.headers?.get ? response.headers.get('Content-Type') : null;
      return SubtitleUtils.decodeSubtitleBytes(bytes, type) || '';
    } finally {
      clearTimeout(timer);
    }
  }
}
