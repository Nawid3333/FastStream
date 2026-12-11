import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {DownloadStatus} from '../../chrome/player/enums/DownloadStatus.mjs';
import {besidePlayhead, downloadingOutside, HEALTHY_S, shouldConcentrate, SHORT_S, storeHoldsPlayhead}
  from '../../chrome/player/network/PlayheadFirst.mjs';

vi.mock('../../chrome/player/modules/FSBlob.mjs', () => ({
  FSBlob: class {
    close() {}
    async clear() {}
    deleteBlob() {}
  },
}));
const {DownloadManager} = await import('../../chrome/player/network/DownloadManager.mjs');

// Short of video, a player downloads its next seconds first: parallel downloads share the
// line, and the fragment playback needed arrived no sooner than the two after it (a 3 s
// stall on MP4 with background players loading).

describe('PlayheadFirst', () => {
  it('concentrates below SHORT_S, spreads out again from HEALTHY_S, and holds between', () => {
    expect(shouldConcentrate(SHORT_S - 1, false)).toBe(true);
    expect(shouldConcentrate(HEALTHY_S, true)).toBe(false);
    expect(shouldConcentrate((SHORT_S + HEALTHY_S) / 2, true)).toBe(true);
    expect(shouldConcentrate((SHORT_S + HEALTHY_S) / 2, false)).toBe(false);
  });

  it('finds the downloads that run outside the window around the playhead', () => {
    const at = (start, status = DownloadStatus.DOWNLOAD_INITIATED) => ({start, end: start + 4, status});
    const fragments = [
      at(0),
      at(90),
      at(100),
      at(140),
      at(200, DownloadStatus.DOWNLOAD_COMPLETE),
      at(300),
      {start: NaN, end: NaN, status: DownloadStatus.DOWNLOAD_INITIATED},
      undefined,
    ];
    // At 100 with 5 s behind and 30 s ahead: [95, 130] is kept.
    expect(downloadingOutside(fragments, 100, 5, 30).map((fragment) => fragment.start)).toEqual([0, 90, 140, 300]);
    expect(downloadingOutside(null, 100, 5, 30)).toEqual([]);
  });

  it('leaves a download whose times are not parsed yet (-1, the default of a fragment)', () => {
    // -1 is finite: the first fragment of an MP4 resumed at 100 read as behind the
    // playhead, and its download was cancelled.
    const unparsed = {start: -1, end: -1, status: DownloadStatus.DOWNLOAD_INITIATED};
    expect(downloadingOutside([unparsed], 100, 5, 30)).toEqual([]);
  });

  it('at a seek, finds every running download of each track but the ones the playhead is in', () => {
    // The next fragment, inside the window, shared a 3 Mbit/s line with the seek's own:
    // an MP4 seek 3.6 -> 4.6 s.
    const at = (start, saved = false, status = DownloadStatus.DOWNLOAD_INITIATED) =>
      ({start, end: start + 4, status, canFree: () => !saved});
    const video = [at(60), at(68), at(72), at(76), at(80, true), at(84, false, DownloadStatus.DOWNLOAD_COMPLETE), at(-1)];
    const audio = [at(70), at(74)];
    // At 72: video 72-76 and audio 70-74 hold the playhead; 76 starts at the end of video's.
    expect(besidePlayhead([video, audio, null], 72).map((fragment) => fragment.start)).toEqual([60, 76, 74]);
    // A playhead on a fragment's edge keeps the one starting just after it (0.1 s).
    expect(besidePlayhead([video], 75.95).map((fragment) => fragment.start)).toEqual([60, 68]);
  });

  it('tells a playhead whose fragments the store has, in every track, from one that waits for the network', () => {
    // A seek back into what was downloaded cancelled the downloads ahead and held new ones until
    // the video played again, though it needed nothing from the network.
    const track = (...complete) => [0, 2, 4, 6, 8, 10].map((start) => ({
      start,
      end: start + 2,
      status: complete.includes(start) ? DownloadStatus.DOWNLOAD_COMPLETE : DownloadStatus.DOWNLOAD_INITIATED,
    }));
    const stored = track(0, 2, 4, 6);
    expect(storeHoldsPlayhead([stored, stored], 3)).toBe(true);
    expect(storeHoldsPlayhead([stored, undefined], 0.2)).toBe(true);
    // The other track's fragment there still downloads.
    expect(storeHoldsPlayhead([stored, track(0, 2)], 5)).toBe(false);
    // Within 0.25 s of a fragment's end hls.js may take the next one: up to 0.5 s before the end of
    // the stored part.
    expect(storeHoldsPlayhead([stored], 7.45)).toBe(true);
    expect(storeHoldsPlayhead([stored], 7.6)).toBe(false);
    // At a fragment's edge hls.js may take the one before the playhead: from 1.5 s before it.
    expect(storeHoldsPlayhead([track(4, 6)], 4.1)).toBe(false);
    expect(storeHoldsPlayhead([track(4, 6)], 5.4)).toBe(false);
    expect(storeHoldsPlayhead([track(4, 6)], 5.6)).toBe(true);
    // An MP4's whole-second times: the range labelled 11-12 can hold the video at 12.5.
    const mp4 = (status11) => [
      {start: 10, end: 11, status: DownloadStatus.DOWNLOAD_COMPLETE},
      {start: 11, end: 12, status: status11},
      {start: 12, end: 12, status: DownloadStatus.DOWNLOAD_COMPLETE},
      {start: 12, end: 14, status: DownloadStatus.DOWNLOAD_COMPLETE},
      {start: 14, end: 16, status: DownloadStatus.DOWNLOAD_COMPLETE},
    ];
    expect(storeHoldsPlayhead([mp4(DownloadStatus.DOWNLOAD_INITIATED)], 12.5)).toBe(false);
    expect(storeHoldsPlayhead([mp4(DownloadStatus.DOWNLOAD_COMPLETE)], 12.5)).toBe(true);
    // A range of no length (12-12) still downloading.
    const short = mp4(DownloadStatus.DOWNLOAD_COMPLETE);
    short[2].status = DownloadStatus.DOWNLOAD_INITIATED;
    expect(storeHoldsPlayhead([short], 12.2)).toBe(false);
    // Nothing to tell by: no fragments, or none with times yet (-1).
    expect(storeHoldsPlayhead([undefined, []], 3)).toBe(false);
    expect(storeHoldsPlayhead([[{start: -1, end: -1, status: DownloadStatus.DOWNLOAD_COMPLETE}]], 3)).toBe(false);
  });
});

describe('DownloadManager.cancelIfCheap', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A manager with one download of each kind, as StandardDownloader leaves them. */
  function managerWith(entries) {
    const manager = new DownloadManager(null);
    manager.storage = new Map(entries.map((entry) => [manager.getIdentifier(entry.details), entry]));
    manager.downloaders = entries.filter((entry) => entry.downloader).map((entry) => entry.downloader);
    manager.queue = entries.filter((entry) => entry.status === DownloadStatus.ENQUEUED);
    return manager;
  }

  function entry(url, {status = DownloadStatus.DOWNLOAD_INITIATED, priority = 0, loaded = 0, total = 0, delivering = false} = {}) {
    const details = {url, responseType: 'arraybuffer'};
    const result = {details, url, responseType: 'arraybuffer', status, priority, abort: vi.fn()};
    if (status === DownloadStatus.DOWNLOAD_INITIATED) {
      result.downloader = {entry: result, delivering, stats: total ? {loaded, total} : null};
    }
    return result;
  }

  // one nearly done goes too: sparing it makes a seek on a slow line slower
  it('cancels a download ahead, queued, just started or nearly done, and nothing playback needs', () => {
    const ahead = entry('https://example.com/ahead.ts', {loaded: 10, total: 1000});
    const queued = entry('https://example.com/queued.ts', {status: DownloadStatus.ENQUEUED});
    const playback = entry('https://example.com/playback.ts', {priority: 1000});
    const nearlyDone = entry('https://example.com/done.ts', {loaded: 900, total: 1000});
    const delivering = entry('https://example.com/delivering.ts', {delivering: true});
    const finished = entry('https://example.com/finished.ts', {status: DownloadStatus.DOWNLOAD_COMPLETE});
    const manager = managerWith([ahead, queued, playback, nearlyDone, delivering, finished]);

    expect(manager.activeCount()).toBe(5);
    expect(manager.cancelIfCheap(ahead.details)).toBe(true);
    expect(manager.cancelIfCheap(queued.details)).toBe(true);
    expect(manager.cancelIfCheap(nearlyDone.details)).toBe(true);
    expect(manager.queue).not.toContain(queued);
    for (const kept of [playback, delivering, finished]) {
      expect(manager.cancelIfCheap(kept.details)).toBe(false);
      expect(kept.abort).not.toHaveBeenCalled();
    }
    expect(ahead.abort).toHaveBeenCalledTimes(1);
    expect(queued.abort).toHaveBeenCalledTimes(1);
    expect(nearlyDone.abort).toHaveBeenCalledTimes(1);
    expect(manager.cancelIfCheap({url: 'https://example.com/unknown.ts', responseType: 'arraybuffer'})).toBe(false);
  });
});
