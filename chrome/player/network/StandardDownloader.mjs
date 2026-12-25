// @ts-check
import {DownloadStatus} from '../enums/DownloadStatus.mjs';
import {isLocalDetour} from '../utils/LocalAddress.mjs';
import {PageFetch} from './PageFetch.mjs';
import {SpeedTracker} from './SpeedTracker.mjs';
import {FIRST_BYTE_TIMEOUT_MS, FetchLoader, STALL_TIMEOUT_MS} from './FetchLoader.mjs';

export const PLAYBACK_PRIORITY = 1000;

/** @typedef {import('./DownloadEntry.mjs').DownloadEntry} DownloadEntry */
/** @typedef {import('./FetchLoader.mjs').LoaderStats} LoaderStats */
/** @typedef {import('./FetchLoader.mjs').LoaderRequest} LoaderRequest */

/**
 * @param {string} url
 * @return {string}
 */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch (e) {
    return '';
  }
}

export class StandardDownloader {
  /** @param {import('./DownloadManager.mjs').DownloadManager} manager */
  constructor(manager) {
    this.speedTracker = new SpeedTracker();
    this.manager = manager;
    /** @type {*} */
    this.loader = null;
    /** @type {DownloadEntry|null} */
    this.entry = null;
    /** @type {(LoaderStats & {lastUpdate?: number})|null} */
    this.stats = null;
    // How many downloads its host had on their way as this one was asked for, itself included.
    this.beside = 0;
    // Since when its download runs (performance.now).
    this.since = 0;
    // While entry.onSuccess is awaited a slow-down must not take this downloader away.
    this.delivering = false;
  }

  /**
   * @param {import('./DownloadEntry.mjs').DownloadRequest} [details]
   * @return {boolean}
   */
  canHandle(details) {
    return this.loader === null;
  }

  /** @param {number|null} retryAfter */
  onSlowDown(retryAfter) {
    this.manager.slowDown?.(retryAfter, hostOf(this.entry?.url ?? ''));
  }

  /**
   * @param {number} status
   * @param {string} url
   */
  onRefused(status, url) {
    this.manager.linkRefused?.(status, url);
  }

  getSpeed() {
    return this.speedTracker.getSpeed();
  }

  /** @param {DownloadEntry} entry */
  run(entry) {
    if (this.loader != null) {
      throw new Error('Downloader is busy.');
    }
    let shouldContinue = true;
    this.loader = {
      abort: () => {
        shouldContinue = false;
      },
      destroy: () => {
        shouldContinue = false;
      },
    };
    this.entry = entry;
    this.beside = this.manager?.connectionCount?.(hostOf(entry.url)) ?? 1;
    this.since = performance.now();
    // The manager reads a 429 or 503 from the stats: the last download's are not this one's.
    this.stats = null;

    entry.downloader = this;
    entry.status = DownloadStatus.DOWNLOAD_INITIATED;
    if (this.manager) this.manager.lastHost = hostOf(entry.url) || this.manager.lastHost;

    const defaultConfig = {
      timeout: STALL_TIMEOUT_MS,
      firstByteTimeout: this.firstByteWait(entry),
      maxRetry: 6,
      retryDelay: 1000,
      maxRetryDelay: 64000,
      ...entry.config,
      // Playback's requests go first in Firefox's queue for the host; asked again at each retry.
      fetchPriority: () => (entry.priority >= PLAYBACK_PRIORITY ? 'high' :
        (this.manager?.yielding || this.manager?.waiting ? 'low' : 'auto')),
    };

    entry.getRequest().then((request)=>{
      if (!shouldContinue) {
        return;
      }
      if (isLocalDetour(this.manager?.client?.source?.url, request.url)) {
        throw new Error('The stream names an address of the local network');
      }
      this.loader = new FetchLoader();
      this.loader.addCallbacks(this);
      this.loader.load(request, defaultConfig);
    }).catch((err) => {
      // Aborted while its request was being made: this downloader may run the next entry now.
      if (!shouldContinue) return;
      console.error('Failed to get request for entry:', err);
      this.fail(this.loader.stats, {code: 0, text: String(err?.message || err)});
    });
  }

  /**
   * The first try of a load that has others gives up sooner where the host's answers begin soon. Not through the page: its
   * worker may load a large piece before it answers.
   * @param {DownloadEntry} entry
   * @return {number|((retries: number) => number)}
   */
  firstByteWait(entry) {
    const wait = this.manager?.firstByteWait;
    if (!wait || (entry.config?.maxRetry ?? Infinity) < 2) return FIRST_BYTE_TIMEOUT_MS;
    return (retries) => (retries || PageFetch.routes(entry.url) ? FIRST_BYTE_TIMEOUT_MS : wait.of(hostOf(entry.url), FIRST_BYTE_TIMEOUT_MS));
  }

  /**
   * @param {LoaderStats|undefined} stats
   * @param {LoaderStats['error']} [error]
   */
  fail(stats, error = stats?.error) {
    if (this.entry) {
      // Noted first: a player that hears of it may give up, which stops this downloader as if on purpose.
      this.manager.client?.problemLog?.failed(this.entry, error);
      this.entry.onFail(stats, this.entry, null);
    }
    this.cleanup();
  }

  abort() {
    this.loader?.abort();
    if (this.entry) {
      // Not a failed download (DownloadManager.onDownloaderFinished): no downloader taken away.
      this.entry.aborted = true;
      this.entry.onAbort(this.loader?.stats, this.entry, this.loader?.xhr);
    }
    this.cleanup();
  }

  retire() {
    if (this.delivering) return;
    if (!this.entry) return;
    this.countReceived();
    this.loader?.abort();
    this.loader = null;
    const entry = this.entry;
    this.entry = null;
    entry.downloader = null;
    this.manager.requeueEntry(entry);
  }

  cleanup() {
    this.delivering = false;
    if (this.entry) {
      this.countReceived();
      this.loader.destroy();
      this.entry.downloader = null;
      this.loader = null;
      const entry = this.entry;
      this.entry = null;
      this.manager.onDownloaderFinished(this, entry);
    }
  }

  /** The loader it lets go of keeps what it brought, and how long it took, in the video's amounts. */
  countReceived() {
    this.manager.countDownloaded(this.loader?.stats?.loaded || 0, performance.now() - this.since);
  }

  destroy() {
    this.entry = null;
    this.abort();
  }

  /** @param {LoaderStats & {lastUpdate?: number}} stats */
  updateSpeed(stats) {
    this.stats = stats;
    stats.lastUpdate = performance.now();
    this.speedTracker.update(stats.loaded, stats.loading.start, stats.lastUpdate);
  }

  /**
   * @param {import('./FetchLoader.mjs').LoaderResponse} response
   * @param {LoaderStats} stats
   * @param {LoaderRequest} entry
   * @param {null} xhr
   */
  async onSuccess(response, stats, entry, xhr) {
    this.updateSpeed(stats);
    const current = /** @type {DownloadEntry} */ (this.entry);
    // A playlist may come at once where its files take long to begin.
    if (stats.loading.body && current.responseType === 'arraybuffer') this.manager.firstByteWait?.note(hostOf(current.url), stats.loading.body - stats.loading.start);
    this.delivering = true;
    try {
      await current.onSuccess(response, stats, current, xhr);
    } finally {
      // An abort during delivery has cleaned up already, and the next entry may be running here.
      if (this.entry === current) {
        this.cleanup();
      }
    }
  }

  /**
   * @param {LoaderStats} stats
   * @param {LoaderRequest} entry
   * @param {null} xhr
   */
  onError(stats, entry, xhr) {
    this.updateSpeed(stats);
    this.fail(stats);
  }

  /**
   * @param {LoaderStats} stats
   * @param {LoaderRequest} context
   * @param {ArrayBuffer|string} data
   * @param {null} xhr
   */
  onProgress(stats, context, data, xhr) {
    this.updateSpeed(stats);
    this.entry?.onProgress(stats, context, data, xhr);
  }

  /**
   * @param {Uint8Array} chunk
   * @param {number} offset
   * @param {import('./FetchLoader.mjs').PartialAnswer} answer
   */
  onChunk(chunk, offset, answer) {
    this.entry?.onChunk(chunk, offset, answer);
  }

  /**
   * @param {LoaderStats} stats
   * @param {LoaderRequest} entry
   * @param {null} xhr
   */
  onTimeout(stats, entry, xhr) {
    this.updateSpeed(stats);
    this.fail(stats);
  }
};
