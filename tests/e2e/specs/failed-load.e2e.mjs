// A stream that cannot be loaded ends in the player's error message, not in a spinner that
// never stops.
//
// The local server answers 404 for a fixture that does not exist, so each case opens the
// player at a manifest or file that is not there and waits for the client's failedToLoad.

import {browser, expect} from '@wdio/globals';

const DEAD = [
  {name: 'HLS manifest', path: '/fixtures/missing/stream.m3u8'},
  {name: 'DASH manifest', path: '/fixtures/missing/stream.mpd'},
  {name: 'MP4 file', path: '/fixtures/missing/video.mp4'},
];

/**
 * Opens the web player at a source. The query makes every case a real page load (see
 * playback.e2e.mjs).
 * @param {string} source - Media URL.
 * @return {Promise<void>}
 */
async function openPlayer(source) {
  await browser.url(`/player/index.html?t=${Date.now()}#${source}`);
}

describe('A stream that cannot be loaded', function() {
  for (const stream of DEAD) {
    it(`shows the load error for a missing ${stream.name}`, async function() {
      await openPlayer(globalThis.__E2E_FIXTURES_ORIGIN__ + stream.path);
      const started = Date.now();
      let state = {};
      await browser.waitUntil(async () => {
        state = await browser.execute(() => ({
          failed: !!window.fastStream?.interfaceController?.failed,
          buffering: !!window.fastStream?.interfaceController?.state?.buffering,
          message: window.fastStream?.interfaceController?.statusManager?.statusMessages?.get('error')?.message,
        }));
        return state.failed;
      }, {timeout: 90000, interval: 500}).catch(() => {});
      console.log(`      ${stream.name}: ${JSON.stringify(state)} after ${Date.now() - started} ms`);
      expect(state.failed).toBe(true);
      // It says what failed, after the general message (describePlayerError): it was the
      // general message alone, whatever the cause.
      expect(state.message).toMatch(/^.+ \(.+\)$/);
    });
  }

  it('has a button beside the error that opens GitHub\'s form, filled in', async function() {
    await openPlayer(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/missing/video.mp4?token=secret`);
    await browser.waitUntil(async () => browser.execute(() => !!window.fastStream?.interfaceController?.failed),
        {timeout: 90000, interval: 500, timeoutMsg: 'the stream never failed'});
    const button = await browser.$('.report_problem');
    await browser.execute(() => {
      window.__opened = [];
      window.open = (url) => {
        window.__opened.push(url);
        return null;
      };
      window.fastStream.interfaceController.showControlBarTemporarily(30000);
    });
    await button.waitForDisplayed({timeout: 5000});
    const before = await browser.getWindowSize();
    try {
      // In a narrow player too, with every button a page can bring: it covers none, and none covers it.
      for (const width of [1920, 1280, 980, 940, 760, 640, 520]) {
        await browser.setWindowSize(width, 480);
        const place = await browser.execute(() => {
          for (const tool of document.querySelectorAll('.tools_container_left > *, .fluid_controls_right > *')) {
            tool.classList.remove('hidden');
            if (getComputedStyle(tool).display === 'none') tool.style.display = 'inline-block';
          }
          const button = document.querySelector('.report_problem');
          const box = button.getBoundingClientRect();
          const others = document.querySelectorAll('.tools_container_left > *, .fluid_controls_right > *, .fluid_controls_progress_container, .status_full_text');
          const covers = Array.from(others).filter((other) => {
            const b = other.getBoundingClientRect();
            return b.width > 0 && b.height > 0 && b.left < box.right - 0.5 && b.right > box.left + 0.5 && b.top < box.bottom - 0.5 && b.bottom > box.top + 0.5;
          }).map((other) => other.className);
          const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button;
          return {page: innerWidth, width: Math.round(box.width), left: Math.round(box.left), top: Math.round(box.top), covers, hit};
        });
        console.log(`      ${JSON.stringify(place)}`);
        expect(place).toMatchObject({covers: [], hit: true});
        expect(place.width).toBeGreaterThan(20);
      }
    } finally {
      await browser.setWindowSize(before.width, before.height);
    }
    expect(await browser.execute(() => window.__opened)).toEqual([]);
    await button.click();
    await browser.waitUntil(async () => browser.execute(() => window.__opened.length === 1), {timeout: 5000});
    const [address] = await browser.execute(() => window.__opened);
    const body = new URL(address).searchParams.get('body');
    expect(address).toMatch(/^https:\/\/github\.com\/Nawid3333\/FastStream\/issues\/new\?title=/);
    expect(body).toMatch(/failed: 127\.0\.0\.1:\d+.*HTTP 404/);
    expect(body).toContain('shown: ');
    expect(address).not.toContain('secret');
  });

  it('takes the failed parts\' message down on its click, while the downloads are paused too', async function() {
    await openPlayer(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/hls-ts/index.m3u8`);
    await browser.waitUntil(async () => browser.execute(() => window.fastStream?.interfaceController?.progressBar.getFragmentCounts().total > 0),
        {timeout: 30000, interval: 200, timeoutMsg: 'the video never had parts'});
    const shown = () => browser.execute(() => ['.reset_failed', '.report_problem'].map((name) => getComputedStyle(document.querySelector(name)).display !== 'none'));
    await browser.execute(() => {
      const client = window.fastStream;
      Object.values(client.fragmentsStore).flat().filter(Boolean)[0].status = 4; // DownloadStatus.DOWNLOAD_FAILED
      client.interfaceController.updateFragmentsLoaded();
      client.interfaceController.showControlBarTemporarily(30000);
    });
    expect(await shown()).toEqual([true, true]);
    await browser.execute(() => {
      window.fastStream.downloadManager.pause();
    });
    await (await browser.$('.reset_failed')).click();
    expect(await shown()).toEqual([false, false]);
  });

  it('shows the load error for a javascript: source, which never reaches the video', async function() {
    // CodeQL's js/xss: the address went to video.src unchecked (DirectVideoPlayer).
    await openPlayer('javascript:document.title=%22ran%22');
    let state = {};
    await browser.waitUntil(async () => {
      state = await browser.execute(() => ({
        failed: !!window.fastStream?.interfaceController?.failed,
        sources: [...document.querySelectorAll('video, audio')].map((media) => media.getAttribute('src') || ''),
        title: document.title,
      }));
      return state.failed;
    }, {timeout: 30000, interval: 250}).catch(() => {});
    expect(state.failed).toBe(true);
    expect(state.sources.filter((src) => src !== '')).toEqual([]);
    expect(state.title).not.toBe('ran');
  });
});
