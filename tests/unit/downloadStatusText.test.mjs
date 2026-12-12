import fs from 'node:fs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {DownloadStatus} from '../../chrome/player/enums/DownloadStatus.mjs';
import {downloadStatusText, withDownloaded} from '../../chrome/player/ui/DownloadStatusText.mjs';

// The download line shows the connections downloading now ("3C ↓9.6 Mbit/s 50% · 1.2 GB"), the speed in Mbit/s,
// and what the video's downloads brought so far.

vi.mock('../../chrome/player/modules/FSBlob.mjs', () => ({
  FSBlob: class {
    close() {}
    async clear() {}
  },
}));
const {DownloadManager} = await import('../../chrome/player/network/DownloadManager.mjs');
const {StandardDownloader} = await import('../../chrome/player/network/StandardDownloader.mjs');

describe('the download line', () => {
  it('reads "<connections>C ↓<Mbit/s> <percent>%"', () => {
    expect(downloadStatusText(3, 1.2e6, 50, 0)).toBe('3C ↓9.6 Mbit/s 50%');
    expect(downloadStatusText(0, 0, 100, 0)).toBe('0C ↓0 Mbit/s 100%');
  });

  it('adds what the video\'s downloads brought, from 1 MB on, in the settings\' units', () => {
    expect(downloadStatusText(3, 1.2e6, 50, 999999)).toBe('3C ↓9.6 Mbit/s 50%');
    expect(downloadStatusText(3, 1.2e6, 50, 850e6)).toMatch(/^3C ↓9\.6 Mbit\/s 50% · 850\s?MB$/);
    expect(downloadStatusText(3, 1.2e6, 50, 1.24e9)).toMatch(/^3C ↓9\.6 Mbit\/s 50% · 1[.,]2\s?GB$/);
    // The line at the end ("100% Buffered") keeps the amount too.
    expect(withDownloaded('100% Buffered', 1.4e9)).toMatch(/^100% Buffered · 1[.,]4\s?GB$/);
  });

  it('names Firefox VPN last while the downloads go through it', () => {
    expect(downloadStatusText(3, 1.2e6, 50, 0, true)).toBe('3C ↓9.6 Mbit/s 50% · Firefox VPN');
    expect(downloadStatusText(3, 1.2e6, 50, 850e6, true)).toMatch(/^3C ↓9\.6 Mbit\/s 50% · 850\s?MB · Firefox VPN$/);
  });

  it('is what the player shows, with the downloads running now and their amount', () => {
    // InterfaceController touches the DOM when it is imported: its source is read.
    const source = fs.readFileSync(new URL('../../chrome/player/ui/InterfaceController.mjs', import.meta.url), 'utf8');
    expect(source).toContain('const downloaded = this.client.downloadManager.downloaded();');
    expect(source).toContain('downloadStatusText(this.client.downloadManager.runningCount(), this.lastSpeed, percentDone, downloaded,');
    expect(source).toContain('this.client.vpnPrompt?.downloadsThroughVpn()), \'success\');');
    expect(source).toContain('withDownloaded(Localize.getMessage(\'player_fragment_allbuffered\'), downloaded)');
  });

  describe('its amount (DownloadManager.downloaded)', () => {
    /**
     * A downloader of the manager in the middle of a download.
     * @param {*} manager
     * @param {number} loaded - What the download has brought so far.
     */
    function downloading(manager, loaded) {
      const downloader = new StandardDownloader(manager);
      downloader.entry = /** @type {*} */ ({priority: 0, onAbort() {}, getRequest: () => new Promise(() => {})});
      downloader.loader = {stats: {loaded}, abort() {}, destroy() {}};
      return downloader;
    }

    function manager() {
      return new DownloadManager(/** @type {*} */ ({options: {maximumDownloaders: 6}, updatePeers: vi.fn()}),
          /** @type {*} */ ({predownloadFragments: vi.fn(), enforceMemoryBudget: vi.fn()}));
    }

    it('counts the running downloads, and keeps what a stopped or handed-back one brought', () => {
      const dm = manager();
      dm.downloaders = [downloading(dm, 300e6), downloading(dm, 200e6), downloading(dm, 100e6)];
      expect(dm.downloaded()).toBe(600e6);
      // Stopped half way (a pause, a seek): the bytes came over the network all the same.
      dm.stopDownloaders([dm.downloaders[0]]);
      expect(dm.downloaded()).toBe(600e6);
      // Handed back to the queue (a slow-down), or failed.
      dm.downloaders[1].retire();
      expect(dm.downloaded()).toBe(600e6);
      dm.downloaders[2].cleanup();
      expect(dm.downloaded()).toBe(600e6);
    });

    it('counts a download a slow-down cut while it delivers: it finishes off the list', () => {
      const dm = manager();
      const delivering = downloading(dm, 200e6);
      delivering.delivering = true;
      dm.downloaders = [downloading(dm, 100e6), delivering];
      dm.slowDown(null);
      expect(dm.downloaders).toHaveLength(1);
      expect(dm.retiring.has(delivering)).toBe(true);
      expect(dm.downloaded()).toBe(300e6);
    });

    it('starts from nothing with the next video', async () => {
      const dm = manager();
      await dm.reset();
      dm.downloaders = [downloading(dm, 300e6)];
      expect(dm.downloaded()).toBe(300e6);
      await dm.reset();
      expect(dm.downloaded()).toBe(0);
    });

    it('keeps its amount when the same video\'s player is built again with its downloads (recoverPlayer)', async () => {
      const dm = manager();
      await dm.reset();
      dm.downloaders = [downloading(dm, 300e6)];
      dm.keepStorageOnce();
      await dm.reset();
      expect(dm.downloaded()).toBe(300e6);
      // The next video after that starts from nothing again.
      await dm.reset();
      expect(dm.downloaded()).toBe(0);
    });
  });

  describe('its count (DownloadManager.runningCount)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal('navigator', {onLine: true});
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    /** A video's manager, its three downloaders there and ten downloads queued, none started. */
    async function managerWithWork() {
      const manager = new DownloadManager({options: {maximumDownloaders: 6}});
      await manager.reset();
      for (let i = 0; i < 10; i++) {
        // A download whose request never comes: it runs until it is stopped.
        manager.queue.push({
          status: DownloadStatus.ENQUEUED,
          details: {},
          priority: 0,
          getRequest: () => new Promise(() => {}),
          onAbort() {},
        });
      }
      return manager;
    }

    it('counts the downloaders downloading, not those there are', async () => {
      const manager = await managerWithWork();
      expect(manager.downloaders).toHaveLength(3);
      expect(manager.runningCount()).toBe(0);
      manager.queueNext();
      expect(manager.runningCount()).toBe(3);
    });

    it('goes up and down as downloaders are added and taken away (the keys)', async () => {
      const manager = await managerWithWork();
      manager.queueNext();
      expect(manager.runningCount()).toBe(3);
      manager.addDownloader();
      expect(manager.runningCount()).toBe(4);
      manager.removeDownloader();
      manager.removeDownloader();
      expect(manager.runningCount()).toBe(2);
    });
  });
});
