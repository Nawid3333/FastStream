// @ts-check
// mpv's quality menu for the qualities only the page player's menu knows (PageMenuQuality.mjs): an entry without a file
// goes to mpv with a key. mpv-config's faststream-quality.lua sends the key of the one picked, the page's player
// switches to it, and mpv gets the file it loads. docs/notes/mpv.md, "A pick in mpv the page has to make".
import {playableSwitch} from '../player/utils/PageQualityMenu.mjs';
import {BackgroundUtils} from './BackgroundUtils.mjs';
import {switchPageMenu} from './PageMenuQuality.mjs';

/** @typedef {import('./TabTracker.mjs').FrameHolder} FrameHolder */
/** @typedef {import('./TabTracker.mjs').TabHolder} TabHolder */
/** @typedef {import('./PageMenuQuality.mjs').MenuChoice} MenuChoice */
/** @typedef {import('../player/utils/PageQualityMenu.mjs').PageQuality} PageQuality */
/**
 * pick: its key, without a url; url is what the page said last, before the ones it said earlier (isSentStream).
 * @typedef {{url: ?string, label: string, height: number, pick?: string, before?: string[]}} MpvQuality
 */

/**
 * @typedef {Object} Offer
 * @property {FrameHolder} frame - The page's.
 * @property {?string} document - The page in it then.
 * @property {string[]} files - The file mpv got, first, and the others the page may play for the same video.
 * @property {?MenuChoice} choice
 * @property {PageQuality[]} from - The menu's entries.
 * @property {MpvQuality[]} list - The same ones as mpv has them.
 */

// The helper's limit for a script message's text.
const MaxUrlChars = 2048;
// Streams whose entries are kept: those mpv plays, and its queue's.
const MaxOffers = 60;
// The page's player goes on by itself once its file is there: it stays paused until then.
export const PageHoldMs = 3000;
const FileMessage = 'faststream-quality-file';

// This background's: a key of one before it is never taken for one of its own.
const Run = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
/** @type {Map<string, Offer>} */
const Offers = new Map();
let offers = 0;
// A page switches to one at a time: the file of the next would be taken for the one before.
/** @type {WeakMap<FrameHolder, Promise<?string>>} */
const Switching = new WeakMap();
/** @type {WeakMap<FrameHolder, ReturnType<typeof setTimeout>>} */
const Releases = new WeakMap();

/**
 * A menu's entries for mpv.
 * @param {FrameHolder} frame - The page's.
 * @param {string} url - The file mpv gets.
 * @param {PageQuality[]} qualities
 * @param {?MenuChoice} choice - The background's own, for the files the page loads.
 * @return {MpvQuality[]}
 */
export function offerMenu(frame, url, qualities, choice = null) {
  const id = `${Run}-${++offers}`;
  const from = qualities.filter((entry) => entry.url || entry.control);
  const list = from.map(({url: file, label, height}, i) =>
    file ? {url: file, label, height} : {url: null, label, height, pick: `${id}-${i}`});
  if (list.some((entry) => entry.pick)) {
    const requested = frame.getSources().find((source) => source.url === url)?.requestedUrl;
    const files = [url, requested, choice?.url, ...(choice?.pageFiles ?? [])].filter((other) => typeof other === 'string');
    Offers.set(id, {frame, document: frame.documentKey ?? null, files, choice, from, list});
    if (Offers.size > MaxOffers) Offers.delete(/** @type {string} */ (Offers.keys().next().value));
  }
  return list;
}

/**
 * The qualities the player's mpv button sends with what it plays: the page's files, or its menu's entries, which only
 * the page the player is in can switch to.
 * @param {{url: string, qualities?: *, pageFrameId?: *}} msg
 * @param {chrome.runtime.MessageSender} sender
 * @param {?TabHolder|undefined} tab
 * @return {?MpvQuality[]}
 */
export function playersQualities(msg, sender, tab) {
  if (!Array.isArray(msg.qualities)) return null;
  if (msg.qualities.every((entry) => entry?.url)) return msg.qualities;
  const player = tab?.getFrame(sender.frameId ?? 0);
  const page = typeof msg.pageFrameId === 'number' ? tab?.getFrame(msg.pageFrameId) : null;
  if (!BackgroundUtils.isUrlPlayerUrl(sender.url || '') || !page || page.isPlayer || !player ||
      (page !== player.parent && page !== player.pageFrame)) {
    return null;
  }
  return offerMenu(page, msg.url, msg.qualities.filter((entry) => entry && typeof entry.label === 'string'));
}

/**
 * @param {string} pick
 * @return {?{offer: Offer, index: number}}
 */
function offerOf(pick) {
  const at = pick.lastIndexOf('-');
  const offer = Offers.get(pick.slice(0, at));
  const index = Number(pick.slice(at + 1));
  return offer && offer.list[index]?.pick === pick ? {offer, index} : null;
}

/**
 * The file of a quality picked in mpv: the page's player switches to it, also when it did before. mpv asks again only
 * for an address it does not have any more, or that did not open (signed ones run out).
 * @param {Offer} offer
 * @param {number} index
 * @param {?((frame: FrameHolder) => void)} release - Lets go of the page's media, kept paused meanwhile; null: not kept.
 * @return {Promise<?string>}
 */
async function fileOf({frame, document, files, choice, from}, index, release) {
  const control = from[index].control;
  if (!control || !frame.isTracked() || (frame.documentKey ?? null) !== document) return null;
  if (release) clearTimeout(Releases.get(frame));
  try {
    const playing = [...files, ...from.flatMap((entry) => entry.url || [])].map((url) => url.replace(/#.*$/, ''));
    const switched = await switchPageMenu(frame, control, [], choice, playing, !!release);
    if (!switched) return null;
    files.push(switched.url);
    return playableSwitch(switched.url, files[0]) ? switched.url.replace(/#.*$/, '') : null;
  } finally {
    if (release) Releases.set(frame, setTimeout(() => release(frame), PageHoldMs));
  }
}

/**
 * @param {Offer} offer
 * @param {number} index
 * @param {?((frame: FrameHolder) => void)} release
 * @param {() => boolean} wanted - Asked as its turn comes.
 * @return {Promise<?string>} fileOf's, once the page is done with the one before.
 */
function fileInTurn(offer, index, release, wanted) {
  const file = (Switching.get(offer.frame) ?? Promise.resolve()).then(() => wanted() ? fileOf(offer, index, release) : null).catch((e) => {
    console.warn('The page\'s player did not switch for mpv', e);
    return null;
  });
  Switching.set(offer.frame, file);
  return file;
}

/**
 * A quality picked in an mpv window that only the page's player can switch to: mpv gets its file, or an empty answer.
 * @param {{qualities: ?MpvQuality[], alive: boolean, watcher: ?import('./MpvRelayWatch.mjs').MpvWatcher}} state - The
 *   window's: qualities are those of the stream it plays.
 * @param {string} pick
 * @param {Object} io
 * @param {?((frame: FrameHolder) => void)} io.release - fileOf's.
 * @param {(key: string, label: string) => string} io.text - A message's.
 * @return {Promise<void>}
 */
export async function pickInMpv(state, pick, {release, text}) {
  const found = offerOf(pick);
  const entry = found?.offer.list[found.index];
  if (!found || !entry || !state.qualities?.includes(entry)) {
    // Of a page or a background that is gone.
    state.watcher?.command(['script-message', FileMessage, pick, '']);
    return;
  }
  state.watcher?.notify(entry.label, text('player_page_quality_switching', entry.label));
  // mpv closed, or plays another stream by now.
  const wanted = () => state.alive && !!state.qualities?.includes(entry);
  const url = await fileInTurn(found.offer, found.index, release, wanted);
  if (!wanted()) return;
  const taken = url && url.length <= MaxUrlChars ? url : '';
  if (taken) {
    // Before mpv plays it: its path is the stream sent (isSentStream), and the one it still plays stays one.
    if (entry.url && entry.url !== taken) entry.before = [...(entry.before ?? []), entry.url];
    entry.url = taken;
  } else {
    state.watcher?.notify(entry.label, text('player_page_quality_failed', entry.label), 5);
  }
  state.watcher?.command(['script-message', FileMessage, pick, taken]);
}
