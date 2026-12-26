// @ts-check
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {RequestUtils} from './RequestUtils.mjs';
import {SubtitleUtils} from './SubtitleUtils.mjs';

/**
 * A subtitle track as the SOURCES message carries it. unread: one of a page's long list, read by the page's frame once
 * it is picked (tabId: of another tab, for a player in a tab of its own).
 * @typedef {{source: string, headers?: Array<{name: string, value?: string}>, data?: string,
 *   label: string, language?: string, chosen?: boolean, unread?: boolean,
 *   tabId?: number, frameId?: number}} SentSubtitle
 */

// Far above real files: an ASS file with its typesetting takes tens of MB at most.
const SubtitleMaxBytes = 64 * 1024 * 1024;
const SubtitleTimeoutMs = 60000;

/**
 * @param {AbortSignal} [signal] - Ends the request when the subtitles are cleared.
 * @return {{responseType: string, maxResponseBytes: number, signal: AbortSignal}}
 */
export function subtitleRequestOptions(signal) {
  const deadline = AbortSignal.timeout(SubtitleTimeoutMs);
  return {
    responseType: 'arraybuffer',
    maxResponseBytes: SubtitleMaxBytes,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  };
}

/**
 * The one the page shows first, then the user's language, else as they came. By tens: a percent more or less is the
 * language detector's noise, and put a file of 30 lines before the whole one.
 * @param {{chosen?: boolean, score?: number}} a - score: how much of it is in the user's language, 0 to 100.
 * @param {{chosen?: boolean, score?: number}} b
 * @return {number}
 */
export function bySubtitleOrder(a, b) {
  const tens = (/** @type {{score?: number}} */ {score = 0}) => Math.round(score / 10);
  return Number(!!b.chosen) - Number(!!a.chosen) || tens(b) - tens(a);
}

/**
 * @param {SentSubtitle} sub - An unread one.
 * @return {Promise<string>} Its text.
 */
export async function readFromPage({source, tabId, frameId}) {
  const answer = await chrome.runtime.sendMessage({type: MessageTypes.READ_SUBTITLE, url: source, tabId, frameId});
  if (!answer?.data) throw new Error(answer?.status ? 'Bad status code: ' + answer.status : undefined);
  return answer.data;
}

/**
 * Fetches the tracks that came as a URL, with the page's Origin and Referer. One that fails
 * is left out and must not throw: the caller's other work waits on this.
 * @param {SentSubtitle[]} subs
 * @param {AbortSignal} [signal]
 * @return {Promise<SentSubtitle[]>} Those with their text (data).
 */
export async function loadSubtitles(subs, signal) {
  await Promise.all(subs.map(async (sub) => {
    if (sub && !sub.data && sub.source) {
      try {
        const headers = sub.headers || [];
        const customHeaderCommands = headers.filter((header) => {
          const name = String(header?.name || '').toLowerCase();
          return name === 'origin' || name === 'referer';
        }).map((header) => {
          return {
            operation: 'set',
            header: header.name.toLowerCase(),
            value: header.value,
          };
        });

        await chrome.runtime.sendMessage({
          type: MessageTypes.SET_HEADERS,
          url: sub.source,
          commands: customHeaderCommands,
        });
        if (signal?.aborted) return;
        const xhr = await RequestUtils.requestSimple({url: sub.source, ...subtitleRequestOptions(signal)});
        if (xhr && (xhr.status === 200 || xhr.status === 206)) {
          const body = SubtitleUtils.decodeSubtitleBytes(xhr.response, xhr.getResponseHeader('Content-Type'));
          if (body) {
            sub.data = body;
          }
        }
      } catch (e) {
        console.warn('A subtitle track could not be loaded', sub.source, e);
      }
    }
  }));
  return subs.filter((sub) => sub && sub.data);
}
