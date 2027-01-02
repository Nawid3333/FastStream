// @ts-check
// The listeners are registered by background.mjs: at its top level the event page wakes for them.
import {MessageTypes} from '../player/enums/MessageTypes.mjs';
import {PlayerModes} from '../player/enums/PlayerModes.mjs';
import {desiredHeight} from '../player/utils/PageQualityPick.mjs';
import {SHORT_S} from '../player/utils/StreamPick.mjs';
import {BackgroundUtils} from './BackgroundUtils.mjs';
import {isSamePage} from './EpisodePage.mjs';
import {MpvBackend} from './MpvBackend.mjs';
import {hlsPackage} from './MpvHlsPackage.mjs';
import {offerMenu, pickInMpv} from './MpvMenuQuality.mjs';
import {
  MaxTitleChars,
  WindowAskMs,
  WindowBusyMs,
  WindowBusyPollMs,
  WindowQuestions,
  answerOffer,
  endOffer,
  offerStream,
  offerText,
  readWindow,
} from './MpvOffer.mjs';
import {awaitMenuChoice, menuChoiceFor, onPageMenuFile, pageMenuSwitching} from './PageMenuQuality.mjs';
import {isMpvContentType, streamTitle} from './MpvTarget.mjs';
import {websiteOf} from './MpvSite.mjs';
import {MpvWindows} from './MpvWindows.mjs';
import {UrlMatchList} from './UrlMatchList.mjs';
import {youTubeVideo} from './YouTubeVideo.mjs';
import {AutoEnableList, CaptionScrapeWaitMs, HlsQualitiesWaitMs, Lengths, Logging, Options, PageSubtitles, SourceLengthWaitMs, Tabs, VpnMirror, askFrame, closeReopenedTab, ensureOptions, hlsPackageIo, hlsQualityChoice, isSentStream, isTabOpen, newestOfLongest, notifySeriesEnd, openPlayersWithSources, pageQualityChoice, pauseTabMedia, saveOption, scrapeCaptionsTags, sendPageMediaHold, startPagePlayers, subtitlesOfVideo, tabHasPlayer, tabTitle, takeScrapedCaptions, userTurnedOff} from './background.mjs';

/** @typedef {import('./TabTracker.mjs').TabHolder} TabHolder */
/** @typedef {import('./MpvMenuQuality.mjs').MpvQuality} MpvQuality */
/** @typedef {import('./TabTracker.mjs').FrameHolder} FrameHolder */
/** @typedef {import('./TabTracker.mjs').TrackedSource} TrackedSource */
/** @typedef {import('./background.mjs').TabExtras} TabExtras */
/** @typedef {import('./background.mjs').Continuation} Continuation */
/** @typedef {import('./background.mjs').MpvHandOff} MpvHandOff */

export const MpvAllowlist = new UrlMatchList();

export const Mpv = new MpvBackend();

// A play whose stream is not detected yet takes the next one within MpvPlayPendingMs; the same video within MpvPlayRepeatMs is the player repeating itself.
export const MpvPlayPendingMs = 15000;

export const MpvPlayRepeatMs = 10000;

// A play-triggered fetch lands within a few hundred ms.
export const MpvPlayKnownAfterMs = 1000;

const PackingWantedCheckMs = 250;

// The <track> elements a page added while the hand-off waited: asked again of the frames that answered.
const CaptionRescrapeWaitMs = 250;

/**
 * Movie is the fallback: an untagged site still gets `movie`, not mpv's folder-name guess.
 * @param {?string} [explicit]
 * @param {string} [url]
 * @return {string}
 */
export function resolveMpvContentType(explicit, url) {
  if (isMpvContentType(explicit)) {
    return explicit;
  }
  return MpvAllowlist.getContentType(url) || 'movie';
}

/**
 * An active in-page player comes down with a reload; isMpv is set first, so the re-detected source goes to mpv.
 * @param {TabHolder & TabExtras} tab
 * @param {boolean} [onPlay]
 * @return {Promise<void>}
 */
export async function startMpv(tab, onPlay = false) {
  tab.isOn = true;
  tab.isMpv = true;
  tab.mpvOnPlay = onPlay;
  // The user's own MPV, not a list's start: it stays for the tab on this website.
  tab.regexMatched = false;
  tab.mpvSite = websiteOf(tab.url);
  tab.mpvTurnedOff = false;
  tab.mpvError = null;
  tab.mpvHostOutdated = false;
  tab.mpvDecoder = null;
  BackgroundUtils.updateTabIcon(tab);

  if (await tabHasPlayer(tab)) {
    tab.resetForReload();
    chrome.tabs.reload(tab.tabId, () => BackgroundUtils.checkMessageError('reload', true)); // closed meanwhile: no unhandled error
  } else if (onPlay || youTubeVideo(tab.url)) {
    // A fresh start: the same video may go to mpv again.
    tab.mpvSentUrls.clear();
    tab.mpvLastPlaySend = null;
    tab.mpvPlayPendingUntil = 0;
    tab.mpvPlayedVideo = null;
    tab.mpvPlayChecking = null;
    chrome.tabs.sendMessage(tab.tabId, {
      type: MessageTypes.MPV_REPORT_PLAYING,
      // A YouTube video page has one video, which the user asked for: also an autoplayed or paused one.
      any: !!youTubeVideo(tab.url),
    }, () => {
      // A blank tab, or a page without the content script, is normal here.
      BackgroundUtils.checkMessageError('mpv_report_playing');
    });
  } else {
    openMpvWithSources(tab);
  }
}

/**
 * @param {TabHolder} tab
 * @return {Promise<void>}
 */
export async function stopMpv(tab) {
  tab.isOn = false;
  tab.isMpv = false;
  tab.mpvOnPlay = false;
  userTurnedOff(tab);
  BackgroundUtils.updateTabIcon(tab);

  if (await tabHasPlayer(tab)) {
    tab.resetForReload();
    chrome.tabs.reload(tab.tabId, () => BackgroundUtils.checkMessageError('reload', true)); // closed meanwhile: no unhandled error
  }
}

/** MPV mode off is the switch for the whole mpv integration: a tab still in MPV went on handing streams to mpv. */
export function leaveMpvWhenOff() {
  if (Options.mpvMode) {
    return;
  }
  for (const tab of Tabs.tabs.values()) {
    if (!tab.isMpv) {
      continue;
    }
    tab.isMpv = false;
    tab.mpvOnPlay = false;
    tab.isOn = tab.isOn && !!tab.url && AutoEnableList.matches(tab.url);
    BackgroundUtils.updateTabIcon(tab, true);
    Tabs.saveTabState(tab);
  }
}

/**
 * MPV on or off for the tab on its website, listed or not (armed on a blank tab); only a video the user starts goes to mpv.
 * @param {chrome.tabs.Tab} tabobj
 */
export async function onToggleMpv(tabobj) {
  await ensureOptions();

  if (!Options.mpvMode) {
    return;
  }

  const hasPerms = await BackgroundUtils.checkPermissions();
  if (!hasPerms) {
    chrome.tabs.create({
      url: chrome.runtime.getURL('perms.html'),
    }).catch((e) => console.error('Opening the permissions page failed', e));
    return;
  }

  const tab = Tabs.getTabOrCreate(/** @type {number} */ (tabobj.id));
  if (tabobj.url) {
    tab.url = tabobj.url;
  }

  if (tab.url && BackgroundUtils.isUrlPlayerUrl(tab.url)) {
    return;
  }

  if (tab.isOn && tab.isMpv) {
    await stopMpv(tab);
  } else {
    await startMpv(tab, true);
  }

  Tabs.saveTabState(tab);
}

/**
 * The user's own MPV only, and for its website (keepMpvOnItsSite): the MPV Allowlist decides a new tab by its address.
 * Only a video the user starts there goes to mpv: most pop-ups are ads. Firefox names no opener for a pop-up window.
 * @param {TabHolder & TabExtras} openerTab
 * @param {number} tabId
 */
export function inheritMpv(openerTab, tabId) {
  // isMpv only with isOn: every switch to Off clears both.
  if (!Options.mpvMode || !openerTab.isMpv || openerTab.regexMatched) {
    return;
  }
  const tab = Tabs.getTabOrCreate(tabId);
  tab.isOn = true;
  tab.isMpv = true;
  tab.mpvOnPlay = true;
  tab.mpvSite = openerTab.mpvSite;
  BackgroundUtils.updateTabIcon(tab);
  Tabs.saveTabState(tab);
}

/**
 * Read beside the hand-off's other waits; what the page added meanwhile is read when they are done. A frame
 * that does not tell its subtitles within CaptionScrapeWaitMs keeps those it had.
 * @param {TabHolder} tab
 * @return {() => Promise<Array<{label: string, srt: string}>>} The subtitles once the hand-off goes.
 */
export function pageSubtitlesForMpv(tab) {
  const silent = new Set();
  // What toSrt made of each; at the end only of those the page still has.
  const made = new Map();
  const toSrt = () => PageSubtitles.toSrt([...tab.getFrames()].flatMap((frame) => subtitlesOfVideo(frame)), made);
  /**
   * @param {FrameHolder} frame
   * @param {number} waitMs
   * @return {Promise<void>}
   */
  const scrape = async (frame, waitMs) => {
    let timer;
    const subs = await Promise.race([
      scrapeCaptionsTags(frame, {waitMs}),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
      }),
    ]);
    clearTimeout(timer);
    if (subs === null) silent.add(frame);
    takeScrapedCaptions(frame, subs);
  };
  const early = Promise.all([...tab.getFrames()].map((frame) => scrape(frame, CaptionScrapeWaitMs))).then(toSrt).catch((e) => {
    console.error('Reading the subtitles of the page for mpv failed', e);
    return [];
  });
  return async () => {
    const tracks = await early;
    try {
      await Promise.all([...tab.getFrames()].filter((frame) => !silent.has(frame))
          .map((frame) => scrape(frame, CaptionRescrapeWaitMs)));
      return await toSrt();
    } catch (e) {
      console.error('Reading the subtitles the page added for mpv failed', e);
      return tracks;
    }
  };
}

/**
 * Not when the user turned MPV off since the stream went: the page they went back to plays on.
 * @param {TabHolder} tab
 * @param {{focus?: string, foreground?: string, reused?: boolean}} result
 */
export function pauseAfterHandOff(tab, result) {
  if (Logging) {
    console.log('[MPV] mpv window: reused', result.reused === true, 'focus', result.focus, 'foreground', result.foreground);
  }
  if (tab.isOn && tab.isMpv) {
    pauseTabMedia(tab.tabId);
  }
}

/**
 * A file only its page loads: the tab goes over to FastStream's own player, which loads it through the page and says why.
 * @param {TabHolder} tab
 * @param {MpvHandOff} result
 * @return {boolean}
 */
export function playHereInstead(tab, result) {
  if (!('pageOnly' in result) || !result.pageOnly) {
    return false;
  }
  if (!tab.isOn || !tab.isMpv) {
    return true;
  }
  if (Logging) console.log('[MPV] FastStream plays it instead, in tab', tab.tabId);
  tab.isMpv = false;
  tab.mpvOnPlay = false;
  tab.mpvError = null;
  tab.mpvPlayPendingUntil = 0;
  tab.mpvPlayedVideo = null;
  tab.mpvPlayChecking = null;
  // The MPV key's next play of the same video is no repeat to drop (sendPlayedToMpv).
  tab.mpvLastPlaySend = null;
  tab.mpvStandInPage = tab.mpvPage;
  tab.playerNotice = 'player_mpv_page_only';
  BackgroundUtils.updateTabIcon(tab);
  Tabs.saveTabState(tab);
  openPlayersWithSources(tab).catch((e) => console.error('Opening the player in place of mpv failed', e));
  return true;
}

/**
 * The episode was not sent, its window gone: the tab's next page is an ordinary hand-off.
 * @param {TabHolder} tab
 */
function endEpisodeWait(tab) {
  tab.mpvNextEpisodeUntil = 0;
  if (tab.continuationOptions?.mpvNext) tab.continuationOptions = null;
}

/**
 * The next episode's page turned out to be one the tab is not in MPV on (MpvSite.mjs): its stream goes nowhere, and mpv
 * says so now, not a minute later that the page brought none.
 * @param {TabHolder} tab
 */
export function endEpisodeOutsideMpv(tab) {
  if (tab.isMpv) {
    return;
  }
  endEpisodeWait(tab);
  for (const state of mpvWindows.all()) {
    if (state.tabId !== tab.tabId || !state.stalled) continue;
    clearTimeout(state.stalled);
    state.stalled = null;
    notifyEpisodeUnavailable(state, state.awaited);
  }
}

/**
 * Once per page (tab.mpvAutoOpened); the toolbar's MPV and a start by address share the latch.
 * @param {TabHolder} tab
 * @param {string} url
 * @param {*} headers
 */
export function autoOpenInMpv(tab, url, headers) {
  // Reached after awaits (options, a stream's length): a tab closed meanwhile sends nothing.
  if (!isTabOpen(tab)) {
    return;
  }
  tab.mpvAutoOpened = true;
  Tabs.saveTabState(tab);
  // MPV autoplay's next episode goes to the window it came from, never to another: a closed one's autoplay ended.
  const episode = tab.mpvNextEpisodeUntil > Date.now();
  const window = episode ? tab.mpvEpisodeWindow : '';
  if (window && mpvWindows.hasQuit(window)) {
    if (Logging) console.log('[MPV autoplay] not sent, its mpv window was closed:', url);
    endEpisodeWait(tab);
    return;
  }
  // It stays where it is there, in front or behind; what the user picked in the tab meanwhile raises it.
  const staying = episode && (isEpisodesPage(tab) || isLookedAt(tab).then((looked) => !looked));
  const page = tab.mpvPage;
  const wanted = handOffStillWanted(tab);
  const mpvOn = mpvStillOn(tab);
  if (Logging) console.log('[MPV] forwarding detected stream to mpv:', url);
  Promise.all([tabTitle(tab.tabId), staying]).then(([title, stays]) =>
    openInMpv(tab.tabId, url, tab, headers, resolveMpvContentType(null, tab.url), tab.url, title,
        {wanted, mpvOn, ...(episode ? {episode} : {}), ...(stays ? {raise: false} : {}), ...(window ? {window} : {})})).then((result) => {
    if (Logging) console.log('[MPV] forward result:', url, JSON.stringify(result));
    // Declined in mpv: the latch stays, so the page's next streams do not ask again.
    if (!isHandOffPage(tab, page) || 'dropped' in result || 'declined' in result || playHereInstead(tab, result)) {
      return;
    }
    if (window && 'closed' in result && result.closed) {
      if (Logging) console.log('[MPV autoplay] not sent, its mpv window closed meanwhile:', url);
      endEpisodeWait(tab);
      return;
    }
    setMpvError(tab, result);
    // The relay tells the new stream's decoder as mpv loads it (watchMpvFor).
    setMpvDecoder(tab, null);
    if (result.ok) {
      pauseAfterHandOff(tab, result);
    } else if (!('drm' in result)) {
      // The host never launched mpv: the next stream may try. Not after a copy-protected video's: its next would be a piece or an ad.
      tab.mpvAutoOpened = false;
      Tabs.saveTabState(tab);
    }
  }).catch((e) => {
    console.error('Handing the stream to mpv failed', e);
    if (isHandOffPage(tab, page)) {
      setMpvError(tab, {ok: false, error: String(e)});
    }
  });
}

/**
 * Picked once the lengths are read: a hoster's player may load an ad first. Only streams detected since the episode was asked for.
 * @param {TabHolder} tab
 */
export async function pickNextEpisodeForMpv(tab) {
  const pick = {};
  tab.mpvNextPick = pick;
  clearTimeout(tab.mpvNextPickTimer);
  // Only while the episode is still waited for: another tab's stream may have taken the mpv window.
  const open = () => tab.mpvNextEpisodeUntil > Date.now();
  if (!open()) {
    return;
  }
  const page = tab.mpvPage;
  const since = tab.mpvNextEpisodeUntil - MpvNextEpisodeWaitMs;
  const fresh = () => tabSources(tab).filter((source) => !(source.time < since));
  await Lengths.settle(fresh, SourceLengthWaitMs);
  if (tab.mpvNextPick !== pick || !open() || !isTabOpen(tab) || !isHandOffPage(tab, page) || tab.mpvAutoOpened ||
      !tab.isOn || !tab.isMpv || !Options.mpvMode) {
    return;
  }
  const source = newestOfLongest(fresh());
  if (!source) {
    return;
  }
  const length = Lengths.lengthOf(source.url);
  const left = tab.mpvNextEpisodeUntil - Date.now();
  if (typeof length === 'number' && length > 0 && length < SHORT_S && left > MpvNextPickGraceMs) {
    if (Logging) console.log('[MPV autoplay] a short stream, waiting for a longer one:', source.url, length);
    tab.mpvNextPickTimer = setTimeout(() => {
      if (tab.mpvNextPick === pick) pickNextEpisodeForMpv(tab);
    }, left - MpvNextPickGraceMs);
    return;
  }
  autoOpenInMpv(tab, source.url, source.headers);
}

/**
 * @param {TabHolder} tab
 * @return {Array<TrackedSource>}
 */
export function tabSources(tab) {
  const seen = new Set();
  /** @type {Array<TrackedSource>} */
  const sources = [];
  for (const frame of tab.getFrames()) {
    for (const source of frame.getSources()) {
      if (!seen.has(source.url)) {
        seen.add(source.url);
        sources.push(source);
      }
    }
  }
  return sources;
}

// MPV autoplay over the host's watch, which also keeps the event page loaded (docs/notes/mpv.md).
/**
 * page: what the page asked is to the episode asked about (episode-links.js, pageOfEpisode).
 * @typedef {{tabId: number, next: ?string, previous: ?string, seriesEnd: boolean,
 *   cookieStoreId: ?string, page?: 'same'|'other'|'unknown'}} EpisodeLinksOfTab
 */
/**
 * A stream queued in an mpv window (mpv-config's queue): followed as the window's own once mpv plays it.
 * page and links: the page it was sent from, and that page's episodes (null until read). send: openStream's arguments
 * after the address, to send it once more to a window of its own (openQueuedInWindow).
 * path: what mpv's queue has for it, its target or its playlist file: the same video sent from two pages is two there.
 * @typedef {{tabId: number, url: string, qualities: ?MpvQuality[], local: ?string, path: ?string, page: string,
 *   links: ?EpisodeLinksOfTab, send: Array<*>}} QueuedStream
 */
/**
 * One mpv window's: window is the helper's id for it ('' for the one on its own pipe); tabId is NoTab once the tab's
 * stream went to another window; usedAt when it last got a stream; offer the one up in it (MpvOffer.mjs); placing and
 * inLine the streams placed there one after another (placementTurn), and how many of them are not through; queued the
 * streams sent to its queue, oldest first; mpvQueued how many wait in mpv-config's queue, as mpv last said; heldEnd
 * whether the end of the window's stream was left to that queue (resumeHeldEnd); page the address of the page its
 * stream came from, and links that page's episodes: mpv's episode, whatever the tab shows since; opened the tab opened
 * for the episode after (or before) it, until its stream goes to mpv (left: the tab that stayed on another page); stalled
 * the wait for the next episode's stream, and awaited what mpv calls it; taken counts the streams that took the window.
 * @typedef {{window: string, tabId: number, url: string, qualities: ?MpvQuality[], local: ?string,
 *   usedAt: number, offer: ?import('./MpvOffer.mjs').PendingOffer, placing: Promise<void>, inLine: number, queued: Array<QueuedStream>,
 *   mpvQueued: number, heldEnd: boolean, alive: boolean, going: boolean, countdown: ?ReturnType<typeof setTimeout>, countdownAsks: number,
 *   stalled: ?ReturnType<typeof setTimeout>, awaited: string,
 *   links: ?EpisodeLinksOfTab, closedTab: ?{links: EpisodeLinksOfTab, windowId: number, windowClosing: boolean},
 *   opened: ?{tabId: number, url: string, direction: 'next'|'previous', left: ?number, title: string}, taken: number,
 *   page: string, watcher: ?import('./MpvRelayWatch.mjs').MpvWatcher}} MpvWatch
 */
/** @type {MpvWindows<MpvWatch>} */
export const mpvWindows = new MpvWindows();

const NoTab = -1;

export const MpvNextEpisodeWaitMs = 60000;

/**
 * What a hand-off says of itself while it waits. wanted: its page is still there and its MPV on. mpvOn: only that MPV
 * was not turned off: a stream mpv asks about, or that waits for its question, is not lost with its page. whileAsked:
 * runs as it begins to wait (the player's button: pausePlayerWhileAsked).
 * @typedef {{wanted?: () => boolean, mpvOn?: () => boolean, whileAsked?: () => void}} HandOffState
 */
/**
 * A stream that waits for its window or its question. page, title and visit: the page it was sent from, and the tab's
 * count of pages then. over: the same video came again and waits in its place. offered: the window that asks about it.
 * @typedef {{tabId: number|undefined, url: string, page: string, title: *, visit: number|undefined, over: boolean,
 *   offered: ?MpvWatch}} WaitingStream
 */
/** @type {Set<WaitingStream>} */
const waitingStreams = new Set();
// The streams that find no window wait here, one at a time: the first starts mpv, and the next finds its window.
const NoWindow = {placing: Promise.resolve(), inLine: 0};

/**
 * Where a stream goes while FastStream follows mpv windows: to the tab's own window, else the one that got
 * the last stream. One idle or at its end takes it; one that plays asks first (MpvOffer.mjs), and the page waits paused.
 * One stream at a time, in the order they came, also while mpv starts for the first: each gets its own question.
 * @param {number|undefined} tabId
 * @param {string} url
 * @param {Array<*>} rest - openInMpv's: the tab sent for (openStream's), headers, type, page, its title, extras.
 * @param {HandOffState} state
 * @param {{page: string, visit: number|undefined}} from - The page it was sent from.
 * @return {Promise<{extras?: {window?: string, newWindow?: boolean, queue?: boolean}, asked?: boolean,
 *   declined?: boolean, dropped?: boolean, release?: () => void}>} release: the caller's once its stream went, or did
 *   not. queue: it goes behind what that window plays. asked: the user said where, whatever became of the page.
 */
export async function placeStream(tabId, url, rest, state, from) {
  const sentFrom = rest[0];
  if (!Mpv.singleInstance || sentFrom?.mpvSentUrls?.has(url) || sentFrom?.mpvSending?.has(url)) {
    return {};
  }
  /** @type {WaitingStream} */
  const stream = {tabId, url, ...from, title: rest[4], over: false, offered: null};
  takePlaceOfEarlier(stream);
  waitingStreams.add(stream);
  let paused = false;
  const pauseOnce = () => {
    if (paused) return;
    paused = true;
    const tab = tabOf(tabId);
    if (tab && tab.isOn && tab.isMpv && state.wanted?.() !== false) pauseTabMedia(tab.tabId);
    state.whileAsked?.();
  };
  const isOver = () => stream.over || state.mpvOn?.() === false;
  try {
    for (;;) {
      const target = mpvWindows.targetFor(tabOf(tabId)?.mpvWindow);
      const line = target?.alive && target.watcher ? target : NoWindow;
      if (line.inLine > 0) pauseOnce();
      const release = await placementTurn(line);
      let placed = null;
      try {
        // The wait may have been long: MPV turned off meanwhile sends nothing, whatever the window.
        if (isOver()) {
          placed = {dropped: true};
        } else if (line !== NoWindow) {
          const window = /** @type {MpvWatch} */ (line);
          placed = window.alive && mpvWindows.has(window) ? await askWindow(window, stream, rest, state, pauseOnce, isOver) : null;
        } else if (!mpvWindows.targetFor(tabOf(tabId)?.mpvWindow) && !await followPlayingMpv()) {
          // None to ask: this one starts mpv, unless its page went.
          placed = state.wanted?.() === false || isOver() ? {dropped: true} : {};
        }
      } catch (e) {
        release();
        throw e;
      }
      if (placed) return {...placed, release};
      // The window it waited for closed, or the stream before opened one: placed anew.
      release();
    }
  } finally {
    waitingStreams.delete(stream);
  }
}

/** @param {number|undefined} tabId */
function tabOf(tabId) {
  return tabId !== undefined && tabId >= 0 ? Tabs.getTab(tabId) : undefined;
}

/**
 * The same video again, from a page loaded anew or one the tab came back to: asked about once, as the newest. Its
 * address often differs then (a token); a page that shows another title has another video, which waits like any other.
 * @param {WaitingStream} stream
 */
function takePlaceOfEarlier(stream) {
  for (const other of waitingStreams) {
    if (other.tabId !== stream.tabId) continue;
    const sameTitle = !other.title || !stream.title || other.title === stream.title;
    if (other.url === stream.url ||
      (!!other.page && other.page === stream.page && other.visit !== stream.visit && sameTitle)) {
      other.over = true;
      other.offered?.offer?.withdraw();
    }
  }
}

/**
 * Waits for the placements before this one.
 * @param {{placing: Promise<void>, inLine: number}} line - A window's (MpvWatch), or NoWindow.
 * @return {Promise<() => void>} Ends this one.
 */
function placementTurn(line) {
  const before = line.placing;
  line.inLine++;
  /** @type {() => void} */
  let release = () => {};
  /** @type {Promise<void>} */
  const done = new Promise((resolve) => {
    release = () => {
      line.inLine--;
      release = () => {};
      resolve();
    };
  });
  line.placing = before.then(() => done);
  return before.then(() => () => release());
}

/**
 * An mpv that plays on the helper's own pipe though no window is followed (Firefox or the add-on started anew, a link's
 * stream): followed from here on, without a tab. A stream sent there would replace what it plays unasked.
 * @return {Promise<boolean>} Whether there is one.
 */
async function followPlayingMpv() {
  const answers = await Mpv.askOnce(WindowQuestions.map((command) => [...command]));
  // One too busy to answer plays or opens something: followed too, and asked on there (readBusyWindow).
  const playing = answers && readWindow(answers);
  if ((answers && (!playing || playing.free)) || mpvWindows.get('')) return !!mpvWindows.get('');
  addMpvWatch(newMpvWatch('', NoTab, playing?.path || '', null, null));
  return true;
}

/**
 * What a window says of itself, asked on while its mpv starts or opens a file.
 * @param {MpvWatch} target
 * @param {() => boolean} isOver
 * @param {() => void} pauseOnce - The page waits from here on.
 * @return {Promise<ReturnType<typeof readWindow>>} null when it does not answer, or does not get to a file.
 */
async function readBusyWindow(target, isOver, pauseOnce) {
  const until = Date.now() + WindowBusyMs;
  for (;;) {
    const left = until - Date.now();
    if (left <= 0 || !target.watcher || !target.alive || isOver()) return null;
    const now = readWindow(await target.watcher.ask(WindowQuestions.map((command) => [...command]), left));
    if (now && !now.opening) return now;
    pauseOnce();
    await new Promise((resolve) => setTimeout(resolve, WindowBusyPollMs));
  }
}

/**
 * placeStream's question to its window.
 * @param {MpvWatch} target
 * @param {WaitingStream} stream
 * @param {Array<*>} rest
 * @param {HandOffState} state
 * @param {() => void} pauseOnce
 * @param {() => boolean} isOver
 * @return {Promise<?{extras?: {window?: string, newWindow?: boolean, queue?: boolean}, asked?: boolean,
 *   declined?: boolean, dropped?: boolean}>} null: the window went, the stream is placed anew.
 */
async function askWindow(target, stream, rest, state, pauseOnce, isOver) {
  const {url} = stream;
  /** @type {{extras?: {window: string}}} */
  const into = target.window ? {extras: {window: target.window}} : {};
  const now = await readBusyWindow(target, isOver, pauseOnce);
  if (isOver()) return {dropped: true};
  if (!target.alive) return null;
  // Nothing to ask about: the page must still be there. Without faststream-offer.lua (an older mpv setup) too.
  if (now && (now.free || !now.offers || isSentStream(now.path, url, rest[5]?.qualities || null))) {
    return state.wanted?.() === false ? {dropped: true} : into;
  }
  // An mpv that does not say what it does cannot ask, and may play: it keeps it.
  if (!now) return state.wanted?.() === false ? {dropped: true} : {extras: {newWindow: true}};
  const fresh = offerText(streamTitle({url, title: MpvBackend.sentTitle(rest[4])}), MaxTitleChars);
  const old = offerText(now.title || now.path, MaxTitleChars);
  const queued = now.queued;
  stream.offered = target;
  const asked = offerStream(target, /** @type {import('./MpvRelayWatch.mjs').MpvWatcher} */ (target.watcher), {
    hereTitle: chrome.i18n.getMessage('mpv_offer_here_title') || 'Play here',
    hereDetail: chrome.i18n.getMessage('mpv_offer_here_detail', [fresh, old]) || `${fresh}, in place of ${old}`,
    windowTitle: chrome.i18n.getMessage('mpv_offer_window_title') || 'Play in a new window',
    windowDetail: chrome.i18n.getMessage('mpv_offer_window_detail', [old]) || `${old} plays on`,
    // A window with mpv-config's queue: the stream can wait behind what plays.
    ...(queued === null ? {} : {
      queueTitle: chrome.i18n.getMessage('mpv_offer_queue_title') || 'Add to queue',
      queueDetail: queued > 0 ?
        chrome.i18n.getMessage('mpv_offer_queue_detail_more', [String(queued)]) ||
          `plays after the ${queued} in the queue` :
        chrome.i18n.getMessage('mpv_offer_queue_detail', [old]) || `plays after ${old}`,
    }),
  });
  Mpv.raise(target.window).catch((e) => console.warn('Raising the mpv window failed', e));
  // As after a hand-off: mpv has the user's eyes now, whatever the answer.
  pauseOnce();
  const choice = await asked;
  stream.offered = null;
  if (Logging) console.log('[MPV] mpv\'s answer to the offer:', choice, url);
  if (isOver()) return {dropped: true};
  if (choice === 'here') return {...into, asked: true};
  if (choice === 'queue' && queued !== null) return {extras: {...into.extras, queue: true}, asked: true};
  // A window of its own, raised and playing as any stream sent to MPV; the one asked plays on. Never minimized: an mpv
  // window minimized from its start has no size, so its Vulkan output cannot start and mpv quits before the stream.
  if (choice === 'window') return {extras: {newWindow: true}, asked: true};
  // none, its time over, or the window closed: nothing goes.
  return {declined: true};
}

/**
 * The player whose MPV button sent the stream pauses while mpv asks, as a page does: pauseTabMedia does not reach it.
 * @param {chrome.runtime.MessageSender} sender
 * @return {() => void}
 */
export function pausePlayerWhileAsked(sender) {
  return () => {
    const tabId = sender.tab?.id;
    if (typeof tabId !== 'number' || tabId < 0) return;
    try {
      chrome.tabs.sendMessage(tabId, {type: MessageTypes.MPV_ASKING}, {frameId: sender.frameId ?? 0}, () => {
        BackgroundUtils.checkMessageError('mpv_asking');
      });
    } catch (e) {
      if (Logging) console.log('[MPV] telling the player mpv asks failed:', e);
    }
  };
}

export const MpvNextPickGraceMs = 5000;

// A notice that is a sentence to read; notify.lua's own default is 2 s.
export const MpvNoticeSeconds = 6;

/** @return {number} */
export function autoplayCountdownSeconds() {
  const seconds = Number(Options.autoplayCountdown);
  return Number.isFinite(seconds) ? Math.min(30, Math.max(0, Math.round(seconds))) : 5;
}

/** @param {MpvWatch} state */
export function cancelMpvCountdown(state) {
  // A countdown still asking the page (startMpvCountdown) does not start either.
  state.countdownAsks++;
  if (state.countdown) {
    clearTimeout(state.countdown);
    state.countdown = null;
    // Its notice would otherwise stay up for the whole countdown.
    state.watcher?.hide();
  }
}

/** @param {?MpvWatch} state */
export function syncMpvAutoplay(state) {
  if (!state?.alive) return;
  if (!Options.mpvAutoplayNext) cancelMpvCountdown(state);
  // The seconds too: mpv-config's queue counts down as long before a queued stream.
  state.watcher?.state({autoplay: !!Options.mpvAutoplayNext, countdown: autoplayCountdownSeconds()});
}

/** Every window's switch shows the setting. */
export function syncAllMpvAutoplay() {
  for (const state of mpvWindows.all()) syncMpvAutoplay(state);
}

/**
 * Only mpv windows of the single-instance use: with a window per stream none is followed.
 * @param {TabHolder} tab
 * @param {string} url
 * @param {?MpvQuality[]} [qualities]
 * @param {?string} [local] - The playlist file mpv plays the stream from (a stream's playlists), its path in mpv.
 * @param {string} [window] - The helper's id of the window it plays in, '' for the one on its own pipe.
 * @param {{page: string, links: ?EpisodeLinksOfTab}} [from] - The page it was sent from, and its episodes where they
 *   were read already: the tab may show another by now. The tab's page by default.
 */
export function watchMpvFor(tab, url, qualities = null, local = null, window = '', from = {page: tab?.url || '', links: null}) {
  if (!tab || typeof tab.tabId !== 'number' || !isTabOpen(tab) || !Mpv.singleInstance) {
    return;
  }
  if (tab.continuationOptions?.mpvNext) {
    tab.continuationOptions = null;
  }
  tab.mpvNextEpisodeUntil = 0;
  const current = mpvWindows.get(window);
  // The tab's stream left another window: that one plays on, its end and keys no longer the tab's.
  for (const other of mpvWindows.all()) {
    if (other !== current && other.tabId === tab.tabId) letGoOfTab(other);
  }
  tabLeftWindow(current && current.tabId !== tab.tabId ? Tabs.getTab(current.tabId) : null, window);
  tab.mpvWindow = window;
  if (current?.alive) {
    current.usedAt = Date.now();
    current.heldEnd = false;
    if (current.stalled) clearTimeout(current.stalled);
    current.stalled = null;
    cancelMpvCountdown(current);
    current.tabId = tab.tabId;
    current.url = url;
    current.qualities = qualities;
    current.local = local;
    // The links of the tab's page before are not this one's.
    current.closedTab = null;
    current.taken++;
    followPage(current, tab, from);
    return;
  }
  const state = newMpvWatch(window, tab.tabId, url, qualities, local);
  addMpvWatch(state);
  followPage(state, tab, from);
}

/**
 * @param {string} window
 * @param {number} tabId - NoTab for a window no tab's stream plays in.
 * @param {string} url
 * @param {?MpvQuality[]} qualities
 * @param {?string} local
 * @return {MpvWatch}
 */
function newMpvWatch(window, tabId, url, qualities, local) {
  return {
    window,
    tabId,
    url,
    qualities,
    local,
    usedAt: Date.now(),
    offer: null,
    placing: Promise.resolve(),
    inLine: 0,
    queued: [],
    mpvQueued: 0,
    heldEnd: false,
    alive: true,
    going: false,
    countdown: null,
    countdownAsks: 0,
    stalled: null,
    awaited: '',
    links: null,
    closedTab: null,
    opened: null,
    taken: 0,
    page: '',
    watcher: null,
  };
}

/** @param {MpvWatch} state */
function addMpvWatch(state) {
  mpvWindows.add(state);
  state.watcher = Mpv.watch((event) => onMpvWatchEvent(state, event), state.window);
}

/**
 * @param {MpvWatch} state
 * @param {TabHolder} tab
 * @param {{page: string, links: ?EpisodeLinksOfTab}} from - watchMpvFor's.
 */
function followPage(state, tab, from) {
  state.links = from.links;
  state.opened = null;
  // Nobody takes a tab opened for the episode elsewhere: what its address became is still the episode's page.
  state.page = tab.mpvReopened && tab.url ? tab.url : from.page;
  rememberEpisodeLinks(state, tab);
}

/**
 * Another tab's stream took the window: that tab's episode no longer goes to mpv by itself.
 * @param {?TabHolder} before
 * @param {string} window
 */
function tabLeftWindow(before, window) {
  if (!before) return;
  before.mpvNextEpisodeUntil = 0;
  if (before.continuationOptions?.mpvNext) {
    before.continuationOptions = null;
  }
  if (before.mpvWindow === window) before.mpvWindow = null;
  closeReopenedTab(before);
}

// mpv-config puts a stream back into its queue when no answer came in 30 s; the send itself takes some of that.
const QueuedWindowWaitMs = 20000;

// More are not remembered: the oldest is followed as a stream without its tab.
const MaxQueuedStreams = 50;

/**
 * A stream that went to a window's queue (mpv-config's queue): the window follows it once mpv plays it (followQueued).
 * @param {string} window
 * @param {?TabHolder} tab
 * @param {string} url
 * @param {?MpvQuality[]} qualities
 * @param {?string} local
 * @param {?string} target - The address it was sent as.
 * @param {string} page - The page it was sent from.
 * @param {Array<*>} send - openStream's arguments after the address.
 */
export function noteQueued(window, tab, url, qualities, local, target, page, send) {
  const state = mpvWindows.get(window);
  if (!state?.alive) return;
  const tabId = tab && typeof tab.tabId === 'number' ? tab.tabId : NoTab;
  /** @type {QueuedStream} */
  const queued = {tabId, url, qualities, local, path: local ?? target, page, links: null, send};
  state.queued = [...state.queued.filter((item) => item.path !== queued.path), queued].slice(-MaxQueuedStreams);
  // Read now: the tab can be on another page once mpv gets to it.
  if (tab && isTabOpen(tab)) {
    const shown = tab.mpvPage;
    const from = isSamePage(page, tab.url) ? undefined : page;
    readEpisodeLinks(tab, from).then((links) => {
      if (tab.mpvPage === shown && (!from || links.page === 'same')) queued.links = links;
    }).catch((e) => console.error('Reading a queued episode\'s page failed', e));
  }
}

/**
 * The queued stream mpv plays now, if path is one.
 * @param {MpvWatch} state
 * @param {*} path
 * @return {QueuedStream|undefined}
 */
function queuedAt(state, path) {
  const exact = state.queued.find((item) => item.path !== null && path === item.path);
  // Another address of what plays already, a quality picked in mpv: not the same video waiting from another page.
  if (exact || isSentStream(path, state.url, state.qualities)) return exact;
  return state.queued.find((item) => isSentStream(path, item.url, item.qualities));
}

/**
 * mpv got to a queued stream: the window is its tab's now, for its episodes, autoplay and source, as after a send. A
 * tab gone meanwhile leaves the window playing it without a page, as a tab that left it.
 * @param {MpvWatch} state
 * @param {QueuedStream} item
 */
function followQueued(state, item) {
  state.queued = state.queued.filter((other) => other !== item);
  cancelMpvCountdown(state);
  const tab = Tabs.getTab(item.tabId);
  if (tab && isTabOpen(tab)) {
    watchMpvFor(tab, item.url, item.qualities, item.local, state.window, {page: item.page, links: item.links});
    return;
  }
  playsWithoutTab(state.window, item);
}

/**
 * The window plays a stream whose tab is closed: no tab's episodes, autoplay or keys are its any more. A new window is
 * followed too: it is the one used last, which the next stream asks.
 * @param {string} window
 * @param {{url: string, qualities: ?MpvQuality[], local: ?string}} item
 */
function playsWithoutTab(window, item) {
  const state = mpvWindows.get(window);
  if (!state?.alive) {
    if (Mpv.singleInstance) addMpvWatch(newMpvWatch(window, NoTab, item.url, item.qualities, item.local));
    return;
  }
  tabLeftWindow(Tabs.getTab(state.tabId), state.window);
  letGoOfTab(state);
  state.usedAt = Date.now();
  state.heldEnd = false;
  state.url = item.url;
  state.qualities = item.qualities;
  state.local = item.local;
}

/**
 * mpv-config's queue: "Play in a new window" on a waiting stream. It left the queue already, and comes back there unless
 * the answer is ok; what the window asked plays, plays on.
 * @param {MpvWatch} state
 * @param {string} token - The question's.
 * @param {string} path - The stream as mpv's queue has it.
 * @return {Promise<void>}
 */
async function openQueuedInWindow(state, token, path) {
  const until = Date.now() + QueuedWindowWaitMs;
  // As it was sent only: the same video from another page has other headers and another title.
  const item = state.queued.find((waiting) => waiting.path === null ? isSentStream(path, waiting.url, waiting.qualities) :
    waiting.path === path);
  let ok = false;
  try {
    if (item) {
      const [, headers, type, pageUrl, title, extras] = item.send;
      // Behind another send for too long: mpv has it back in its queue by then.
      const result = await Mpv.openStream(item.url, null, headers, type, pageUrl, title, {...(extras || {}), newWindow: true},
          () => Date.now() < until);
      ok = result.ok;
      if (result.ok) {
        state.queued = state.queued.filter((other) => other !== item);
        const tab = Tabs.getTab(item.tabId);
        if (typeof result.window === 'string') {
          const local = typeof result.local === 'string' ? result.local : null;
          if (tab && isTabOpen(tab)) {
            watchMpvFor(tab, item.url, item.qualities, local, result.window, {page: item.page, links: item.links});
          } else {
            playsWithoutTab(result.window, {url: item.url, qualities: item.qualities, local});
          }
        }
      }
    }
  } catch (e) {
    console.error('A queued stream did not get a window of its own', e);
  }
  state.watcher?.command(['script-message', 'faststream-queue-window-done', token, ok ? 'ok' : 'failed']);
}

/**
 * mpv-config's queue emptied while mpv may still stand at the end autoplay left to it (the user cleared it, its stream
 * could not load): autoplay counts down after all, as with no queue. mpv is asked where it stands, since the queue also
 * empties as its last stream starts.
 * @param {MpvWatch} state
 * @return {Promise<void>}
 */
async function resumeHeldEnd(state) {
  state.heldEnd = false;
  if (!state.watcher || !Options.mpvAutoplayNext) return;
  const replies = await state.watcher.ask([['get_property', 'path'], ['get_property', 'eof-reached']], WindowAskMs);
  const value = (/** @type {number} */ i) => replies?.[i]?.error === 'success' ? replies[i].data : undefined;
  const path = value(0);
  if (value(1) !== true || !state.alive || state.mpvQueued > 0 || state.countdown) return;
  if (isSentStream(path, state.url, state.qualities) || (state.local !== null && path === state.local)) {
    startMpvCountdown(state);
  }
}

/**
 * The window plays on what a page the tab has left sent: its end and keys say the episode is unavailable.
 * @param {MpvWatch} state
 */
function letGoOfTab(state) {
  if (state.stalled) clearTimeout(state.stalled);
  state.stalled = null;
  cancelMpvCountdown(state);
  state.tabId = NoTab;
  state.links = null;
  state.closedTab = null;
  state.opened = null;
}

export const EpisodeLinksAgainMs = 10000;

/**
 * A page that lists its episodes only a while after its stream is read once more. Of a page at another address than
 * mpv's episode, only where it says that it shows that one (a hoster in the path): its links are the episode's then.
 * @param {MpvWatch} state
 * @param {TabHolder} tab
 * @return {Promise<void>}
 */
export async function rememberEpisodeLinks(state, tab) {
  const page = tab.mpvPage;
  const stillThePage = () => state.alive && mpvWindows.has(state) && state.tabId === tab.tabId && isTabOpen(tab) &&
    tab.mpvPage === page;
  const from = onWatchedPage(state, tab) ? undefined : state.page;
  let links = await readEpisodeLinks(tab, from);
  if (!stillThePage() || (from && links.page !== 'same')) return;
  state.links = links;
  if (!links.next && !links.seriesEnd) {
    await new Promise((resolve) => setTimeout(resolve, EpisodeLinksAgainMs));
    if (!stillThePage()) return;
    links = await readEpisodeLinks(tab, from);
    if (!stillThePage() || (from && links.page !== 'same')) return;
    state.links = links;
  }
  if (tab.mpvReopened) {
    closeReopenedTab(tab);
  }
}

/**
 * Top frame only: a hoster's or an ad's frame links would open in the tab's container.
 * @param {TabHolder} tab
 * @param {string} [from] - The address of an episode to go on from, on a page that may show another by now.
 * @return {Promise<EpisodeLinksOfTab>}
 */
export async function readEpisodeLinks(tab, from) {
  /** @type {EpisodeLinksOfTab} */
  const links = {tabId: tab.tabId, next: null, previous: null, seriesEnd: false, cookieStoreId: null};
  const answer = await askFrame(tab.tabId, {type: MessageTypes.EPISODE_LINKS, ...(from ? {from} : {})}, {frameId: 0},
      'episode_links', MpvPagePollMs);
  const address = (/** @type {*} */ value) => typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;
  if (answer && typeof answer === 'object' && !answer.error) {
    links.next = answer.hasNext === true ? address(answer.next) : null;
    links.seriesEnd = answer.hasNext !== true && answer.seriesEnd === true;
    links.previous = address(answer.previous);
    if (from) links.page = answer.page;
  }
  // Its container, for the same cookies and login; the default and private stores go by the window.
  const store = await chrome.tabs.get(tab.tabId).then((info) => info?.cookieStoreId || null, () => null);
  links.cookieStoreId = store && store !== 'firefox-default' && store !== 'firefox-private' ? store : null;
  return links;
}

/**
 * @param {number} tabId
 * @param {{windowId: number, isWindowClosing: boolean}} removed
 */
export function noteMpvTabClosed(tabId, removed) {
  for (const state of mpvWindows.all()) {
    if (!state.alive || state.tabId !== tabId || state.links?.tabId !== tabId) continue;
    state.closedTab = {links: state.links, windowId: removed.windowId, windowClosing: !!removed.isWindowClosing};
    if (Logging) console.log('[MPV autoplay] its tab was closed; the episodes go on in a new one:', state.links);
  }
}

/**
 * @param {MpvWatch} state
 * @param {import('./MpvBackend.mjs').MpvWatchEvent} event
 */
export function onMpvWatchEvent(state, event) {
  if (event.type === 'closed') {
    state.alive = false;
    cancelMpvCountdown(state);
    if (state.stalled) clearTimeout(state.stalled);
    state.stalled = null;
    endOffer(state, 'closed');
    if (mpvWindows.has(state)) {
      // Only these say mpv quit; the helper going (or refusing) ends the watch while mpv may play on.
      mpvWindows.remove(state, event.reason === 'mpv closed' || event.reason === 'no mpv');
      for (const other of Tabs.tabs.values()) {
        if (other.mpvWindow === state.window) other.mpvWindow = null;
      }
    }
    // mpv is gone: the page's next play is the user's, not the player repeating itself.
    const tab = event.reason === 'mpv closed' || event.reason === 'no mpv' ? Tabs.getTab(state.tabId) : null;
    if (tab?.mpvLastPlaySend) {
      tab.mpvLastPlaySend = null;
      Tabs.saveTabState(tab);
    }
    if (tab) closeReopenedTab(tab);
    if (Logging) console.log('[MPV autoplay] the watch ended:', event.reason);
    return;
  }
  if (event.type === 'watching') {
    syncMpvAutoplay(state);
  } else if (event.type === 'decoder') {
    const tab = Tabs.getTab(state.tabId);
    if (tab) setMpvDecoder(tab, event.decoder);
  } else if (event.type === 'ended') {
    if (Options.mpvAutoplayNext && (isSentStream(event.path, state.url, state.qualities) ||
        (state.local !== null && event.path === state.local))) {
      startMpvCountdown(state);
    }
  } else if (event.type === 'path' && queuedAt(state, event.path)) {
    followQueued(state, /** @type {QueuedStream} */ (queuedAt(state, event.path)));
  } else if (event.type === 'path') {
    // The user opened another file in this mpv during the countdown: the next episode would replace it.
    if (!isSentStream(event.path, state.url, state.qualities) && !(state.local !== null && event.path === state.local)) {
      cancelMpvCountdown(state);
      state.heldEnd = false;
    }
  } else if (event.type === 'request' && (event.action === 'next' || event.action === 'previous')) {
    // A key or a button: now, whatever the countdown says.
    cancelMpvCountdown(state);
    goToEpisode(state, event.action);
  } else if (event.type === 'choice') {
    answerOffer(state, event.id, event.choice);
  } else if (event.type === 'quality') {
    pickInMpv(state, event.pick, {
      release: Options.mpvPausePage ? (frame) => {
        if (isTabOpen(frame.tab)) sendPageMediaHold(frame.tab);
      } : null,
      text: (key, label) => chrome.i18n.getMessage(key, [label]) || label,
    }).catch((e) => console.error('A quality picked in mpv failed', e));
  } else if (event.type === 'queue-window') {
    openQueuedInWindow(state, event.token, event.path);
  } else if (event.type === 'queued') {
    const before = state.mpvQueued;
    state.mpvQueued = event.count;
    if (event.count > 0 && state.countdown) {
      // Queued during the countdown (a file from Explorer): the queue goes first.
      cancelMpvCountdown(state);
      state.heldEnd = true;
    } else if (event.count === 0 && before > 0 && state.heldEnd) {
      resumeHeldEnd(state);
    }
  } else if (event.type === 'request' && event.action === 'autoplay') {
    toggleMpvAutoplay(state);
  } else if (event.type === 'request' && event.action === 'pause') {
    // Space at an end stops this countdown and keeps autoplay on for the next end.
    const counting = !!state.countdown;
    cancelMpvCountdown(state);
    if (counting) {
      state.watcher?.notify(chrome.i18n.getMessage('mpv_autoplay_title') || 'Autoplay',
          chrome.i18n.getMessage('mpv_autoplay_stopped') || 'stopped (n: next episode)');
    }
  }
}

export const MpvPagePollMs = 1000;

/** A frame that never answered kept state.going set, and every later key returned at it. */
export const MpvPageNavigateMs = 5000;

/**
 * Top frame first; the first frame that knows decides (a hoster's links are other videos).
 * @param {TabHolder} tab
 * @return {Promise<?string>}
 */
export async function nextEpisodeInPage(tab) {
  const frameIds = tab.frames ? Array.from(tab.frames.keys()).sort((a, b) => a - b) : [];
  for (const frameId of frameIds) {
    // No answer is "cannot tell": a silent frame costs a second, not the countdown.
    const answer = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), MpvPagePollMs);
      chrome.tabs.sendMessage(tab.tabId, {type: MessageTypes.PLAYLIST_POLL}, {frameId}, (response) => {
        void chrome.runtime.lastError;
        clearTimeout(timer);
        resolve(response);
      });
    });
    if (answer && typeof answer === 'object') {
      if (answer.next === true) return 'next';
      if (answer.seriesEnd === true) return 'series_end';
    }
  }
  return null;
}

/**
 * The page is asked first: at the series' last episode nothing is counted down.
 * @param {MpvWatch} state
 * @return {Promise<void>}
 */
export async function startMpvCountdown(state) {
  if (state.countdown) return;
  // What waits in mpv-config's queue plays first, after a countdown of its own: autoplay is not asked. The queue's last
  // one's end counts down here again, and this end too if the queue is emptied while mpv stands at it (resumeHeldEnd).
  if (state.mpvQueued > 0) {
    state.heldEnd = true;
    return;
  }
  const seconds = autoplayCountdownSeconds();
  // A window the tab's stream left counts down to nothing: goToEpisode says so at once.
  if (seconds === 0 || state.tabId === NoTab) {
    goToEpisode(state, 'next');
    return;
  }
  // A key, the switch, mpv closing or another end while the page is asked wins over this one.
  const ask = ++state.countdownAsks;
  const tab = Tabs.getTab(state.tabId);
  // A closed tab's page, or one the tab has left, said it at the hand-off: what the tab shows now is not asked for its next.
  const left = tab ? await episodeLeft(state, tab, 'next') : {links: state.closedTab?.links};
  const page = tab && !left && tab.isOn && tab.isMpv ? await nextEpisodeInPage(tab) :
    left?.links?.seriesEnd ? 'series_end' : null;
  if (ask !== state.countdownAsks || state.countdown || !state.alive || !Options.mpvAutoplayNext) return;
  if (state.mpvQueued > 0) {
    state.heldEnd = true;
    return;
  }
  if (page === 'series_end') {
    notifySeriesEnd(state);
    return;
  }
  state.watcher?.notify(chrome.i18n.getMessage('mpv_autoplay_title') || 'Autoplay',
      chrome.i18n.getMessage('mpv_autoplay_countdown', [String(seconds)]) ||
      `next episode in ${seconds} s (n: now, Space: stop)`, seconds);
  state.countdown = setTimeout(() => {
    state.countdown = null;
    if (state.alive && Options.mpvAutoplayNext) goToEpisode(state, 'next');
  }, seconds * 1000);
}

/**
 * @param {MpvWatch} state
 * @return {Promise<void>}
 */
export function toggleMpvAutoplay(state) {
  // One after the other: two quick presses read the same setting before either was saved.
  mpvAutoplayToggles = mpvAutoplayToggles.then(async () => {
    const on = !Options.mpvAutoplayNext;
    try {
      await saveOption('mpvAutoplayNext', on);
    } catch (e) {
      console.error('Saving MPV autoplay failed', e);
      return;
    }
    // One setting: every window's switch shows it.
    syncAllMpvAutoplay();
    state.watcher?.notify(chrome.i18n.getMessage('mpv_autoplay_title') || 'Autoplay',
        chrome.i18n.getMessage(on ? 'mpv_autoplay_on' : 'mpv_autoplay_off') || (on ? 'on' : 'off'));
  });
  return mpvAutoplayToggles;
}

export let mpvAutoplayToggles = Promise.resolve();

/**
 * The episode after (or before) mpv's, not after the one the tab may show by now.
 * @param {MpvWatch} state
 * @param {'next'|'previous'} direction
 */
export async function goToEpisode(state, direction) {
  const title = chrome.i18n.getMessage(direction === 'next' ? 'player_next_video_label' : 'player_previous_video_label') ||
    (direction === 'next' ? 'Next video' : 'Previous video');
  const tab = Tabs.getTab(state.tabId);
  if (!tab && state.closedTab) {
    return goToEpisodeInNewTab(state, direction, title);
  }
  // An end and a key at the same moment would click the page's link twice, a skipped episode.
  if (state.going) {
    return;
  }
  if (tab && isOpenedFor(state, tab, direction)) {
    if (!(tab.mpvNextEpisodeUntil > Date.now())) return playEpisodeShown(state, tab, title);
    // On its way: the wait goes on, not anew, or a stream that came already would no longer count.
    notifyEpisodeLoading(state, title);
    return;
  }
  if (tab && !onWatchedPage(state, tab)) {
    const taken = state.taken;
    state.going = true;
    const left = await episodeLeft(state, tab, direction).finally(() => {
      state.going = false;
    });
    if (state.tabId !== tab.tabId || !state.alive || state.taken !== taken) return;
    if (!isTabOpen(tab)) {
      if (state.closedTab) return goToEpisodeInNewTab(state, direction, title);
      notifyEpisodeUnavailable(state, title);
      return;
    }
    if (left) return goToEpisodeFromPageLeft(state, tab, direction, title, left.links);
  }
  if (!tab || !tab.isOn || !tab.isMpv) {
    notifyEpisodeUnavailable(state, title);
    return;
  }
  state.going = true;
  const frameIds = Array.from(tab.frames.keys()).sort((a, b) => a - b);
  let clicked = false;
  let seriesEnd = false;
  try {
    for (const frameId of frameIds) {
      const answer = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), MpvPageNavigateMs);
        chrome.tabs.sendMessage(tab.tabId, {type: MessageTypes.PLAYLIST_NAVIGATION, direction}, {frameId}, (response) => {
          void chrome.runtime.lastError;
          clearTimeout(timer);
          resolve(response);
        });
      });
      // No other frame is asked: this one may still click.
      if (answer === 'timeout') break;
      if (answer === 'clicked') {
        clicked = true;
        break;
      }
      if (answer === 'series_end') {
        seriesEnd = true;
        break;
      }
    }
  } finally {
    state.going = false;
  }
  // Another tab's stream took mpv while the page was asked: what this page did no longer counts.
  if (state.tabId !== tab.tabId || !state.alive) {
    return;
  }
  if (seriesEnd) {
    notifySeriesEnd(state);
    return;
  }
  if (!clicked) {
    state.watcher?.notify(title, chrome.i18n.getMessage('mpv_episode_none') || 'none found on the page',
        MpvNoticeSeconds);
    return;
  }
  if (Logging) console.log('[MPV autoplay] went on:', direction, tab.tabId);
  // The page clicked the link it named at the hand-off; a button's address is not known.
  awaitEpisodeStream(state, tab, title, state.links?.[direction] || null);
}

/**
 * @param {MpvWatch} state
 * @param {string} title
 */
export function notifyEpisodeUnavailable(state, title) {
  state.watcher?.notify(title, chrome.i18n.getMessage('mpv_episode_unavailable') ||
    'its tab is closed, or not in MPV mode', MpvNoticeSeconds);
}

/**
 * @param {MpvWatch} state
 * @param {string} title
 */
function notifyEpisodeLoading(state, title) {
  state.watcher?.notify(title, chrome.i18n.getMessage('mpv_episode_loading') || 'loading in mpv', MpvNoticeSeconds);
}

/**
 * The episode opens in a tab not shown, in the closed one's window and container; Firefox loads its stream there.
 * @param {MpvWatch} state
 * @param {'next'|'previous'} direction
 * @param {string} title
 * @param {?TabHolder} [left] - The tab, still open, that shows another page than mpv's episode by now.
 * @return {Promise<void>}
 */
export async function goToEpisodeInNewTab(state, direction, title, left = null) {
  const closed = state.closedTab;
  if (!closed) return;
  const url = direction === 'next' ? closed.links.next : closed.links.previous;
  if (!url) {
    if (direction === 'next' && closed.links.seriesEnd) {
      notifySeriesEnd(state);
    } else {
      notifyEpisodeUnavailable(state, title);
    }
    return;
  }
  // Its window went with it, or MPV mode was switched off since.
  if (closed.windowClosing || !Options.mpvMode) {
    notifyEpisodeUnavailable(state, title);
    return;
  }
  // An end and a key at the same moment would open the episode twice.
  if (state.going) {
    return;
  }
  state.going = true;
  /** @type {?chrome.tabs.Tab} */
  let created = null;
  try {
    created = await chrome.tabs.create({
      url,
      active: false,
      windowId: closed.windowId,
      ...(closed.links.cookieStoreId ? {cookieStoreId: closed.links.cookieStoreId} : {}),
    });
  } catch (e) {
    console.error('Opening the next episode\'s tab failed', e);
  } finally {
    state.going = false;
  }
  if (!created || typeof created.id !== 'number') {
    notifyEpisodeUnavailable(state, title);
    return;
  }
  // mpv closed, or another tab's stream took it, while the tab was made.
  if (!state.alive || !mpvWindows.has(state) || state.closedTab !== closed) {
    chrome.tabs.remove(created.id).catch(() => {});
    return;
  }
  if (!Options.mpvMode || (left && turnedOffHere(state, left))) {
    chrome.tabs.remove(created.id).catch(() => {});
    notifyEpisodeUnavailable(state, title);
    return;
  }
  // One opened before that brought no stream.
  closeReopenedTab(Tabs.getTab(state.tabId));
  // mpv's episode, and its links, stay the ones to go on from until the new page's stream went to mpv (followPage).
  state.links = {...closed.links, tabId: created.id};
  state.closedTab = null;
  state.tabId = created.id;
  state.opened = {tabId: created.id, url, direction, left: left ? left.tabId : null, title};
  // MPV, as the closed tab was: matched by the allowlist, its own start would send the page's first stream too.
  const tab = Tabs.getTabOrCreate(created.id);
  tab.isOn = true;
  tab.isMpv = true;
  tab.mpvOnPlay = false;
  tab.mpvMatched = MpvAllowlist.matches(url);
  tab.regexMatched = tab.mpvMatched;
  tab.mpvReopened = true;
  BackgroundUtils.updateTabIcon(tab);
  if (Logging) console.log('[MPV autoplay] went on in a new tab:', direction, created.id, url);
  awaitEpisodeStream(state, tab, title, url);
  // Its frames may have come before the continuation did (FRAME_ADDED starts this too).
  startPagePlayers(tab);
}

/**
 * @param {string|undefined} url
 * @return {string}
 */
function siteOf(url) {
  try {
    return new URL(String(url)).hostname;
  } catch (e) {
    return '';
  }
}

/**
 * Whether the tab still shows the page mpv's stream came from, as far as its address tells.
 * @param {MpvWatch} state
 * @param {TabHolder} tab
 * @return {boolean}
 */
function onWatchedPage(state, tab) {
  return !siteOf(state.page) || isSamePage(state.page, tab.url);
}

/**
 * Whether the tab was opened for this episode, and shows it, but brought no stream yet.
 * @param {MpvWatch} state
 * @param {TabHolder} tab
 * @param {'next'|'previous'} direction
 * @return {boolean}
 */
function isOpenedFor(state, tab, direction) {
  const opened = state.opened;
  return opened?.tabId === tab.tabId && opened.direction === direction && tab.isOn && tab.isMpv &&
    (!tab.url || isSamePage(opened.url, tab.url));
}

/**
 * Whether the user switched MPV off in the tab, on the site of mpv's episode (an Off on another site is about that one).
 * @param {MpvWatch} state
 * @param {TabHolder} tab
 * @return {boolean}
 */
function turnedOffHere(state, tab) {
  return tab.mpvTurnedOff && siteOf(state.page) === siteOf(tab.url);
}

/**
 * MPV was switched off in the tab mpv's episode came from while a tab opened for the next one still loads: that one goes.
 * @param {TabHolder} tab
 */
export function dropOpenedEpisode(tab) {
  for (const state of mpvWindows.all()) {
    const opened = state.opened;
    if (!opened || opened.left !== tab.tabId || !turnedOffHere(state, tab)) continue;
    const loading = Tabs.getTab(opened.tabId);
    state.opened = null;
    state.tabId = tab.tabId;
    if (state.links) state.links = {...state.links, tabId: tab.tabId};
    if (state.stalled) clearTimeout(state.stalled);
    state.stalled = null;
    if (loading) {
      loading.isOn = false;
      loading.isMpv = false;
      // Left open where the user looks at it.
      BackgroundUtils.updateTabIcon(loading);
      tabLeftWindow(loading, state.window);
    }
    notifyEpisodeUnavailable(state, opened.title);
  }
}

/**
 * What to go on from where the tab shows another page than mpv's episode: the links kept at the hand-off, else what
 * this page tells about mpv's episode. Null where its own next (or previous) is the one: it shows mpv's episode under
 * another address, or nothing tells the two apart and no link was kept.
 * @param {MpvWatch} state
 * @param {TabHolder} tab
 * @param {'next'|'previous'} direction
 * @return {Promise<?{links: ?EpisodeLinksOfTab}>}
 */
async function episodeLeft(state, tab, direction) {
  if (onWatchedPage(state, tab)) return null;
  const kept = state.links;
  if (siteOf(state.page) !== siteOf(tab.url)) return {links: kept};
  // As on the episode's own page, nothing goes on; also where it was switched off while the page was asked.
  if (turnedOffHere(state, tab)) return null;
  const page = tab.mpvPage;
  const told = await readEpisodeLinks(tab, state.page);
  // The user went on meanwhile: what the page before said is not this one's.
  if (isTabOpen(tab) && tab.mpvPage !== page) return episodeLeft(state, tab, direction);
  if (told.page === 'same' || turnedOffHere(state, tab)) return null;
  if (kept && (kept[direction] || (direction === 'next' && kept.seriesEnd))) return {links: kept};
  return told.page === 'other' ? {links: told} : null;
}

/**
 * The tab itself where it shows the episode wanted already, else a tab not shown: the user's page stays.
 * @param {MpvWatch} state
 * @param {TabHolder} tab
 * @param {'next'|'previous'} direction
 * @param {string} title
 * @param {?EpisodeLinksOfTab} links
 * @return {Promise<void>}
 */
async function goToEpisodeFromPageLeft(state, tab, direction, title, links) {
  if (!links) {
    notifyEpisodeUnavailable(state, title);
    return;
  }
  const url = links[direction];
  if (url && isSamePage(url, tab.url) && tab.isOn && tab.isMpv) {
    return playEpisodeShown(state, tab, title);
  }
  if (!url && !(direction === 'next' && links.seriesEnd) && siteOf(state.page) === siteOf(tab.url)) {
    state.watcher?.notify(title, chrome.i18n.getMessage('mpv_episode_none') || 'none found on the page',
        MpvNoticeSeconds);
    return;
  }
  // An end and a key at the same moment would each open the episode.
  if (state.going) {
    return;
  }
  state.going = true;
  const taken = state.taken;
  /** @type {number|undefined} */
  let windowId;
  try {
    windowId = (await chrome.tabs.get(tab.tabId)).windowId;
  } catch (e) {
    // Closed meanwhile: noteMpvTabClosed keeps its links, and the next end goes on from them.
  } finally {
    state.going = false;
  }
  // Another stream took the window meanwhile, also one of this tab: the episode is no longer after what mpv plays.
  if (!state.alive || !mpvWindows.has(state) || state.tabId !== tab.tabId || state.taken !== taken) return;
  if (typeof windowId !== 'number' || turnedOffHere(state, tab)) {
    notifyEpisodeUnavailable(state, title);
    return;
  }
  state.closedTab = {links, windowId, windowClosing: false};
  await goToEpisodeInNewTab(state, direction, title, tab);
  // Not taken (no link that way, MPV off): the tab is still there, and not closed.
  if (state.closedTab?.links === links) state.closedTab = null;
}

/**
 * The tab shows the episode mpv needs: its stream goes, and a page whose player brought none (or only an ad's) is
 * loaded again to start it.
 * @param {MpvWatch} state
 * @param {TabHolder} tab
 * @param {string} title
 * @return {Promise<void>}
 */
async function playEpisodeShown(state, tab, title) {
  // An offer of this page's stream, declined or not answered, had set it.
  tab.mpvAutoOpened = false;
  tab.mpvSentUrls.clear();
  awaitEpisodeStream(state, tab, title, tab.url || null);
  const page = tab.mpvPage;
  const ofPage = () => tabSources(tab).filter((source) => !(source.time < tab.mpvPageAt));
  await Lengths.settle(ofPage, SourceLengthWaitMs);
  // Left meanwhile, or a stream that came just now went.
  if (!isTabOpen(tab) || tab.mpvPage !== page || tab.mpvAutoOpened || !(tab.mpvNextEpisodeUntil > Date.now()) ||
      state.tabId !== tab.tabId || !state.alive || !tab.isOn || !tab.isMpv || !Options.mpvMode) {
    return;
  }
  const source = newestOfLongest(ofPage());
  const length = source ? Lengths.lengthOf(source.url) : null;
  if (source && !(typeof length === 'number' && length > 0 && length < SHORT_S)) {
    autoOpenInMpv(tab, source.url, source.headers);
    return;
  }
  if (Logging) console.log('[MPV autoplay] the tab shows the episode, loaded again for its stream:', tab.tabId);
  chrome.tabs.reload(tab.tabId);
}

/**
 * Whether the tab shows the page mpv's end or key asked for, not one the user went to while its stream was waited for.
 * @param {TabHolder} tab
 * @return {boolean}
 */
function isEpisodesPage(tab) {
  const asked = tab.mpvEpisodeAsked;
  if (!asked) return false;
  // A button's address is not known: the first page after its click is taken for the episode's.
  return asked.url ? isSamePage(asked.url, tab.url) : tab.mpvPage <= asked.page + 1;
}

/**
 * Whether the user has the tab in front of them: with mpv in front, no Firefox window is focused.
 * @param {TabHolder} tab
 * @return {Promise<boolean>}
 */
async function isLookedAt(tab) {
  try {
    const {active, windowId} = await chrome.tabs.get(tab.tabId);
    return active && !!(await chrome.windows.get(windowId)).focused;
  } catch (e) {
    // Closed meanwhile.
    return false;
  }
}

/**
 * The site sent the page mpv's end or key asked for, or the one in a tab opened for an episode, on to another address.
 * @param {TabHolder} tab
 * @param {{type?: string, url: string, redirectUrl?: string}} details - webRequest.onBeforeRedirect's.
 */
export function noteEpisodeRedirect(tab, details) {
  if (details.type !== 'main_frame' || !details.redirectUrl) return;
  const opened = mpvWindows.all().map((state) => state.opened).filter((episode) => episode?.tabId === tab.tabId);
  for (const episode of [tab.mpvEpisodeAsked, ...opened]) {
    if (episode?.url && isSamePage(episode.url, details.url)) episode.url = details.redirectUrl;
  }
}

/**
 * @param {MpvWatch} state
 * @param {TabHolder} tab
 * @param {string} title
 * @param {?string} url - The episode's page (null: a button's, not known). mpv's window stays where it is for its stream.
 */
export function awaitEpisodeStream(state, tab, title, url) {
  tab.continuationOptions = {autoPlay: true, mpvNext: true};
  tab.mpvNextEpisodeUntil = Date.now() + MpvNextEpisodeWaitMs;
  tab.mpvEpisodeWindow = state.window;
  tab.mpvEpisodeAsked = {url, page: tab.mpvPage};
  // Not for a tab closed meanwhile: its state would go back into storage.
  if (isTabOpen(tab)) Tabs.saveTabState(tab);
  notifyEpisodeLoading(state, title);
  // The page had its minute and brought no stream: mpv says so.
  if (state.stalled) clearTimeout(state.stalled);
  state.awaited = title;
  state.stalled = setTimeout(() => {
    state.stalled = null;
    if (!state.alive || !mpvWindows.has(state) || state.tabId !== tab.tabId) return;
    state.watcher?.notify(title, chrome.i18n.getMessage('mpv_episode_nostream') ||
      'the page brought no stream within a minute; open it in the browser to see why', MpvNoticeSeconds);
  }, MpvNextEpisodeWaitMs);
}

/**
 * A fresh mpv answers seconds after the send: an answer for the page before must not touch the next.
 * @param {TabHolder} tab
 * @param {number} page
 * @return {boolean}
 */
export function isHandOffPage(tab, page) {
  return isTabOpen(tab) && tab.mpvPage === page;
}

/**
 * pushState counts a new mpvPage, not a new document.
 * @param {TabHolder} tab
 * @return {() => boolean}
 */
function handOffStillWanted(tab) {
  const page = tab.mpvPage;
  const document = tab.getFrame(0)?.documentKey;
  return () => isTabOpen(tab) && tab.isOn && tab.isMpv && !!Options.mpvMode &&
    (tab.mpvPage === page || (!!document && tab.getFrame(0)?.documentKey === document));
}

/**
 * Whether MPV was not turned off since: a page the tab left, or a closed tab, turned nothing off.
 * @param {TabHolder} tab
 * @return {() => boolean}
 */
function mpvStillOn(tab) {
  const page = tab.mpvPage;
  return () => !!Options.mpvMode && (!isHandOffPage(tab, page) || (tab.isOn && tab.isMpv));
}

/**
 * A send refused for an outdated helper shows its own tooltip, with what to run (updateTabIcon).
 * @param {TabHolder} tab
 * @param {{ok: boolean, error?: string, noHost?: boolean, hostOutdated?: boolean}} result
 */
export function setMpvError(tab, result) {
  if (!isTabOpen(tab)) {
    return;
  }
  /** @type {?string} */
  let error = null;
  if (!result.ok) {
    error = result.noHost || !result.error ?
      chrome.i18n.getMessage('player_mpv_no_host') || 'the FastStream mpv helper did not answer - is it installed?' :
      result.error;
  }
  const hostOutdated = result.hostOutdated === true;
  if (tab.mpvError !== error || tab.mpvHostOutdated !== hostOutdated) {
    tab.mpvError = error;
    tab.mpvHostOutdated = hostOutdated;
    BackgroundUtils.updateTabIcon(tab);
    Tabs.saveTabState(tab);
  }
}

/**
 * @param {TabHolder} tab
 * @param {?import('./MpvBackend.mjs').MpvDecoder} decoder
 */
export function setMpvDecoder(tab, decoder) {
  // The tab is often closed by then: the stream plays in mpv.
  if (!isTabOpen(tab) || JSON.stringify(tab.mpvDecoder ?? null) === JSON.stringify(decoder)) {
    return;
  }
  tab.mpvDecoder = decoder;
  BackgroundUtils.updateTabIcon(tab);
  Tabs.saveTabState(tab);
}

/** @type {WeakSet<Object>} */
const PlaySendsUnanswered = new WeakSet();

/**
 * Whether a play is of the video last sent: its file, or the one the page's menu switched it to for the send.
 * @param {?{url: string, also?: string[]}} last
 * @param {{url: string, requestedUrl?: string}} source
 * @return {boolean}
 */
function isLastSend(last, source) {
  if (!last) return false;
  const files = [last.url, ...(Array.isArray(last.also) ? last.also : [])];
  return files.includes(source.url) || (!!source.requestedUrl && files.includes(source.requestedUrl));
}

/**
 * The same video within MpvPlayRepeatMs is the player repeating itself. No tab for openStream: its dedupe would swallow a later deliberate play.
 * @param {TabHolder} tab
 * @param {{url: string, headers: *, requestedUrl?: string}} source
 * @param {?{time?: number, duration?: ?number}} [video]
 * @param {string} [pageUrl] - The page mpv names and resumes it by; a YouTube video's own address.
 */
export function sendPlayedToMpv(tab, source, video = null, pageUrl = tab.url) {
  // As autoOpenInMpv: a tab closed while its stream was looked for sends nothing.
  if (!isTabOpen(tab)) {
    return;
  }
  // The page's menu switching for a send: the file it plays then may be that send's (isLastSend).
  const switching = pageMenuSwitching(tab);
  if (switching) {
    switching.then(() => sendPlayedToMpv(tab, source, video, pageUrl)).catch((e) => console.error(e));
    return;
  }
  const now = Date.now();
  const last = tab.mpvLastPlaySend;
  // Also while unanswered: mpv may ask for up to 19 s (MpvOffer.mjs).
  if (last && isLastSend(last, source) && (now - last.time < MpvPlayRepeatMs || PlaySendsUnanswered.has(last))) {
    // Unanswered yet: its answer pauses the page if mpv has it, and a failure leaves it playing.
    if (!PlaySendsUnanswered.has(last)) {
      pauseTabMedia(tab.tabId);
    }
    return;
  }

  /** @type {{url: string, time: number, also?: string[]}} */
  const sent = {url: source.url, time: now};
  tab.mpvLastPlaySend = sent;
  PlaySendsUnanswered.add(sent);
  Tabs.saveTabState(tab);
  const page = tab.mpvPage;
  const wanted = handOffStillWanted(tab);
  const mpvOn = mpvStillOn(tab);
  // Only a video of a known length, past its first seconds.
  const time = video?.time;
  const startTime = Number.isFinite(video?.duration) && typeof time === 'number' && time > 5 ? time : undefined;
  tabTitle(tab.tabId).then((title) =>
    openInMpv(tab.tabId, source.url, null, source.headers, resolveMpvContentType(null, pageUrl), pageUrl, title,
        {startTime, wanted, mpvOn, onPageSwitch: (/** @type {string} */ file) => {
          sent.also = [...(sent.also || []), file];
          if (tab.mpvLastPlaySend === sent) Tabs.saveTabState(tab);
        }})).then((result) => {
    PlaySendsUnanswered.delete(sent);
    if (Logging) console.log('[MPV] user play result:', source.url, JSON.stringify(result));
    if ('dropped' in result && tab.mpvLastPlaySend === sent && isTabOpen(tab)) {
      tab.mpvLastPlaySend = null;
      Tabs.saveTabState(tab);
    }
    // Declined in mpv: mpvLastPlaySend stays, from the answer on, so the page player's own repeated play does not
    // ask again.
    if ('declined' in result && tab.mpvLastPlaySend === sent && isTabOpen(tab)) {
      sent.time = Date.now();
      Tabs.saveTabState(tab);
    }
    if (!isHandOffPage(tab, page) || 'dropped' in result || 'declined' in result || playHereInstead(tab, result)) {
      return;
    }
    setMpvError(tab, result);
    // The relay tells the new stream's decoder as mpv loads it (watchMpvFor).
    setMpvDecoder(tab, null);
    if (result.ok) {
      pauseAfterHandOff(tab, result);
    } else if (tab.mpvLastPlaySend && tab.mpvLastPlaySend.url === source.url) {
      // The host never launched mpv: the next play may try. A copy-protected video's too.
      tab.mpvLastPlaySend = null;
      Tabs.saveTabState(tab);
    }
  }).catch((e) => {
    PlaySendsUnanswered.delete(sent);
    console.error('Handing the played video to mpv failed', e);
    if (isHandOffPage(tab, page)) {
      setMpvError(tab, {ok: false, error: String(e)});
    }
  });
}

/**
 * One source only: mpv opens a window per send. The longest; of ties the newest, which the page just started.
 * @param {TabHolder} tab
 * @return {boolean}
 */
export function openMpvWithSources(tab) {
  if (!Options.mpvMode) {
    return false;
  }

  // An explicit start: forget what was sent, or openStream's dedupe swallows a re-entry.
  tab.mpvSentUrls.clear();

  const source = newestOfLongest(tabSources(tab));
  if (!source) {
    return false;
  }

  // The allowlist's own hand-off, latch and answer included.
  autoOpenInMpv(tab, source.url, source.headers);
  return true;
}

/**
 * Not through Firefox VPN: mpv asks from the user's address, and a site tying its stream to the VPN's refuses it.
 * @param {number|undefined} tabId
 * @param {string} url
 * @param {...*} rest
 * @return {Promise<MpvHandOff>}
 */
export async function openInMpv(tabId, url, ...rest) {
  const given = rest.slice();
  // The tab can go on to another page while mpv starts: its episodes are not this stream's.
  const sentFrom = (tabId !== undefined && Tabs.getTab(tabId)?.url) || '';
  const visit = tabOf(tabId)?.mpvPage;
  // Qualities only the page player's menu knows: the choice made at the file's detection, else asked now, beside the
  // waits below.
  const menu = tabId !== undefined && tabId >= 0 && !(rest[5] && 'qualities' in rest[5]) ?
    menuChoiceFor(Tabs.getTab(tabId), url, desiredHeight(Options.defaultQuality)) : null;
  if (menu && typeof rest[5]?.onPageSwitch === 'function') onPageMenuFile(menu, rest[5].onPageSwitch);
  let incognito = rest[5]?.private;
  if (incognito === undefined && tabId !== undefined && tabId >= 0) {
    try {
      incognito = !!(await chrome.tabs.get(tabId))?.incognito;
    } catch (e) {
      // The tab went: both kinds of window count.
    }
  }
  // VPN is known by the detected stream's host: a quality file taken in its place may be on another host.
  const detected = url;
  // The page's subtitles go with its stream; the player's button sends its own. Read beside the other waits. Not for a
  // YouTube video: mpv's yt-dlp brings its subtitles, and the page, busy loading, answered seconds later.
  const subtitlesTab = tabId !== undefined && tabId >= 0 && !(rest[5] && 'subtitles' in rest[5]) && !youTubeVideo(url) ?
    Tabs.getTab(tabId) : null;
  const pageSubtitles = subtitlesTab ? pageSubtitlesForMpv(subtitlesTab) : async () => [];
  // A file only its page gives (servesWebPage): told by its length read's first answer.
  const file = tabId !== undefined && tabId >= 0 && Tabs.getTab(tabId) ?
    tabSources(Tabs.getTab(tabId)).find((source) => source.url === detected &&
      (source.mode === PlayerModes.ACCELERATED_MP4 || source.mode === PlayerModes.DIRECT)) : null;
  if (file) {
    Lengths.probe(file);
  }
  const webPage = Lengths.servesWebPage(detected, HlsQualitiesWaitMs);
  // The page's qualities: mpv gets the one the quality setting asks for, and the list; not for the player's button.
  if (tabId !== undefined && tabId >= 0 && !(rest[5] && 'qualities' in rest[5])) {
    const choice = await pageQualityChoice(Tabs.getTab(tabId), url);
    const switched = !choice && menu ? await awaitMenuChoice(menu) : null;
    if (choice) {
      if (Logging && choice.url !== url) console.log('[MPV] the page\'s best quality instead:', choice.url);
      url = choice.url;
      rest[5] = {...(rest[5] || {}), qualities: choice.list};
    } else if (menu && switched) {
      if (Logging && switched.url !== url) console.log('[MPV] the page player\'s menu quality instead:', switched.url);
      url = switched.url;
      rest[5] = {...(rest[5] || {}), qualities: offerMenu(menu.frame, url, switched.qualities, menu)};
    }
  }
  // An HLS stream: its master's quality for the setting, and the list; not for the player's button.
  if (!(rest[5] && 'qualities' in rest[5])) {
    const choice = await hlsQualityChoice(tabId !== undefined && tabId >= 0 ? Tabs.getTab(tabId) : null, url);
    if (choice) {
      if (Logging && choice.url !== url) console.log('[MPV] the HLS stream\'s best quality instead:', choice.url);
      url = choice.url;
      if (choice.list) rest[5] = {...(rest[5] || {}), qualities: choice.list};
    }
  }
  // Copy-protected: mpv has no key system, and its window stayed black.
  const tracked = tabId !== undefined && tabId >= 0 && Tabs.getTab(tabId) ?
    tabSources(Tabs.getTab(tabId)).find((source) => source.url === detected) : null;
  // An HLS stream mpv cannot open from its address alone: its playlists go with every address whole
  // (MpvHlsPackage.mjs), read meanwhile and stopped when the stream does not go or its page or MPV went.
  const stopPacking = new AbortController();
  const stillWanted = rest[5]?.wanted;
  const packing = tracked && tracked.mode === PlayerModes.ACCELERATED_HLS ?
    Promise.resolve().then(() => {
      const watching = stillWanted ? setInterval(() => {
        if (!stillWanted()) stopPacking.abort();
      }, PackingWantedCheckMs) : undefined;
      return hlsPackage({url, keyFrom: detected, typed: tracked.typed === true, io: hlsPackageIo(detected, rest[1]), signal: stopPacking.signal})
          .finally(() => clearInterval(watching));
    }).catch((e) => {
      console.error('Reading the playlists of an HLS stream for mpv failed', e);
      return null;
    }) : Promise.resolve(null);
  if (tracked && (tracked.mode === PlayerModes.ACCELERATED_HLS || tracked.mode === PlayerModes.ACCELERATED_DASH)) {
    await Lengths.settle(() => [tracked], HlsQualitiesWaitMs);
  }
  if (Lengths.isProtected(detected) || Lengths.isProtected(url)) {
    if (Logging) console.log('[MPV] not handed off, copy-protected:', url);
    stopPacking.abort();
    return {
      ok: false,
      drm: true,
      error: chrome.i18n.getMessage('player_mpv_drm') ||
        'This video is copy-protected (DRM), and mpv cannot play it: the site\'s own player keeps it.',
    };
  }
  // Answered with a web page from anywhere but its page: FastStream's player loads it through the page (playHereInstead).
  if (await webPage || (url !== detected && await Lengths.servesWebPage(url, 0))) {
    if (Logging) console.log('[MPV] not handed off, only its page loads it:', url);
    stopPacking.abort();
    return {
      ok: false,
      pageOnly: true,
      error: chrome.i18n.getMessage('player_mpv_page_only') ||
        'This video loads only through its page, and mpv cannot open it: FastStream plays it here.',
    };
  }
  if (VpnMirror.throughBrowserVpn(detected, incognito, tabId) || VpnMirror.throughBrowserVpn(url, incognito, tabId)) {
    if (Logging) console.log('[MPV] not handed off, Firefox VPN carries it:', url);
    stopPacking.abort();
    return Promise.resolve({
      ok: false,
      vpn: true,
      error: chrome.i18n.getMessage('player_mpv_vpn') ||
        'Firefox VPN carries this video, and mpv cannot use it. Turn Firefox VPN off for this site and reload the page.',
    });
  }
  const pack = await packing;
  if (pack) {
    if (Logging) console.log('[MPV] its playlists go along:', pack.files.map((file) => file.name));
    // Its quality list's addresses lack the key the files are given here.
    rest[5] = {...(rest[5] || {}), hls: pack, qualities: undefined};
  }
  const tabHolder = rest[0];
  if (subtitlesTab && !tabHolder?.mpvSentUrls?.has(url)) {
    const subtitles = await pageSubtitles();
    if (subtitles.length > 0) {
      if (Logging) console.log('[MPV] subtitles of the page go along:', subtitles.map((s) => s.label));
      rest[5] = {...(rest[5] || {}), subtitles};
    }
  }
  if (incognito !== false) {
    // A private window's, or perhaps one: mpv keeps no resume position (fs-private).
    rest[5] = {...(rest[5] || {}), private: true};
  }
  const wanted = rest[5]?.wanted;
  const episode = rest[5]?.episode === true;
  /** @type {HandOffState} */
  const state = {wanted, mpvOn: rest[5]?.mpvOn, whileAsked: rest[5]?.whileAsked};
  if (rest[5]) {
    // What only this hand-off reads: not part of the stream.
    rest[5] = {...rest[5]};
    for (const name of ['wanted', 'mpvOn', 'episode', 'whileAsked', 'onPageSwitch']) delete rest[5][name];
  }
  // The waits above take seconds on a slow CDN.
  if (wanted && !wanted()) {
    if (Logging) console.log('[MPV] not handed off, its page or MPV went meanwhile:', url);
    return {ok: false, dropped: true};
  }
  const placed = episode ? {} : await placeStream(tabId, url, rest, state, {page: sentFrom, visit});
  try {
    if (placed.dropped) {
      if (Logging) console.log('[MPV] not handed off, its page or MPV went while it waited, or it came again:', url);
      return {ok: false, dropped: true};
    }
    if (placed.declined) {
      if (Logging) console.log('[MPV] not handed off, declined in mpv:', url);
      return {ok: false, declined: true};
    }
    // The stream as it is, for a window of its own later on (openQueuedInWindow).
    const send = Array.from({length: 6}, (_, i) => i === 0 ? null : rest[i]);
    if (placed.extras) rest[5] = {...(rest[5] || {}), ...placed.extras};
    // The tab's list of what it sent is another page's by now.
    if (rest[0] && !isHandOffPage(rest[0], /** @type {number} */ (visit))) rest[0] = null;
    // Its turn may come after another send: asked again then (MpvBackend.sendStream).
    const args = Array.from({length: 6}, (_, i) => rest[i]);
    const stillWanted = placed.asked ? state.mpvOn : wanted;
    let result = await Mpv.openStream(url, ...args, stillWanted);
    // Given the same stream's send, queued for the page before a navigation, and dropped as that page's: this page
    // hands it off itself, placed anew (an mpv window's state is what it is now), from the stream it detected: `url`
    // may be a quality of it by now, whose keyed package comes only from the detected one.
    if (result.dropped && wanted?.()) return await openInMpv(tabId, detected, ...given);
    if (placed.extras?.window && !result.ok && 'closed' in result && result.closed) {
      // The window went meanwhile: a fresh one, not the helper's own pipe's, where another window may play.
      rest[5] = {...rest[5], newWindow: true};
      delete rest[5].window;
      // Nothing plays there to queue behind: it plays.
      delete rest[5].queue;
      result = await Mpv.openStream(url, ...Array.from({length: 6}, (_, i) => rest[i]), stillWanted);
    }
    // By the tab's id: the player's button and the MPV key's play pass no tab.
    if (result && result.ok && tabId !== undefined && tabId >= 0) {
      const tab = Tabs.getTab(tabId);
      // The helper names the window it played in; openStream's answer for a stream the tab sent already names none,
      // and the tab keeps the window it follows.
      const window = typeof result.window === 'string' ? result.window : tab?.mpvWindow;
      const local = typeof result.local === 'string' ? result.local : null;
      if (typeof window === 'string' && rest[5]?.queue) {
        // It waits behind what that window plays: the window follows it once mpv gets to it.
        noteQueued(window, tab, url, rest[5]?.qualities || null, local, 'target' in result ? result.target ?? null : null,
            sentFrom, send);
      } else if (typeof window === 'string' && tab && isTabOpen(tab)) {
        watchMpvFor(tab, url, rest[5]?.qualities || null, local, window, {page: sentFrom, links: null});
      } else if (typeof window === 'string') {
        playsWithoutTab(window, {url, qualities: rest[5]?.qualities || null, local});
      }
    }
    return result;
  } finally {
    // The window's next placement asks now, and finds this stream there.
    placed.release?.();
  }
}
