// The A/B benchmark itself (run by tools/bench-ab.mjs, config wdio.bench.conf.mjs).
// Each scenario opens a build's web player on a local video (autoplay on) and reads what a probe
// put into the page:
// - client: the player's modules loaded and run (window.fastStream created), ms after navigation
// - firstFrame / playing: the video's loadeddata / first playing, ms after navigation
// - seeked / resumed (MP4): from setting the time to 80 s to seeked, and to playing past it
// - previewReady (MP4, paused): hover at 120 s to the preview's frame; then wake-ups while paused
// - wake-ups once the MP4 has played to its end
// - wake-ups a second (timer, interval, animation-frame, idle callbacks) while playing, paused, and
// idle
// - DOM changes a second while playing (a MutationObserver's records)
// - jank: animation frames more than 50 ms apart while playing, and dropped video frames
// - tabs: three paused players in background tabs and one in front: its first frame, its buffer,
// all four done
// - stall-mp4/hls/dash: stalls while playing a long video for BENCH_STALL_MS, then three far seeks
// Builds alternate in each round (ABBA); one round per build runs first and is thrown away (module
// compile).
import fs from 'node:fs';
import path from 'node:path';

import {browser} from '@wdio/globals';

import {bench, BENCH_MEDIA_HOSTS, boundedNumber} from './settings.mjs';
import {renderReport} from './report.mjs';
import {roundOrder} from './stats.mjs';

const PLAY_MS = boundedNumber('BENCH_PLAY_MS', 5000, 600000);
const PAUSED_MS = boundedNumber('BENCH_PAUSED_MS', 10000, 600000);
const IDLE_MS = boundedNumber('BENCH_IDLE_MS', 5000, 600000);
const WARMUP = bench.warmup;
const SEEK_TO = 80;
const BACKGROUND_TABS = 3;
// The tabs scenario's videos: so long, at about 2.1 Mbit/s (wdio.bench.conf.mjs, looped.m3u8).
const TABS_VIDEO_S = boundedNumber('BENCH_TABS_VIDEO_S', 90, 3600);
// How long a tabs run may take: four videos over the slowest line it is meant for.
const TABS_TIMEOUT_MS = boundedNumber('BENCH_TABS_TIMEOUT_MS', 240000, 3600000);
// The stall scenarios' HLS and DASH videos: so long (the MP4 is the long-av fixture).
const STALL_VIDEO_S = boundedNumber('BENCH_STALL_VIDEO_S', 600, 3600);

/**
 * The scenarios: a source, and what to measure on it.
 * @type {Record<string, {source: ((origin: string, run: string) => string) | null, seek?: boolean,
 *   paused?: boolean, playMs?: number, tabs?: boolean, stall?: boolean, clicksAfterMs?: number, farClickAfterMs?: number}>}
 */
const SCENARIOS = {
  'mp4': {source: (origin, run) => `${origin}/fixtures/long-av.mp4?run=${run}`, seek: true, paused: true},
  'hls': {source: (origin, run) => `${origin}/fixtures/hls-fmp4/index.m3u8?run=${run}`, playMs: 3000},
  'dash': {source: (origin, run) => `${origin}/fixtures/dash-template/manifest.mpd?run=${run}`, playMs: 3000},
  'idle': {source: null},
  'tabs': {source: (origin, run) => `${origin}/fixtures/looped.m3u8?seconds=${TABS_VIDEO_S}&run=${run}`, tabs: true},
  // Buffering, per kind of player: a long video played for bench.stallMs, then seeks far into it
  // (runStall).
  'stall-mp4': {source: (origin, run) => `${origin}/fixtures/long-av.mp4?run=${run}`, stall: true},
  'stall-hls': {source: (origin, run) => `${origin}/fixtures/looped.m3u8?seconds=${STALL_VIDEO_S}&run=${run}`, stall: true},
  'stall-dash': {source: (origin, run) => `${origin}/fixtures/looped.mpd?seconds=${STALL_VIDEO_S}&run=${run}`, stall: true},
  // Clicks on the progress bar, as a user seeks (runClicks), after playing so long: the MP4 is all
  // loaded after a minute on a fast line. Not DASH: the store holds only a manifest's first Period.
  'click-mp4': {source: (origin, run) => `${origin}/fixtures/long-av.mp4?run=${run}`, clicksAfterMs: 15000},
  'click-hls': {source: (origin, run) => `${origin}/fixtures/looped.m3u8?seconds=${STALL_VIDEO_S}&run=${run}`, clicksAfterMs: 30000},
  // One click far past what it has (runFarClick), with none before it: both builds as alike as they can be there.
  'click-far-mp4': {source: (origin, run) => `${origin}/fixtures/long-av.mp4?run=${run}`, farClickAfterMs: 5000},
  'click-far-hls': {source: (origin, run) => `${origin}/fixtures/looped.m3u8?seconds=${STALL_VIDEO_S}&run=${run}`, farClickAfterMs: 30000},
};
// Where the stall scenarios seek to, as parts of the video's length: ahead, further, back.
const STALL_SEEKS = [0.45, 0.75, 0.25];
// The click scenarios: up to so many clicks into what it has downloaded ahead, while that is so long.
const STORED_CLICKS = 3;
const STORED_AHEAD_S = 30;
// The far click scenarios: one click at this part of the video (+1 s), where that is at least so
// far past what it has. The same place for both builds: where a click lands decides what it costs
// (on the looped HLS, a 1 s segment or a 2 s one, and hls.js loads the one before too, but at a
// loop's start).
const FAR_CLICK_AT = 0.7;
const FAR_PAST_S = 30;
// After each, how long the cancelled downloads are counted.
const CLICK_WATCH_MS = 3000;

/**
 * Put into every page before its first script (addInitScript): records the moments above, counts
 * callbacks, and turns autoplay on.
 * @param {boolean} where - Also count per place in the player's code (BENCH_WHERE=1).
 */
function probe(where) {
  const now = () => performance.now();
  const B = /** @type {any} */ (window).__bench = {
    marks: {},
    counting: false,
    wake: 0,
    mutations: 0,
    gaps: [],
    seek: null,
    sites: {},
    // The stall scenarios: playback waiting for media, not for a seek (runStall sets it).
    stall: null,
  };
  // Each run starts at 0: the player would resume a video where the run before left it (the runs'
  // addresses differ only in their query), and its downloads and seeks would start elsewhere.
  if (location.pathname.endsWith('/player/index.html')) {
    try {
      const saved = JSON.parse(localStorage.getItem('options') || '{}');
      if (saved.storeProgress !== false) localStorage.setItem('options', JSON.stringify({...saved, storeProgress: false}));
    } catch (e) {
      console.warn('bench: could not switch resuming off', e);
    }
  }
  // Every media request, for the bytes a stall scenario fetched (the default keeps 250).
  performance.setResourceTimingBufferSize(100000);
  // The player's last errors and warnings, for a run that fails (waitFor): the page's console
  // is not in the driver's log.
  B.logs = [];
  for (const level of /** @type {const} */ (['error', 'warn'])) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      B.logs.push(`${level}: ${args.map((arg) => String(arg?.message ?? arg)).join(' ')}`.slice(0, 300));
      if (B.logs.length > 40) B.logs.shift();
      original(...args);
    };
  }
  // Where in the player's code a callback was asked for: the first frame of the stack that is
  // not this probe's.
  const site = () => {
    // This probe runs as a Function made from the page ("index.html line 2 > Function").
    const frames = (new Error().stack || '').split('\n').filter((line) => /\/player\//.test(line) && !/> Function:/.test(line));
    return (frames[0] || '?').replace(/^(.*?)@.*\/(player\/[^?#:]*)(\?[^:]*)?:(\d+):\d+$/, '$1 $2:$4');
  };
  const original = {
    setInterval: window.setInterval.bind(window),
    clearInterval: window.clearInterval.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
  };
  B.original = original;
  /**
   * @param {Function} schedule
   * @return {Function}
   */
  const counted = (schedule) => function(callback, ...rest) {
    if (typeof callback !== 'function') return schedule(callback, ...rest);
    const from = where ? site() : '';
    return schedule((...args) => {
      if (B.counting) {
        B.wake++;
        if (where) B.sites[from] = (B.sites[from] || 0) + 1;
      }
      return callback(...args);
    }, ...rest);
  };
  window.setTimeout = /** @type {any} */ (counted(window.setTimeout.bind(window)));
  window.setInterval = /** @type {any} */ (counted(original.setInterval));
  window.requestAnimationFrame = /** @type {any} */ (counted(original.requestAnimationFrame));
  if (window.requestIdleCallback) {
    window.requestIdleCallback = /** @type {any} */ (counted(window.requestIdleCallback.bind(window)));
  }
  const mark = (name) => {
    if (!(name in B.marks)) B.marks[name] = now();
  };
  let client;
  Object.defineProperty(window, 'fastStream', {
    configurable: true,
    get: () => client,
    set: (value) => {
      client = value;
      mark('client');
      value?.setAutoPlay?.(true);
    },
  });
  // A seek's "playing past the place", B.seek.resumed: polled every 10 ms (the original setInterval,
  // not counted) while one is pending. 'timeupdate' comes every 250 ms while playing, which put
  // each seek's time on a grid of its own (since 2026-12-05).
  let seek = null;
  let seekPoll = null;
  Object.defineProperty(B, 'seek', {
    configurable: true,
    enumerable: true,
    get: () => seek,
    set: (value) => {
      seek = value;
      if (seekPoll !== null) original.clearInterval(seekPoll);
      seekPoll = null;
      if (!value) return;
      seekPoll = original.setInterval(() => {
        const playing = B.video;
        if (seek !== value || value.resumed !== undefined) {
          original.clearInterval(seekPoll);
          seekPoll = null;
        } else if (playing && !playing.paused && playing.currentTime >= value.to + 0.2) {
          value.resumed = now() - value.start;
        }
      }, 10);
    },
  });
  B.observer = new MutationObserver((records) => {
    if (B.counting) B.mutations += records.length;
  });
  // The player's video, once it has one: polled with the original setInterval (not counted).
  let video = null;
  const watch = original.setInterval(() => {
    const found = client?.player?.getVideo?.();
    if (!found || found === video) return;
    video = found;
    B.video = found;
    found.addEventListener('loadeddata', () => mark('firstFrame'));
    found.addEventListener('playing', () => mark('playing'));
    // A stall: 'waiting' while playing, not seeking, until 'playing' again.
    found.addEventListener('waiting', () => {
      if (B.stall && B.stall.since === null && !found.seeking) B.stall.since = now();
    });
    found.addEventListener('playing', () => {
      if (B.stall && B.stall.since !== null) {
        B.stall.count++;
        B.stall.ms += now() - B.stall.since;
        B.stall.since = null;
      }
    });
    found.addEventListener('seeked', () => {
      if (B.seek && B.seek.seeked === undefined) B.seek.seeked = now() - B.seek.start;
    });
    if (found.readyState >= 2) mark('firstFrame');
    original.clearInterval(watch);
  }, 5);
  // The tabs scenario: each player tells the others, twice a second, whether it has its whole
  // video (a background tab cannot be asked: switching to it would bring it to the front).
  B.tabs = {};
  const tabs = new BroadcastChannel('bench-tabs');
  tabs.onmessage = (event) => {
    B.tabs[event.data.key] = event.data.all;
  };
  original.setInterval(() => {
    const counts = client?.interfaceController?.progressBar?.getFragmentCounts?.();
    const all = !!counts && counts.total > 0 && counts.loaded === counts.total;
    if (all && B.allAt === undefined) B.allAt = now();
    if (client?.source) tabs.postMessage({key: location.search, all});
  }, 500);
}

/**
 * Starts counting in the page: wake-ups, DOM changes, frame gaps and dropped frames.
 * @return {Promise<void>}
 */
async function startCounting() {
  await browser.execute(() => {
    const B = /** @type {any} */ (window).__bench;
    B.wake = 0;
    B.sites = {};
    B.mutations = 0;
    B.gaps = [];
    B.droppedAtStart = B.video?.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
    B.observer.observe(document, {subtree: true, childList: true, attributes: true, characterData: true});
    B.countStart = performance.now();
    B.counting = true;
    let last = performance.now();
    const frame = (time) => {
      if (!B.counting) return;
      B.gaps.push(time - last);
      last = time;
      B.original.requestAnimationFrame(frame);
    };
    B.original.requestAnimationFrame(frame);
  });
}

/**
 * Stops counting and reads the counts.
 * @return {Promise<{seconds: number, wake: number, mutations: number, longFrames: number,
 *   dropped: number, sites: Record<string, number>}>}
 */
async function stopCounting() {
  return browser.execute(() => {
    const B = /** @type {any} */ (window).__bench;
    B.counting = false;
    B.observer.disconnect();
    const seconds = (performance.now() - B.countStart) / 1000;
    const dropped = (B.video?.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0) - B.droppedAtStart;
    // The first gap is from the moment counting began, not between two frames.
    const longFrames = B.gaps.slice(1).filter((gap) => gap > 50).length;
    return {seconds, wake: B.wake, mutations: B.mutations, longFrames, dropped, sites: B.sites};
  });
}

/**
 * With BENCH_WHERE=1: which places in the player's code asked for the callbacks counted.
 * @param {string} what
 * @param {{seconds: number, sites: Record<string, number>}} counted
 */
function logSites(what, {seconds, sites}) {
  if (!bench.where) return;
  const top = Object.entries(sites).sort((a, b) => b[1] - a[1]).slice(0, 12);
  const lines = top.map(([site, n]) => `          ${(n / seconds).toFixed(1).padStart(6)}  ${site}`);
  console.log(`        ${what}, a second:\n${lines.join('\n')}`);
}

/**
 * Waits for the page's probe to hold something.
 * @param {() => any} read - Runs in the page; done when it returns something not undefined.
 * @param {number} timeout
 * @param {string} what
 * @param {...any} args - Given to `read`.
 * @return {Promise<any>}
 */
async function waitFor(read, timeout, what, ...args) {
  let value;
  try {
    await browser.waitUntil(async () => {
      value = await browser.execute(read, ...args);
      return value !== undefined && value !== null;
    }, {timeout, interval: 50, timeoutMsg: `timed out waiting for ${what}`});
  } catch (error) {
    // What the player was doing: a number missing says nothing about why.
    const state = await browser.execute(() => {
      const client = /** @type {any} */ (window).fastStream;
      const video = client?.player?.getVideo?.();
      const ranges = [];
      for (let i = 0; video && i < video.buffered.length; i++) {
        ranges.push(`${video.buffered.start(i).toFixed(1)}-${video.buffered.end(i).toFixed(1)}`);
      }
      return {
        time: video?.currentTime,
        readyState: video?.readyState,
        paused: video?.paused,
        seeking: video?.seeking,
        error: video?.error?.message || video?.error?.code,
        buffered: ranges.join(' '),
        status: Array.from(document.querySelectorAll('.status_message')).map((el) => el.textContent.trim()).filter(Boolean),
        logs: /** @type {any} */ (window).__bench?.logs?.slice(-15),
      };
    }).catch((e) => ({unreadable: String(e)}));
    throw new Error(`${error.message}; player: ${JSON.stringify(state)}`);
  }
  return value;
}

/**
 * The tabs scenario on one build: three players played, paused and left in background tabs,
 * then one in front.
 * @param {string} build
 * @param {string} run
 * @return {Promise<Record<string, number>>} The measures.
 */
async function runTabs(build, run) {
  const scenario = SCENARIOS.tabs;
  const origin = bench.origins[build];
  // Each tab's video from its own host: on one host Firefox serves the front tab's requests first.
  let tabs = 0;
  const address = (name) => {
    const media = bench.tabsOwnHosts ? origin.replace('127.0.0.1', BENCH_MEDIA_HOSTS[tabs++ % BENCH_MEDIA_HOSTS.length]) : origin;
    return `${origin}/player/index.html?t=${run}-${name}#${scenario.source(media, `${run}-${name}`)}`;
  };
  const main = await browser.getWindowHandle();
  /** @type {string[]} */
  const opened = [];
  // The probe is put into one tab (addInitScript is for the window it is called in): each
  // new tab gets its own, before its page loads.
  /** @type {Array<{remove: () => Promise<unknown>}>} */
  const probes = [];
  const openTab = async () => {
    const tab = await browser.createWindow('tab');
    opened.push(tab.handle);
    await browser.switchToWindow(tab.handle);
    probes.push(await browser.addInitScript(probe, bench.where));
  };
  try {
    for (let index = 0; index < BACKGROUND_TABS; index++) {
      if (index > 0) await openTab();
      await browser.url(address(`back${index}`));
      await waitFor(() => /** @type {any} */ (window).__bench?.marks.playing, 30000, `background player ${index} playing`);
      await browser.execute(() => /** @type {any} */ (window).fastStream.pause());
    }
    // showing its tab hides the others (createWindow and switchToWindow do, in this session)
    await openTab();
    await browser.url(address('front'));
    await waitFor(() => /** @type {any} */ (window).__bench?.marks.playing, 60000, 'the player in front playing');
    /** @type {Record<string, number>} */
    const result = {};
    // The first frame counts from the page's first request for the video: a new tab's own start
    // varies by build-independent steps.
    const start = await browser.execute(() => {
      const media = performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/fixtures/'));
      return {marks: /** @type {any} */ (window).__bench.marks, asked: Math.min(...media.map((entry) => entry.startTime))};
    });
    result.tabsModules = start.marks.client;
    result.tabsFirstFrame = start.marks.firstFrame - start.asked;
    const sinceStart = await browser.execute(() => performance.now());
    await browser.pause(Math.max(0, 10000 - sinceStart));
    result.tabsAhead10 = await browser.execute(() => /** @type {any} */ (window).fastStream.getVideoAhead());
    result.tabsFrontAll = await waitFor(() => /** @type {any} */ (window).__bench.allAt, TABS_TIMEOUT_MS, 'the player in front having its whole video');
    result.tabsEveryAll = await waitFor((count) => {
      const B = /** @type {any} */ (window).__bench;
      const told = Object.values(B.tabs);
      return told.length >= count && told.every(Boolean) ? performance.now() : undefined;
    }, TABS_TIMEOUT_MS, 'every player having its whole video', BACKGROUND_TABS);
    return result;
  } finally {
    for (const added of probes) await added.remove().catch(() => {});
    for (const handle of opened.reverse()) {
      await browser.switchToWindow(handle).then(() => browser.closeWindow()).catch(() => {});
    }
    await browser.switchToWindow(main);
  }
}

/**
 * A stall scenario's run, from the moment it plays: bench.stallMs of playback (stalls, their
 * time, how far it got, what it fetched), then seeks far into the video (STALL_SEEKS), each
 * timed to playing past its place.
 * @param {Record<string, number>} result - Gets the measures.
 * @return {Promise<void>}
 */
async function runStall(result) {
  // Media bytes of the requests finished so far (same-origin fixtures carry their sizes).
  const start = await browser.execute(() => {
    const B = /** @type {any} */ (window).__bench;
    B.stall = {count: 0, ms: 0, since: null};
    B.fetched = () => performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/fixtures/'))
        .reduce((sum, entry) => sum + (/** @type {PerformanceResourceTiming} */ (entry).transferSize || 0), 0);
    return {time: B.video.currentTime, bytes: B.fetched()};
  });
  await browser.pause(bench.stallMs);
  const played = await browser.execute(() => {
    const B = /** @type {any} */ (window).__bench;
    const stall = B.stall;
    if (stall.since !== null) {
      stall.count++;
      stall.ms += performance.now() - stall.since;
    }
    B.stall = null;
    return {count: stall.count, ms: stall.ms, time: B.video.currentTime, duration: B.video.duration, bytes: B.fetched()};
  });
  Object.assign(result, {
    stallCount: played.count,
    stallMs: played.ms,
    stallPlayed: played.time - start.time,
    stallMB: (played.bytes - start.bytes) / 1e6,
  });
  const seeks = [];
  for (const part of STALL_SEEKS) {
    const to = Math.floor(played.duration * part);
    await browser.execute((to) => {
      const B = /** @type {any} */ (window).__bench;
      B.seek = {to, start: performance.now()};
      const client = /** @type {any} */ (window).fastStream;
      client.currentTime = to;
      client.play();
    }, to);
    seeks.push(await waitFor(() => /** @type {any} */ (window).__bench.seek.resumed, 60000, `playing after the seek to ${to} s`));
  }
  seeks.sort((a, b) => a - b);
  result.stallSeek = seeks[Math.floor(seeks.length / 2)];
}

/**
 * Clicks the progress bar at a time as a user does: the pointer comes over the bar (the seek
 * preview follows it), rests, presses (the video pauses and seeks) and lets go (it seeks again and
 * plays). Counts the downloads cancelled (DownloadManager.cancelIfCheap), which the progress bar
 * shows as its green part going, from the press until CLICK_WATCH_MS after it.
 * @param {number} to - Seconds.
 * @return {Promise<{ms: number, cancelled: number}>} From the press to playing past the place.
 */
async function clickAt(to) {
  const at = await browser.execute((to) => {
    const B = /** @type {any} */ (window).__bench;
    const manager = /** @type {any} */ (window).fastStream.downloadManager;
    if (!B.cancels) {
      B.cancels = {count: 0, counting: false};
      const cancelIfCheap = manager.cancelIfCheap.bind(manager);
      manager.cancelIfCheap = (/** @type {any} */ details) => {
        const cancelled = cancelIfCheap(details);
        if (cancelled && B.cancels.counting) B.cancels.count++;
        return cancelled;
      };
    }
    const bar = /** @type {HTMLElement} */ (document.querySelector('.mainplayer .fluid_controls_progress_container'));
    bar.addEventListener('mousedown', () => {
      B.seek = {to, start: performance.now()};
      B.cancels.count = 0;
      B.cancels.counting = true;
    }, {capture: true, once: true});
    const box = bar.getBoundingClientRect();
    return {x: Math.round(box.left + box.width * to / B.video.duration), y: Math.round(box.top + box.height / 2)};
  }, to);
  await browser.action('pointer')
      .move({origin: 'viewport', x: at.x, y: at.y - 120}).pause(200)
      .move({origin: 'viewport', x: at.x, y: at.y}).pause(400)
      .down().pause(120).up().perform();
  await browser.pause(CLICK_WATCH_MS);
  const cancelled = await browser.execute(() => {
    const counted = /** @type {any} */ (window).__bench.cancels;
    counted.counting = false;
    return counted.count;
  });
  const ms = await waitFor(() => /** @type {any} */ (window).__bench.seek?.resumed, 60000, `playing after the click at ${to} s`);
  return {ms, cancelled};
}

/**
 * A click scenario's run, from the moment it plays: clicks into what it has downloaded ahead,
 * past what the element holds (hls.js keeps 10 s), while downloads run (up to STORED_CLICKS, each
 * half way to the end of what it has, while that is STORED_AHEAD_S or more). Medians: storedClick,
 * storedClickCancels. None past what it has after them: the builds have other downloads running by
 * then, and a cancelled download's next piece still takes its time on the line (as bytes in flight
 * do on a real one), so such a click measured what came before it (runFarClick instead).
 * @param {Record<string, number>} result - Gets the measures.
 * @param {number} afterMs - Played this long first.
 * @return {Promise<void>}
 */
async function runClicks(result, afterMs) {
  await browser.pause(afterMs);
  const times = [];
  const cancels = [];
  for (let i = 0; i < STORED_CLICKS; i++) {
    const to = await browser.execute((aheadAtLeast) => {
      const client = /** @type {any} */ (window).fastStream;
      const ahead = client.getVideoAhead();
      if (ahead < aheadAtLeast || !client.downloadManager.runningCount()) return null;
      return Math.floor(/** @type {any} */ (window).__bench.video.currentTime + ahead / 2);
    }, STORED_AHEAD_S);
    if (to === null) break;
    const click = await clickAt(to);
    times.push(click.ms);
    cancels.push(click.cancelled);
  }
  if (times.length) {
    const median = (/** @type {number[]} */ values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
    result.storedClick = median(times);
    result.storedClickCancels = median(cancels);
  }
}

/**
 * A far click scenario's run, from the moment it plays: one click at FAR_CLICK_AT of the video, where
 * that is FAR_PAST_S or more past the end of what it has: pastClick, pastClickCancels.
 * @param {Record<string, number>} result - Gets the measures.
 * @param {number} afterMs - Played this long first.
 * @return {Promise<void>}
 */
async function runFarClick(result, afterMs) {
  await browser.pause(afterMs);
  const to = await browser.execute((part, beyond) => {
    const client = /** @type {any} */ (window).fastStream;
    const B = /** @type {any} */ (window).__bench;
    const at = Math.floor(B.video.duration * part) + 1;
    return at >= B.video.currentTime + client.getVideoAhead() + beyond ? at : null;
  }, FAR_CLICK_AT, FAR_PAST_S);
  if (to === null) return;
  const click = await clickAt(to);
  result.pastClick = click.ms;
  result.pastClickCancels = click.cancelled;
}

/**
 * One run of a scenario on one build.
 * @param {string} name - The scenario.
 * @param {'A'|'B'} build
 * @param {string} run - Makes the video's address new each run: the player remembers where a video was left.
 * @return {Promise<Record<string, number>>} The measures.
 */
async function runOnce(name, build, run) {
  const scenario = SCENARIOS[name];
  if (scenario.tabs) return runTabs(build, run);
  const origin = bench.origins[build];
  const source = scenario.source ? '#' + scenario.source(origin, run) : '';
  await browser.url(`${origin}/player/index.html?t=${run}${source}`);
  /** @type {Record<string, number>} */
  const result = {};
  if (!scenario.source) {
    await waitFor(() => /** @type {any} */ (window).__bench?.marks.client, 20000, 'the player');
    result.client = await browser.execute(() => /** @type {any} */ (window).__bench.marks.client);
    await browser.pause(1000);
    await startCounting();
    await browser.pause(IDLE_MS);
    const idle = await stopCounting();
    logSites('idle', idle);
    result.idleWake = idle.wake / idle.seconds;
    return result;
  }
  await waitFor(() => /** @type {any} */ (window).__bench?.marks.playing, 30000, 'playing');
  const marks = await browser.execute(() => /** @type {any} */ (window).__bench.marks);
  Object.assign(result, {client: marks.client, firstFrame: marks.firstFrame, playing: marks.playing});

  if (scenario.stall) {
    await runStall(result);
    return result;
  }
  if (scenario.clicksAfterMs) {
    await runClicks(result, scenario.clicksAfterMs);
    return result;
  }
  if (scenario.farClickAfterMs) {
    await runFarClick(result, scenario.farClickAfterMs);
    return result;
  }

  if (scenario.seek) {
    // Two seconds in, as someone skipping ahead would.
    await browser.pause(2000);
    await browser.execute((to) => {
      const B = /** @type {any} */ (window).__bench;
      B.seek = {to, start: performance.now()};
      /** @type {any} */ (window).fastStream.currentTime = to;
    }, SEEK_TO);
    result.resumed = await waitFor(() => /** @type {any} */ (window).__bench.seek.resumed, 30000, 'playing after the seek');
    result.seeked = await browser.execute(() => /** @type {any} */ (window).__bench.seek.seeked);
  }

  await startCounting();
  await browser.pause(scenario.playMs ?? PLAY_MS);
  const playing = await stopCounting();
  logSites('playing', playing);
  Object.assign(result, {
    playWake: playing.wake / playing.seconds,
    playMutations: playing.mutations / playing.seconds,
    longFrames: playing.longFrames,
    dropped: playing.dropped,
  });

  if (scenario.paused) {
    await browser.execute(() => /** @type {any} */ (window).fastStream.pause());
    await browser.pause(1000);
    await startCounting();
    await browser.pause(PAUSED_MS);
    const paused = await stopCounting();
    logSites('paused', paused);
    result.pausedWake = paused.wake / paused.seconds;

    // A hover over the seek bar far ahead, which the preview player loads, then leaves.
    result.previewReady = await browser.execute(() => {
      const client = /** @type {any} */ (window).fastStream;
      const preview = client.previewPlayer?.getVideo?.();
      if (!preview) return NaN;
      const B = /** @type {any} */ (window).__bench;
      B.preview = {start: performance.now()};
      // Shown: not seeking and a frame there; the state is checked too, as the frame can come after
      // 'seeked'.
      B.preview.check = () => {
        if (B.preview.ready === undefined && !preview.seeking && preview.readyState >= 2 &&
            Math.abs(preview.currentTime - 120) < 0.5) {
          B.preview.ready = performance.now() - B.preview.start;
        }
        return B.preview.ready;
      };
      for (const type of ['seeked', 'loadeddata', 'canplay', 'timeupdate']) {
        preview.addEventListener(type, B.preview.check);
      }
      client.seekPreview(120);
      return undefined;
    }) ?? await waitFor(() => /** @type {any} */ (window).__bench.preview.check(), 20000, 'the seek preview');
    await browser.execute(() => /** @type {any} */ (window).fastStream.hidePreview());
    await browser.pause(1000);
    await startCounting();
    await browser.pause(IDLE_MS);
    const after = await stopCounting();
    logSites('paused, after a seek preview', after);
    result.afterPreviewWake = after.wake / after.seconds;

    // Played to its end, where nothing is ahead to load.
    await browser.execute(() => {
      const client = /** @type {any} */ (window).fastStream;
      const B = /** @type {any} */ (window).__bench;
      B.video.addEventListener('ended', () => B.ended = true, {once: true});
      client.currentTime = client.duration - 1.5;
      client.play();
    });
    await waitFor(() => /** @type {any} */ (window).__bench.ended || undefined, 30000, 'the end');
    await browser.pause(1000);
    await startCounting();
    await browser.pause(IDLE_MS);
    const ended = await stopCounting();
    logSites('ended', ended);
    result.endedWake = ended.wake / ended.seconds;
  }
  return result;
}

describe('A/B benchmark', function() {
  /** @type {Record<string, {A: Record<string, number[]>, B: Record<string, number[]>}>} */
  const results = {};
  /** @type {string[]} */
  const failures = [];

  before(async function() {
    await browser.addInitScript(probe, bench.where);
  });

  // A name asked for that no scenario has fails loudly, as a test of its own.
  for (const name of bench.scenarios.filter((asked) => !Object.hasOwn(SCENARIOS, asked))) {
    it(`measures ${name}`, function() {
      throw new Error(`no scenario ${name} (have ${Object.keys(SCENARIOS).join(', ')})`);
    });
  }

  // The names come from SCENARIOS itself, so nothing passed in names a key of the results.
  for (const name of Object.keys(SCENARIOS).filter((known) => bench.scenarios.includes(known))) {
    it(`measures ${name}`, async function() {
      results[name] = {A: {}, B: {}};
      for (let round = -WARMUP; round < bench.rounds; round++) {
        for (const build of roundOrder(round + WARMUP)) {
          const run = `${name}-${build}-${round}-${Date.now()}`;
          let measured;
          try {
            measured = await runOnce(name, build, run);
          } catch (error) {
            failures.push(`${name} ${bench.labels[build]} round ${round}: ${error.message}`);
            console.log(`      ${name} ${build} round ${round}: FAILED ${error.message}`);
            continue;
          } finally {
            await browser.url('about:blank');
            await browser.pause(300);
          }
          if (round < 0) continue;
          console.log(`      ${name} ${build} round ${round}: ${JSON.stringify(measured, (key, value) =>
            typeof value === 'number' ? Math.round(value * 10) / 10 : value)}`);
          for (const [measure, value] of Object.entries(measured)) {
            (results[name][build][measure] ||= []).push(value);
          }
        }
      }
      // A scenario no run of a build got through is a broken build or harness, not a number.
      for (const build of /** @type {const} */ (['A', 'B'])) {
        if (!Object.keys(results[name][build]).length) {
          throw new Error(`${name}: no run on ${bench.labels[build]} finished:\n${failures.join('\n')}`);
        }
      }
    });
  }

  after(function() {
    const at = new Date().toISOString();
    const stamp = at.replace(/[:.]/g, '-');
    const run = {at, labels: bench.labels, line: bench.line, rounds: bench.rounds, warmup: WARMUP, results, failures};
    const markdown = renderReport(run);
    fs.writeFileSync(path.join(bench.out, `ab-${stamp}.md`), markdown);
    fs.writeFileSync(path.join(bench.out, `ab-${stamp}.json`), JSON.stringify(run, null, 2));
    console.log('\n' + markdown);
  });
});
