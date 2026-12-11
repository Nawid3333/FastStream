// @ts-check
import {classifyResponse, modeFromQuery, urlType, isSubtitles} from './StreamDetection.mjs';
import {PlayerModes} from '../player/enums/PlayerModes.mjs';
import {URLUtils} from '../player/utils/URLUtils.mjs';

/** @typedef {Array<{ext: string, regex: string, flags: string}>} Patterns */
/** @typedef {Parameters<typeof classifyResponse>[0]} ResponseDetails */
/** @typedef {ReturnType<typeof classifyResponse>} ResponseKind */
/** @typedef {{kind: 'response', details: ResponseDetails, first: ?string} |
 *   {kind: 'resource', url: string, media: boolean} | {kind: 'frame', url: string}} Detection */
/** @typedef {{id: number, detection: Detection} | {patterns: Patterns}} Work */

const noPatterns = {match: () => null};
const MAX_PENDING = 64;
const DEADLINE_MS = 500;

/**
 * @param {Detection} detection
 * @param {import('./StreamDetection.mjs').SourceMatcher} matcher
 * @return {ResponseKind}
 */
export function detect(detection, matcher) {
  if (detection.kind === 'response') return classifyResponse(detection.details, detection.first, matcher);
  const {url} = detection;
  if (detection.kind === 'frame') {
    const ext = matcher.match(url);
    const mode = ext && URLUtils.getModeFromExtension(ext);
    return mode ? {kind: 'source', mode} : {kind: 'ignore'};
  }
  const ext = urlType(url, matcher);
  if (isSubtitles(ext)) return {kind: 'subtitles'};
  const mode = URLUtils.getModeFromExtension(ext) ||
      (detection.media ? PlayerModes.ACCELERATED_MP4 : modeFromQuery(url, matcher));
  return mode ? {kind: 'source', mode} : {kind: 'ignore'};
}

export class SourcePatternRunner {
  /** @type {Worker|null} */
  #worker = null;
  /** @type {Patterns} */
  #patterns;
  #id = 0;
  /** @type {Map<number, (result?: ResponseKind) => void>} */
  #pending = new Map();

  /** @param {Patterns} patterns */
  constructor(patterns) {
    this.#patterns = patterns;
  }

  #start() {
    if (!this.#patterns.length) return null;
    try {
      const worker = new Worker(new URL('./SourcePatternWorker.mjs', import.meta.url), {type: 'module'});
      this.#worker = worker;
      worker.onmessage = ({data: {id, result}}) => this.#pending.get(id)?.(result);
      worker.onerror = worker.onmessageerror = () => this.#disable('worker failed');
      worker.postMessage({patterns: this.#patterns});
      this.#patterns = [];
      return worker;
    } catch (error) {
      this.#disable('worker failed to start');
      return null;
    }
  }

  /** @param {Detection} detection */
  run(detection) {
    const worker = this.#worker ?? this.#start();
    if (!worker || this.#pending.size >= MAX_PENDING) return detect(detection, noPatterns);
    return new Promise(/** @param {(result: ResponseKind) => void} resolve */ (resolve) => {
      const id = ++this.#id;
      const timer = setTimeout(() => this.#disable('matching deadline exceeded'), DEADLINE_MS);
      this.#pending.set(id, (result) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        resolve(result ?? detect(detection, noPatterns));
      });
      try {
        worker.postMessage({id, detection});
      } catch (error) {
        this.#disable('could not send input to worker');
      }
    });
  }

  close() {
    this.#worker?.terminate();
    this.#worker = null;
    this.#patterns = [];
    for (const finish of this.#pending.values()) finish();
  }

  /** @param {string} reason */
  #disable(reason) {
    console.warn('Custom source patterns disabled for this background session: ' + reason);
    this.close();
  }
}
