// @ts-check
import {DefaultPlayerEvents} from '../enums/DefaultPlayerEvents.mjs';
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {EmitterRelay, EventEmitter} from '../modules/eventemitter.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {RequestUtils} from '../utils/RequestUtils.mjs';
import {URLUtils} from '../utils/URLUtils.mjs';
import {VideoUtils} from '../utils/VideoUtils.mjs';
import {matroskaAudioCodecs} from './MatroskaAudio.mjs';
import {primaryAudioTrack} from './AudioTrackSave.mjs';

// Headers a rule on the element's requests must not set: they describe the request, not the site.
const NOT_FOR_THE_ELEMENT = new Set([
  'range',
  'if-range',
  'accept-encoding',
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'te',
  'upgrade',
  'keep-alive',
  'expect',
  'trailer',
]);

/**
 * The background's header commands (SET_HEADERS) for the element's requests: false removes a header.
 * @param {Object<string, string|boolean>|null|undefined} headers
 * @return {FSHeaderCommand[]}
 */
export function elementHeaderCommands(headers) {
  /** @type {FSHeaderCommand[]} */
  const commands = [];
  for (const header in headers || {}) {
    if (!Object.hasOwn(/** @type {Object<string, string|boolean>} */ (headers), header)) continue;
    const name = header.toLowerCase();
    if (NOT_FOR_THE_ELEMENT.has(name) || name.startsWith('proxy-')) continue;
    const value = /** @type {Object<string, string|boolean>} */ (headers)[header];
    commands.push(value === false ? {operation: 'remove', header} : {operation: 'set', header, value: String(value)});
  }
  return commands;
}

// Firefox's player asks for ranges later (a seek, a long pause, an index at the end): the rule is renewed.
export const HEADER_RULE_LIFETIME_MS = 60000;
export const HEADER_RULE_RENEW_MS = 10000;

// A Matroska file's track list comes before its media, within its first kilobytes.
const PROBE_BYTES = 256 * 1024;
const PROBE_TIMEOUT_MS = 10000;
// Files no Matroska file is named as, nor holds Dolby or DTS sound: no request for their silence.
const NOT_MATROSKA = new Set(['mp4', 'm4v', 'mov', 'webm', 'ogv', 'ogg', 'mp3', 'm4a', 'aac', 'wav', 'flac', 'opus', 'weba', 'oga']);
const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];

// How often an audio save asks again for a range the server did not give.
const AUDIO_SAVE_RETRIES = 3;

// Most direct videos are MP4: any other extension saves as .mp4.
const MEDIA_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv', 'ogg', 'mp3', 'm4a', 'aac', 'wav', 'flac', 'opus', 'weba', 'oga']);

/**
 * @param {{identifier?: string, url?: string}|null|undefined} source
 * @return {string}
 */
export function saveExtension(source) {
  const extension = URLUtils.get_url_extension(source?.identifier || source?.url || '');
  return MEDIA_EXTENSIONS.has(extension) ? extension : 'mp4';
}

export default class DirectVideoPlayer extends EventEmitter {
  /**
   * @param {import('../FastStreamClient.mjs').FastStreamClient} client
   * @param {{isPreview?: boolean, isAudioOnly?: boolean}} [config]
   */
  constructor(client, config) {
    super();
    this.client = client;

    this.isPreview = config?.isPreview || false;
    this.isAudioOnly = config?.isAudioOnly || false;
    this.video = /** @type {HTMLVideoElement} */ (document.createElement(config?.isAudioOnly ? 'audio' : 'video'));
    /** @type {?ReturnType<typeof setInterval>} */
    this.headerRenewal = null;
    // The source whose silent sound was looked into (checkSilentAudio).
    /** @type {?import('../VideoSource.mjs').VideoSource} */
    this.checkedAudioOf = null;
  }

  load() {

  }

  getClient() {
    return this.client;
  }


  async setup() {
    const preEvents = new EventEmitter();
    const emitterRelay = new EmitterRelay([preEvents, this]);
    VideoUtils.addPassthroughEventListenersToVideo(this.video, emitterRelay);
    this.video.addEventListener('loadedmetadata', () => this.checkSilentAudio());
  }

  /**
   * Firefox's player plays the picture of a Matroska file whose sound it cannot decode, and says nothing: its
   * track list names that sound (AUDIO_UNPLAYABLE). Once per source.
   */
  checkSilentAudio() {
    const source = this.source;
    // mozHasAudio: Firefox's own, false when it plays no sound track.
    const hasAudio = /** @type {HTMLVideoElement & {mozHasAudio?: boolean}} */ (this.video).mozHasAudio;
    if (!source || this.checkedAudioOf === source || this.isPreview || this.isAudioOnly || hasAudio !== false) return;
    this.checkedAudioOf = source;
    if (NOT_MATROSKA.has(URLUtils.get_url_extension(source.identifier || source.url || ''))) return;
    this.readStart(PROBE_BYTES, EBML_MAGIC).then((bytes) => {
      const audio = bytes && matroskaAudioCodecs(bytes);
      if (this.source !== source || !audio || audio.playable || !audio.unplayable.length) return;
      this.emit(DefaultPlayerEvents.AUDIO_UNPLAYABLE, audio.unplayable);
    }).catch((e) => console.warn('Could not read the start of the source', e));
  }


  getVideo() {
    return this.video;
  }

  /** @param {import('../VideoSource.mjs').VideoSource} source */
  async setSource(source) {
    this.source = source;
    this.stopHeaderRenewal();
    const url = URLUtils.playableUrl(source.url, document.baseURI);
    if (!url) {
      // As the element reports a source it cannot load: an ERROR after this call.
      setTimeout(() => this.emit(DefaultPlayerEvents.ERROR, 'The source is not an http(s), blob, data or file URL'));
      return;
    }
    // Firefox's loader sends the page's headers only through the background's rule, renewed while this is the source.
    const hasHeaders = await this.setHeaderRule(source, url);
    // Destroyed, or given another source, while the rule was set.
    if (this.source !== source || !this.video) return;
    if (hasHeaders) {
      // The same source set twice meanwhile: one renewal, not two.
      this.stopHeaderRenewal();
      this.headerRenewal = setInterval(() => this.setHeaderRule(source, url), HEADER_RULE_RENEW_MS);
    }
    this.video.src = url;
  }

  stopHeaderRenewal() {
    if (this.headerRenewal !== null) clearInterval(this.headerRenewal);
    this.headerRenewal = null;
  }

  /**
   * @param {?import('../VideoSource.mjs').VideoSource} source
   * @param {string} url
   * @return {Promise<boolean>} Whether the source has headers to set.
   */
  async setHeaderRule(source, url) {
    if (!EnvUtils.isExtension() || !/^https?:/i.test(url)) return false;
    const commands = elementHeaderCommands(source?.headers);
    if (!commands.length) return false;
    try {
      await chrome.runtime.sendMessage({type: MessageTypes.SET_HEADERS, url, commands, lifetimeMs: HEADER_RULE_LIFETIME_MS});
    } catch (e) {
      // Without the rule it plays as it did before: without the headers.
      console.warn('Could not set the headers of the source', e);
    }
    return true;
  }

  getSource() {
    return this.source;
  }

  get buffered() {
    return this.video.buffered;
  }

  async play() {
    return this.video.play();
  }

  async pause() {
    return this.video.pause();
  }

  destroy() {
    this.stopHeaderRenewal();
    VideoUtils.destroyVideo(this.video);
    this.video = /** @type {any} */ (null);

    this.emit(DefaultPlayerEvents.DESTROYED);
  }


  set currentTime(value) {
    this.video.currentTime = value;
  }

  get currentTime() {
    return this.video.currentTime;
  }

  get readyState() {
    return this.video.readyState;
  }

  get paused() {
    return this.video.paused;
  }

  get levels() {
    return null;
  }

  get duration() {
    return this.video.duration;
  }

  get currentFragment() {
    return null;
  }

  canSave() {
    if (!this.source?.url) {
      return {
        cantSave: true,
        canSave: false,
        isComplete: true,
      };
    }

    return {
      canSave: true,
      canStream: true,
      isComplete: true,
      extension: saveExtension(this.source),
    };
  }

  /**
   * The source's headers for a fetch of it; those fetch cannot send go through the background's rule.
   * @return {Promise<Object<string, string>>}
   */
  async sourceFetchHeaders() {
    /** @type {Object<string, string>} */
    const fetchHeaders = {};
    const headers = this.source?.headers;
    if (!headers) return fetchHeaders;
    const {customHeaderCommands, regularHeaders} = RequestUtils.splitSpecialHeaders(headers);
    for (const header in regularHeaders) {
      if (!Object.hasOwn(regularHeaders, header)) continue;
      fetchHeaders[header] = /** @type {string} */ (regularHeaders[header]);
    }
    if (customHeaderCommands.length && EnvUtils.isExtension()) {
      await chrome.runtime.sendMessage({
        type: MessageTypes.SET_HEADERS,
        url: /** @type {import('../VideoSource.mjs').VideoSource} */ (this.source).url,
        commands: customHeaderCommands,
      });
    }
    return fetchHeaders;
  }

  /**
   * The source's first bytes, or fewer when it is shorter.
   * @param {number} length
   * @param {number[]} [magic] - What it must start with: the read stops at once when it does not.
   * @return {Promise<?Uint8Array>}
   */
  async readStart(length, magic = []) {
    const url = URLUtils.playableUrl(/** @type {import('../VideoSource.mjs').VideoSource} */ (this.source).url, document.baseURI);
    if (!url) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: {...await this.sourceFetchHeaders(), Range: `bytes=0-${length - 1}`},
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok || !response.body) return null;
      // A server that ignores the range sends the whole file: only its start is read.
      const reader = response.body.getReader();
      const bytes = new Uint8Array(length);
      let filled = 0;
      while (filled < length) {
        const {done, value} = await reader.read();
        if (done) break;
        const part = value.subarray(0, length - filled);
        bytes.set(part, filled);
        filled += part.length;
        if (filled >= magic.length && magic.some((byte, i) => bytes[i] !== byte)) {
          filled = 0;
          break;
        }
      }
      reader.cancel().catch(() => {});
      return bytes.subarray(0, filled);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @param {{filestream: WritableStream<Uint8Array>, partialSave?: boolean,
   *   registerCancel?: (cancel: () => void) => void, onProgress?: (progress: number) => void}} options
   */
  async saveVideo(options) {
    const controller = new AbortController();
    if (options?.registerCancel) {
      options.registerCancel(() => {
        controller.abort();
      });
    }

    const fetchHeaders = await this.sourceFetchHeaders();

    let response;
    try {
      response = await fetch(/** @type {import('../VideoSource.mjs').VideoSource} */ (this.source).url, {
        headers: fetchHeaders,
        credentials: 'same-origin',
        signal: controller.signal,
      });
    } catch (e) {
      if (controller.signal.aborted) {
        throw new Error('Cancelled');
      }
      throw e;
    }

    if (!response.ok) {
      throw new Error('Bad status code: ' + response.status);
    }

    const writer = options.filestream.getWriter();
    // Without the header, parseInt reads null as NaN, and the total is 0.
    const total = parseInt(/** @type {string} */ (response.headers.get('content-length')), 10) || 0;
    let loaded = 0;

    try {
      const reader = /** @type {ReadableStream<Uint8Array>} */ (response.body).getReader();
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        await writer.write(value);
        loaded += value.byteLength;
        if (options.onProgress && total) {
          options.onProgress(loaded / total);
        }
      }
      await writer.close();
    } catch (e) {
      await writer.abort();
      if (controller.signal.aborted) {
        throw new Error('Cancelled');
      }
      throw e;
    }

    return {
      extension: saveExtension(this.source),
      blob: null,
    };
  }

  /**
   * Firefox's own player offers no choice of sound: only the one it plays (null) is saved.
   * @param {string|null} levelId
   * @return {import('./AudioTrackSave.mjs').AudioSaveCheck}
   */
  canSaveAudio(levelId) {
    const canSave = levelId === null && !!this.source?.url;
    return {canSave, isComplete: canSave};
  }

  /**
   * The sound Firefox plays, copied out of the file: Mediabunny reads only what it needs of it, in ranges, with the
   * source's headers, as the video's save fetches it.
   * @param {string|null} levelId
   * @param {import('./AudioTrackSave.mjs').AudioSaveOptions} options
   * @param {(url: string, init: import('../modules/remux/mediabunny.mjs').UrlSourceOptions) => import('../modules/remux/mediabunny.mjs').Source} [sourceOf] - The tests' file.
   * @return {Promise<import('./AudioTrackSave.mjs').AudioSaveResult>}
   */
  async saveAudioTrack(levelId, options, sourceOf) {
    if (!this.canSaveAudio(levelId).canSave) throw new Error('The video has no such audio track');
    const url = /** @type {import('../VideoSource.mjs').VideoSource} */ (this.source).url;
    const {Remuxer} = await import('../modules/remux/remuxer.mjs');
    const {UrlSource, MP4, QTFF, MATROSKA, WEBM, WAVE, OGG, FLAC, MP3, ADTS, MPEG_TS} =
      await import('../modules/remux/mediabunny.mjs');
    // Only open single files: UrlSource would reuse the source's headers for playlist URLs.
    const formats = [MP4, QTFF, MATROSKA, WEBM, WAVE, OGG, FLAC, MP3, ADTS, MPEG_TS];
    /** @type {import('../modules/remux/mediabunny.mjs').UrlSourceOptions} */
    const init = {
      requestInit: {headers: await this.sourceFetchHeaders(), credentials: 'same-origin'},
      // A server that refuses keeps refusing: Mediabunny's own default retries for ever.
      getRetryDelay: (attempts) => attempts < AUDIO_SAVE_RETRIES ? 1 : null,
    };
    const remuxer = new Remuxer(options.registerCancel);
    remuxer.on('progress', options.onProgress);
    const {blob, extension} = await remuxer.copyAudio(sourceOf ? sourceOf(url, init) : new UrlSource(url, init),
        primaryAudioTrack, this.duration, formats);
    return {blob, extension, release: (removeFiles) => remuxer.release(removeFiles)};
  }

  get volume() {
    return this.video.volume;
  }

  set volume(value) {
    this.video.volume = value;
    if (value === 0) this.video.muted = true;
    else this.video.muted = false;
  }

  get playbackRate() {
    return this.video.playbackRate;
  }

  set playbackRate(value) {
    this.video.playbackRate = value;
  }

  getVideoLevels() {
    return null;
  }

  getAudioLevels() {
    return null;
  }

  getCurrentVideoLevelID() {
    return null;
  }

  getCurrentAudioLevelID() {
    return null;
  }

  /** @param {string|number|null} levelID - A direct video has one level: nothing to change. */
  setCurrentVideoLevelID(levelID) {
  }

  /** @param {string|number|null} levelID */
  setCurrentAudioLevelID(levelID) {
  }
}
