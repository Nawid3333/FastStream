// The player's controls: the volume block's keys and its gain, a file dropped on the
// player, and the messages the save controls show.
//
// Each case hands the player its source as main.mjs does, with autoplay and remembered positions
// off.
import {browser, expect} from '@wdio/globals';
import fs from 'node:fs';

const mp4Url = () => `${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/sample.mp4`;
const hlsUrl = () => `${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/hls-ts/index.m3u8`;
// An HLS source whose manifest never loads, so its video never gets a duration.
const missingUrl = () => `${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/missing/stream.m3u8`;
const dashUrl = () => `${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/dash-template/manifest.mpd`;
const en = JSON.parse(fs.readFileSync(new URL('../../../chrome/_locales/en/messages.json', import.meta.url), 'utf8'));

/**
 * Opens the player with no source, autoplay and remembered positions off.
 * @return {Promise<void>}
 */
async function openEmptyPlayer() {
  await browser.url(`/player/index.html?t=${Date.now()}`);
  await browser.waitUntil(async () => browser.execute(() => !!window.fastStream),
      {timeout: 30000, timeoutMsg: 'the player never started'});
  // main.mjs applies the stored options once the client exists, which would undo the
  // overrides below; it sets optionsApplied when it has.
  await browser.waitUntil(async () => browser.execute(() => !!window.fastStream.optionsApplied),
      {timeout: 30000, timeoutMsg: 'the player options never loaded'});
  await browser.execute(() => {
    window.fastStream.options.autoPlay = false;
    window.fastStream.options.storeProgress = false;
  });
}

/**
 * Hands the player a source, as main.mjs does for a URL in the page's hash.
 * @param {string} url - The source.
 * @return {Promise<void>}
 */
async function addSource(url) {
  const error = await browser.execute((url) => new Promise((done) => {
    Promise.all([import('/player/VideoSource.mjs'), import('/player/utils/URLUtils.mjs')])
        .then(([{VideoSource}, {URLUtils}]) => {
          window.fastStream.addSource(new VideoSource(url, {}, URLUtils.getModeFromURL(url)), true);
          done(null);
        }).catch((e) => done(String(e)));
  }), url);
  expect(error).toBe(null);
}

/**
 * Waits until the video the player shows has a frame to show.
 * @return {Promise<void>}
 */
async function waitForPicture() {
  await browser.waitUntil(async () => browser.execute(() => {
    const client = window.fastStream;
    return !!client.player && client.duration > 0 && client.currentVideo?.readyState >= 2;
  }), {timeout: 30000, timeoutMsg: 'the video never loaded'});
}

/**
 * Presses a key on the focused volume block, as the keyboard would: the event starts
 * there and bubbles up through the player.
 * @param {string} key - The key, which is also its code for the arrows.
 * @return {Promise<{volume: number, currentTime: number}>} The state a moment later.
 */
async function pressOnVolumeBlock(key) {
  await browser.execute((key) => {
    const block = document.querySelector('.mainplayer .volume_block');
    block.focus();
    block.dispatchEvent(new KeyboardEvent('keydown', {key, code: key, bubbles: true, cancelable: true}));
  }, key);
  // A seek lands a moment later.
  await browser.pause(300);
  return browser.execute(() => ({volume: window.fastStream.volume, currentTime: window.fastStream.currentTime}));
}

/**
 * Reads a value until it passes a check or the time is up, and gives the last one read:
 * the player redraws on its own time after a seek or a switch, later on a busy machine.
 * @param {function(): Promise<*>} read - Reads the value.
 * @param {function(*): boolean} check - Whether it is the one waited for.
 * @param {number} [timeout] - How long to wait, in ms.
 * @return {Promise<*>}
 */
async function settle(read, check, timeout = 10000) {
  let value;
  await browser.waitUntil(async () => check(value = await read()), {timeout, interval: 100}).catch(() => {});
  return value;
}

describe('Player controls', function() {
  it('raises the volume from the volume block past 100%, as the volume keys do', async function() {
    // The block's ArrowRight capped the volume at 100%, so above that it lowered it.
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    await browser.execute(() => {
      window.fastStream.volume = 2;
    });
    const state = await pressOnVolumeBlock('ArrowRight');
    console.log('      after ArrowRight:', JSON.stringify(state));
    expect(state.volume).toBeCloseTo(2.1, 5);
  });

  it('lowers the volume from the volume block without seeking the video', async function() {
    // The block's ArrowLeft went on to the player's own ArrowLeft, a seek back.
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    await browser.execute(() => {
      window.fastStream.volume = 1;
      window.fastStream.currentTime = 6;
    });
    await browser.pause(300);
    const state = await pressOnVolumeBlock('ArrowLeft');
    console.log('      after ArrowLeft:', JSON.stringify(state));
    expect(state.volume).toBeCloseTo(0.9, 5);
    expect(state.currentTime).toBeCloseTo(6, 1);
  });

  it('sets the volume to 100% at once', async function() {
    // The gain node goes 200 ms after the volume is back at 100 %; until then it keeps the old
    // volume.
    await openEmptyPlayer();
    const gains = await browser.execute(() => new Promise((done) => {
      (async () => {
        const client = window.fastStream;
        const gain = () => Math.round((client.audioOutput.gain.gainNode?.gain.value ?? 1) * 100) / 100;
        const out = [];
        for (const from of [0.5, 1.5]) {
          client.volume = from;
          await new Promise((resolve) => setTimeout(resolve, 300));
          const before = gain();
          client.volume = 1;
          out.push({before, after: gain()});
        }
        return out;
      })().then(done, (e) => done({error: String(e)}));
    }));
    expect(gains).toEqual([{before: 0.5, after: 1}, {before: 1.5, after: 1}]);
  });

  it('plays a video dropped together with a .json that is not JSON', async function() {
    // The .json threw, and the drop ended there, video and all.
    await openEmptyPlayer();
    const error = await browser.execute((url) => new Promise((done) => {
      fetch(url).then((response) => response.blob()).then((blob) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File(['{not json'], 'notes.json', {type: 'application/json'}));
        dataTransfer.items.add(new File([blob], 'dropped.mp4', {type: 'video/mp4'}));
        document.querySelector('.mainplayer').dispatchEvent(
            new DragEvent('drop', {dataTransfer, bubbles: true, cancelable: true}));
        done(null);
      }).catch((e) => done(String(e)));
    }), mp4Url());
    expect(error).toBe(null);
    await waitForPicture();
    const identifier = await browser.execute(() => window.fastStream.source?.identifier);
    expect(identifier).toMatch(/^dropped\.mp4size\d+$/);
  });

  it('opens the timeline quietly on a video that has no duration yet', async function() {
    // The timeline drew itself every frame with the video's NaN duration, which threw.
    await openEmptyPlayer();
    await addSource(missingUrl());
    await browser.waitUntil(async () => browser.execute(() => !!window.fastStream.currentVideo),
        {timeout: 10000, timeoutMsg: 'the player never started'});
    await browser.execute(() => {
      window.__errors = [];
      window.addEventListener('error', (e) => window.__errors.push(String(e.message)));
      window.fastStream.interfaceController.showControlBar();
      window.fastStream.interfaceController.openTimeline();
    });
    await browser.pause(1000);
    const state = await browser.execute(() => ({
      errors: window.__errors.slice(0, 3),
      count: window.__errors.length,
      started: window.fastStream.interfaceController.fineTimeControls.started,
      duration: window.fastStream.currentVideo?.duration,
    }));
    console.log('      state:', JSON.stringify(state));
    expect(state.started).toBe(true);
    expect(state.count).toBe(0);
  });

  // Let go outside the player, a drag on the bar never ended: every later move seeked, and
  // the next click played the video.
  it('ends a drag on the bar on a move with no button held, and on a reset', async function() {
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    const drag = () => browser.execute(() => {
      const bar = document.querySelector('.mainplayer .fluid_controls_progress_container');
      const box = bar.getBoundingClientRect();
      bar.dispatchEvent(new MouseEvent('mousedown', {
        button: 0,
        buttons: 1,
        bubbles: true,
        clientX: box.left + box.width / 2,
        clientY: box.top + box.height / 2,
      }));
      return window.fastStream.interfaceController.progressBar.isSeeking;
    });
    expect(await drag()).toBe(true);
    const after = await browser.execute(() => {
      const container = document.querySelector('.mainplayer');
      const box = container.getBoundingClientRect();
      container.dispatchEvent(new MouseEvent('mousemove', {
        buttons: 0,
        bubbles: true,
        clientX: box.left + 5,
        clientY: box.top + 5,
      }));
      const time = window.fastStream.currentTime;
      container.dispatchEvent(new MouseEvent('mousemove', {
        buttons: 0,
        bubbles: true,
        clientX: box.left + box.width - 5,
        clientY: box.top + 5,
      }));
      return {
        seeking: window.fastStream.interfaceController.progressBar.isSeeking,
        time,
        later: window.fastStream.currentTime,
      };
    });
    expect(after.seeking).toBe(false);
    expect(after.later).toBe(after.time);

    // A drag paused the playing video; a reset (a new video) during it played it again.
    await browser.execute(() => window.fastStream.play());
    await browser.waitUntil(async () => browser.execute(() => !window.fastStream.paused), {timeout: 10000});
    expect(await drag()).toBe(true);
    expect(await browser.execute(() => {
      window.fastStream.interfaceController.progressBar.reset();
      return {seeking: window.fastStream.interfaceController.progressBar.isSeeking, paused: window.fastStream.paused};
    })).toEqual({seeking: false, paused: true});
  });

  it('does not carry the previous video\'s failed-fragments button over', async function() {
    // hidden also without fragments to count
    await openEmptyPlayer();
    await addSource(hlsUrl());
    await waitForPicture();
    const shown = await browser.execute(() => new Promise((done) => {
      import('/player/enums/DownloadStatus.mjs').then(({DownloadStatus}) => {
        const client = window.fastStream;
        // A fragment that failed to download, as a network error leaves it.
        client.getFragments(client.getCurrentVideoLevelID()).find((fragment) => fragment).status = DownloadStatus.DOWNLOAD_FAILED;
        client.interfaceController.updateFragmentsLoaded();
        done(document.querySelector('.mainplayer .reset_failed').style.display !== 'none');
      }).catch((e) => done('failed: ' + e));
    }));
    expect(shown).toBe(true);
    // Its "all buffered" said too: the next video, buffered from the start, said nothing.
    await browser.execute(() => {
      window.fastStream.interfaceController.shownDownloadComplete = true;
    });
    await addSource(missingUrl());
    const after = await settle(() => browser.execute(() => document.querySelector('.mainplayer .reset_failed').style.display),
        (display) => display === 'none');
    console.log('      after the switch, display:', JSON.stringify(after));
    expect(after).toBe('none');
    expect(await browser.execute(() => window.fastStream.interfaceController.shownDownloadComplete)).toBe(false);
  });

  it('shows the next video\'s time, not the previous one\'s', async function() {
    // the bar and time redraw for a video that never loads
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    await browser.execute(() => {
      window.fastStream.currentTime = 8;
    });
    const read = () => browser.execute(() => ({
      width: document.querySelector('.mainplayer .fluid_controls_currentprogress').style.width,
      label: document.querySelector('.mainplayer .fluid_control_duration').textContent,
      time: window.fastStream.state.currentTime,
    }));
    const before = await settle(read, (state) => parseFloat(state.width) > 50);
    console.log('      before the switch:', JSON.stringify(before));
    expect(parseFloat(before.width)).toBeGreaterThan(50);
    await addSource(missingUrl());
    const after = await settle(read, (state) => state.width === '0%' && state.label.startsWith('00:00 /') && state.time === 0);
    console.log('      after the switch:', JSON.stringify(after));
    expect(after.width).toBe('0%');
    expect(after.label.startsWith('00:00 /')).toBe(true);
    expect(after.time).toBe(0);
  });

  it('can be used from the keyboard: the big play button, the volume slider', async function() {
    // Tab skipped the big play button, and the volume slider had no value for a screen
    // reader.
    await openEmptyPlayer();
    const big = await browser.execute(() => {
      const circle = document.querySelector('.mainplayer .fluid_control_playpause_big_circle');
      return {tabIndex: circle.tabIndex, role: circle.getAttribute('role')};
    });
    expect(big).toEqual({tabIndex: 0, role: 'button'});

    await addSource(mp4Url());
    await waitForPicture();
    await browser.execute(() => {
      window.fastStream.volume = 1.5;
    });

    const slider = await browser.execute(() => {
      const block = document.querySelector('.mainplayer .volume_block');
      return ['role', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext'].map((name) => block.getAttribute(name));
    });
    expect(slider).toEqual(['slider', '0', '300', '150', '150%']);
  });

  it('copies a link from the time readout without the login headers', async function() {
    // The copied link held the page's Cookie and Authorization in its query.
    await openEmptyPlayer();
    const error = await browser.execute((url) => new Promise((done) => {
      Promise.all([import('/player/VideoSource.mjs'), import('/player/utils/URLUtils.mjs')])
          .then(([{VideoSource}, {URLUtils}]) => {
            const headers = {Cookie: 'session=secret', Authorization: 'Bearer secret', Referer: 'https://site.example/'};
            window.fastStream.addSource(new VideoSource(url, headers, URLUtils.getModeFromURL(url)), true);
            done(null);
          }).catch((e) => done(String(e)));
    }), mp4Url());
    expect(error).toBe(null);
    await waitForPicture();
    // The copy goes through navigator.clipboard (WebUtils.copyText), asynchronously; caught
    // there, and at the old execCommand way it falls back to, should the first refuse.
    const {copied, via} = await browser.execute(() => new Promise((done) => {
      const clipboard = navigator.clipboard;
      const writeText = clipboard.writeText;
      const execCommand = document.execCommand;
      let finished = false;
      const finish = (result) => {
        if (finished) return;
        finished = true;
        clipboard.writeText = writeText;
        document.execCommand = execCommand;
        done(result);
      };
      clipboard.writeText = async (text) => finish({copied: text, via: 'clipboard'});
      document.execCommand = (command) => {
        finish({copied: document.activeElement.value, via: command});
        return true;
      };
      setTimeout(() => finish({copied: null, via: 'nothing within 5 s'}), 5000);
      document.querySelector('.mainplayer .fluid_control_duration').click();
    }));
    console.log('      copied:', copied, 'via', via);
    expect(via).toBe('clipboard');
    const headers = JSON.parse(new URL(copied).searchParams.get('faststream-headers'));
    expect(headers).toEqual({referer: 'https://site.example/'});
    expect(copied).not.toContain('secret');
  });

  it('does not carry the previous video\'s next-video banner over', async function() {
    // taken down before the next video has a duration
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    const banner = () => browser.execute(() => document.querySelector('.mainplayer .next_video_button').style.display);
    await browser.execute(() => {
      const client = window.fastStream;
      // The next video in a playlist, whose banner comes up for the countdown's last seconds.
      client.options.autoplayNext = true;
      client.hasNextVideo = () => true;
      client.currentTime = 8;
    });
    expect(await settle(banner, (display) => display === '')).toBe('');
    await addSource(missingUrl());
    expect(await settle(banner, (display) => display === 'none')).toBe('none');
  });

  it('counts down as long as the options say, and its cross stops autoplay for the tab, not the saved setting', async function() {
    // His choice: a countdown before the next episode, which can be stopped.
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    const read = () => browser.execute(() => ({
      banner: document.querySelector('.mainplayer .next_video_button').style.display,
      cancel: document.querySelector('.mainplayer .next_video_cancel').style.display,
      autoplay: window.fastStream.options.autoplayNext,
      session: sessionStorage.getItem('autoplayStopped'),
      saved: JSON.parse(localStorage.getItem('options') || '{}').autoplayNext ?? null,
    }));
    await browser.execute(() => {
      sessionStorage.removeItem('autoplayStopped');
      const client = window.fastStream;
      client.options.autoplayNext = true;
      client.options.autoplayCountdown = 0;
      client.hasNextVideo = () => true;
      client.currentTime = client.duration - 2;
    });
    // 0: no countdown, the next video comes at the end.
    await browser.pause(1000);
    const savedBefore = (await read()).saved;
    expect(await read()).toEqual({banner: 'none', cancel: 'none', autoplay: true, session: null, saved: savedBefore});

    await browser.execute(() => {
      window.fastStream.options.autoplayCountdown = 5;
      window.fastStream.currentTime = window.fastStream.duration - 3;
    });
    expect(await settle(read, (r) => r.banner === '')).toEqual({
      banner: '',
      cancel: '',
      autoplay: true,
      session: null,
      saved: savedBefore,
    });
    await browser.execute(() => document.querySelector('.mainplayer .next_video_cancel').click());
    expect(await settle(read, (r) => r.banner === 'none')).toEqual({
      banner: 'none',
      cancel: 'none',
      autoplay: false,
      session: 'true',
      saved: savedBefore,
    });
    await browser.execute(() => sessionStorage.removeItem('autoplayStopped'));
  });

  it('turns autoplay next on and off with its switch, which is always in the bar, and saves it', async function() {
    // Autoplay's switch is a tool of its own, there also where no next link was found.
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    const read = () => browser.execute(() => {
      const shown = (el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
      const toggle = document.querySelector('.mainplayer .fluid_autoplay_switch');
      const play = shown(toggle.querySelector('.fluid_autoplay_play'));
      const pause = shown(toggle.querySelector('.fluid_autoplay_pause'));
      return {
        shown: shown(toggle),
        next: shown(document.querySelector('.mainplayer .fluid_button_next')),
        icon: play && !pause ? 'play' : pause && !play ? 'pause' : 'both or none',
        checked: toggle.getAttribute('aria-checked'),
        option: window.fastStream.options.autoplayNext,
        session: sessionStorage.getItem('autoplayStopped'),
        saved: JSON.parse(localStorage.getItem('options') || '{}').autoplayNext ?? null,
        badge: document.querySelector('.mainplayer .nextvideo_banner').style.display,
      };
    });
    await browser.execute(() => {
      sessionStorage.removeItem('autoplayStopped');
      // Saved off, and an older build's value for the tab, which the saved setting wins over.
      sessionStorage.setItem('autoplayNext', 'true');
      localStorage.setItem('options', JSON.stringify({...JSON.parse(localStorage.getItem('options') || '{}'), autoplayNext: false}));
      window.fastStream.options.autoplayNext = false;
      window.fastStream.interfaceController.updateAutoNextIndicator();
      window.fastStream.hasNextVideo = () => false;
      window.fastStream.interfaceController.updateToolVisibility();
    });
    // No next link known: the next button is gone, the switch is not.
    expect(await read()).toEqual({
      shown: true,
      next: false,
      icon: 'pause',
      checked: 'false',
      option: false,
      session: null,
      saved: false,
      badge: 'none',
    });

    await (await browser.$('.mainplayer .fluid_autoplay_switch')).click();
    expect(await settle(read, (r) => r.saved === true)).toEqual({
      shown: true,
      next: false,
      icon: 'play',
      checked: 'true',
      option: true,
      session: null,
      saved: true,
      badge: '',
    });

    await browser.execute(() => {
      window.fastStream.hasNextVideo = () => true;
      window.fastStream.interfaceController.updateToolVisibility();
    });
    expect(await read()).toEqual({
      shown: true,
      next: true,
      icon: 'play',
      checked: 'true',
      option: true,
      session: null,
      saved: true,
      badge: '',
    });

    // Space presses a control only with keyboard focus (focusVisible); after a mouse click it is
    // play/pause.
    await browser.execute(() => /** @type {HTMLElement} */ (document.querySelector('.mainplayer .fluid_autoplay_switch'))
        .focus(/** @type {FocusOptions} */ ({focusVisible: true})));
    // main.mjs reloads the options after the save, and setOptions then reads the tab's old value too.
    await browser.execute(() => {
      window.fastStream.optionsApplied = false;
    });
    await browser.keys([' ']);
    await browser.waitUntil(async () => browser.execute(() => !!window.fastStream.optionsApplied),
        {timeout: 10000, timeoutMsg: 'the player never loaded the saved options again'});
    expect(await settle(read, (r) => r.saved === false)).toEqual({
      shown: true,
      next: true,
      icon: 'pause',
      checked: 'false',
      option: false,
      session: null,
      saved: false,
      badge: 'none',
    });
    await browser.execute(() => sessionStorage.removeItem('autoplayNext'));
  });

  it('goes on to the next video when the stream gets stuck in its last seconds', async function() {
    // A last fragment that never comes (a 404) does not hold the video before its end
    // (FastStreamClient.watchEndStall).
    const dir = new URL('../fixtures/hls-ts/', import.meta.url);
    const playlist = fs.readFileSync(new URL('index.m3u8', dir), 'utf8')
        .replace('#EXT-X-ENDLIST', '#EXTINF:2.000000,\nseg-missing.ts\n#EXT-X-ENDLIST');
    fs.writeFileSync(new URL('missing-last.m3u8', dir), playlist);
    try {
      await openEmptyPlayer();
      await addSource(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/hls-ts/missing-last.m3u8`);
      await waitForPicture();
      await browser.execute(() => {
        const client = window.fastStream;
        client.options.autoplayNext = true;
        client.hasNextVideo = () => true;
        window.__next = [];
        client.nextVideo = () => window.__next.push(Math.round(client.currentTime * 10) / 10);
        client.currentTime = client.duration - 4.5;
        client.play();
      });
      await browser.waitUntil(() => browser.execute(() => window.__next.length > 0),
          {timeout: 20000, timeoutMsg: 'the player hung before the missing last fragment'});
      const at = await browser.execute(() => ({next: window.__next, duration: window.fastStream.duration}));
      // Where the media ends, short of the duration the playlist promised.
      expect(at.next).toHaveLength(1);
      expect(at.duration - at.next[0]).toBeGreaterThan(1);
    } finally {
      fs.rmSync(new URL('missing-last.m3u8', dir), {force: true});
    }
  });

  it('shows the picture in the aspect ratio chosen, stretched, or as it is', async function() {
    // a 4:3 show without bars beside it
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    const box = (ratio) => browser.execute((ratio) => {
      const client = window.fastStream;
      if (ratio === 'cycle') {
        client.keybindManager.emit('CycleAspectRatio');
      } else {
        client.options.videoAspectRatio = ratio;
        client.updateVideoTransform();
      }
      const video = client.player.getVideo();
      const outer = video.parentElement.getBoundingClientRect();
      const inner = video.getBoundingClientRect();
      return {
        ratio: client.options.videoAspectRatio,
        fit: video.style.objectFit,
        width: Math.round(inner.width),
        height: Math.round(inner.height),
        outerWidth: Math.round(outer.width),
        outerHeight: Math.round(outer.height),
        left: Math.round(inner.left - outer.left),
        right: Math.round(outer.right - inner.right),
        top: Math.round(inner.top - outer.top),
        bottom: Math.round(outer.bottom - inner.bottom),
      };
    }, ratio);

    const auto = await box('auto');
    expect(auto.fit).toBe('');
    expect([auto.width, auto.height]).toEqual([auto.outerWidth, auto.outerHeight]);
    // The test's player is wider than 4:3: the box is its full height, centered.
    expect(auto.outerWidth / auto.outerHeight).toBeGreaterThan(4 / 3);

    const fourThree = await box('4:3');
    expect(fourThree.fit).toBe('fill');
    expect(fourThree.height).toBe(fourThree.outerHeight);
    expect(Math.abs(fourThree.width / fourThree.height - 4 / 3)).toBeLessThan(0.02);
    expect(Math.abs(fourThree.left - fourThree.right)).toBeLessThanOrEqual(1);

    const stretch = await box('stretch');
    expect(stretch.fit).toBe('fill');
    expect([stretch.width, stretch.height]).toEqual([stretch.outerWidth, stretch.outerHeight]);

    // The key goes on round to auto, the video's own again.
    expect((await box('cycle')).ratio).toBe('auto');
    expect((await box('cycle')).ratio).toBe('16:9');
  });

  it('says the archive failed when it could not be written', async function() {
    // The status line said "Unreachable Error".
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    const message = await browser.execute(() => new Promise((done) => {
      import('/player/utils/FastStreamArchiveUtils.mjs').then(async ({FastStreamArchiveUtils}) => {
        FastStreamArchiveUtils.writeFSAToStream = () => Promise.reject(new Error('no archive here'));
        const interfaceController = window.fastStream.interfaceController;
        await interfaceController.saveManager.dumpBuffer('probe');
        done(interfaceController.statusManager.statusMessages.get('save-video').message);
      }).catch((e) => done('failed: ' + e));
    }));
    expect(message).toBe(en.player_archiver_fail.message);
  });

  it('loads a source set again whose manifest was asked for while the reset had no downloaders', async function() {
    // The same source set again (reloadWithoutFailedCodec) with a request in the reset's gap still
    // loads.
    await openEmptyPlayer();
    await addSource(dashUrl());
    await waitForPicture();
    const playable = () => browser.execute(() => (window.fastStream?.player?.getVideo?.()?.readyState || 0) >= 2);
    for (let i = 0; i < 2; i++) {
      const gap = await browser.execute((url) => {
        const client = window.fastStream;
        const downloads = client.downloadManager;
        client.setSource(client.source, []).catch(() => {});
        const downloaders = downloads.downloaders.length;
        // dash.js asks for a manifest with responseType ''.
        downloads.getFile({url, responseType: ''}, {onSuccess() {}, onFail() {}, onAbort() {}});
        return {downloaders, queued: downloads.queue.length};
      }, dashUrl());
      // The gap the request has to land in, or this checks nothing.
      expect(gap).toEqual({downloaders: 0, queued: 1});
      const loaded = await settle(playable, (value) => value === true, 15000);
      const queue = await browser.execute(() => window.fastStream.downloadManager.queue.length);
      console.log(`      reload ${i + 1}:`, JSON.stringify({loaded, queue}));
      expect(loaded).toBe(true);
    }
  });

  it('redraws a short video\'s time every frame while it plays, and not while it is paused', async function() {
    // A video under five minutes is redrawn at each of its frames (requestVideoFrameCallback),
    // so its bar moves smoothly. The loop ran on at 60 a second while the video sat paused.
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    // Time updates per second against the loop's rounds, not the clock: CI's headless Linux shows
    // far fewer frames.
    const perSecond = () => browser.execute(() => new Promise((done) => {
      const client = window.fastStream;
      const video = client.player.getVideo();
      const updateTime = client.updateTime;
      let calls = 0;
      let timeupdates = 0;
      let frames = 0;
      let counting = true;
      client.updateTime = function(...args) {
        calls++;
        return updateTime.apply(this, args);
      };
      const onTimeupdate = () => {
        timeupdates++;
      };
      video.addEventListener('timeupdate', onTimeupdate);
      const onFrame = () => {
        if (!counting) return;
        frames++;
        video.requestVideoFrameCallback(onFrame);
      };
      video.requestVideoFrameCallback(onFrame);
      setTimeout(() => {
        counting = false;
        delete client.updateTime;
        video.removeEventListener('timeupdate', onTimeupdate);
        done({calls, timeupdates, frames});
      }, 1000);
    }));
    const paused = await perSecond();
    await browser.execute(() => {
      window.fastStream.play();
    });
    await settle(() => browser.execute(() => window.fastStream.player.getVideo().paused), (value) => value === false);
    const playing = await perSecond();
    await browser.execute(() => {
      window.fastStream.pause();
    });
    await browser.pause(300);
    const pausedAgain = await perSecond();
    console.log('      time updates and frames per second:', JSON.stringify({paused, playing, pausedAgain}));
    expect(paused.calls).toBeLessThan(5);
    // A round of the loop for every frame shown, beyond the timeupdates (a frame and a
    // timeupdate may each land just after the count's end). The video plays: some frames came.
    expect(playing.frames).toBeGreaterThanOrEqual(3);
    expect(playing.calls - playing.timeupdates).toBeGreaterThanOrEqual(playing.frames - 2);
    expect(pausedAgain.calls).toBeLessThan(5);
  });

  it('pauses on a click at once where the double click does nothing, and two clicks there play on', async function() {
    // Nothing waits for a double click that does nothing (ClickSequence).
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    await browser.execute(() => {
      Object.assign(window.fastStream.options,
          {singleClickAction: 'playpause', doubleClickAction: 'nothing'});
      window.fastStream.play();
    });
    await settle(() => browser.execute(() => window.fastStream.player.getVideo().paused), (value) => value === false);
    // When the click came and when the video paused, on the page's own clock.
    await browser.execute(() => {
      const times = window.__clickTimes = {};
      document.querySelector('.mainplayer .video-container').addEventListener('click', () => {
        times.click ??= performance.now();
      }, true);
      window.fastStream.player.getVideo().addEventListener('pause', () => {
        times.pause ??= performance.now();
      });
    });
    const container = await browser.$('.mainplayer .video-container');
    await browser.action('pointer').move({origin: container}).down().up().perform();
    const times = await settle(() => browser.execute(() => window.__clickTimes), (t) => t.pause !== undefined, 3000);
    console.log('      click to pause:', Math.round(times.pause - times.click), 'ms');
    expect(times.click).toBeDefined();
    expect(times.pause - times.click).toBeLessThan(150);

    // A double click (here with nothing of its own): the pause goes back, the video plays on.
    await browser.execute(() => window.fastStream.play());
    await settle(() => browser.execute(() => window.fastStream.player.getVideo().paused), (value) => value === false);
    await browser.pause(400);
    await browser.action('pointer').move({origin: container}).down().up().pause(80).down().up().perform();
    await browser.pause(600);
    expect(await browser.execute(() => window.fastStream.player.getVideo().paused)).toBe(false);
  });

  it('follows the browser\'s click count: two clicks 450 ms apart, fullscreen and playing on', async function() {
    // Two clicks 320 ms apart, a double click to Windows (500 ms), were two single ones here: a pause and a play.
    // WebDriver's clicks get its own count, on Linux too (GTK's double-click time is 400 ms): the system's own
    // counts were measured with real X11 clicks (docs/notes/keybinds.md).
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    await browser.execute(() => {
      Object.assign(window.fastStream.options,
          {singleClickAction: 'playpause', doubleClickAction: 'fullscreen'});
      window.fastStream.play();
    });
    await settle(() => browser.execute(() => window.fastStream.player.getVideo().paused), (value) => value === false);
    await browser.pause(400);
    const container = await browser.$('.mainplayer .video-container');
    await browser.action('pointer').move({origin: container}).down().up().pause(450).down().up().perform();
    const state = await settle(() => browser.execute(() => ({
      fullscreen: !!document.fullscreenElement,
      paused: window.fastStream.player.getVideo().paused,
    })), (value) => value.fullscreen, 3000);
    expect(state).toEqual({fullscreen: true, paused: false});
    await browser.execute(() => document.exitFullscreen());
    await settle(() => browser.execute(() => !document.fullscreenElement), (value) => value, 3000);
  });

  it('goes fullscreen on a double click\'s second press, before the button is let go', async function() {
    // The system's own double click comes on the second press; the click event only on the release.
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    await browser.execute(() => {
      Object.assign(window.fastStream.options, {singleClickAction: 'playpause', doubleClickAction: 'fullscreen'});
      window.fastStream.play();
      const times = window.__pressTimes = {downs: [], ups: []};
      const container = document.querySelector('.mainplayer .video-container');
      container.addEventListener('mousedown', () => times.downs.push(performance.now()), true);
      container.addEventListener('mouseup', () => times.ups.push(performance.now()), true);
      const controller = window.fastStream.interfaceController;
      const toggle = controller.fullscreenToggle;
      controller.fullscreenToggle = function(...args) {
        times.fullscreen ??= performance.now();
        return toggle.apply(this, args);
      };
    });
    await settle(() => browser.execute(() => window.fastStream.player.getVideo().paused), (value) => value === false);
    await browser.pause(400);
    const container = await browser.$('.mainplayer .video-container');
    // The second press held 250 ms.
    await browser.action('pointer').move({origin: container}).down().up().pause(120).down().pause(250).up().perform();
    const times = await settle(() => browser.execute(() => window.__pressTimes),
        (t) => t.ups.length === 2 && t.fullscreen !== undefined, 3000);
    console.log('      second press to fullscreen:', Math.round(times.fullscreen - times.downs[1]), 'ms, release',
        Math.round(times.ups[1] - times.downs[1]), 'ms after the press');
    expect(times.fullscreen).toBeLessThan(times.ups[1]);
    const state = await settle(() => browser.execute(() => ({
      fullscreen: !!document.fullscreenElement,
      paused: window.fastStream.player.getVideo().paused,
    })), (value) => value.fullscreen, 3000);
    expect(state).toEqual({fullscreen: true, paused: false});
    await browser.execute(() => document.exitFullscreen());
    await settle(() => browser.execute(() => !document.fullscreenElement), (value) => value, 3000);
  });

  it('waits for a double click: fullscreen without a pause, a click pauses after the wait', async function() {
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    await browser.execute(() => {
      Object.assign(window.fastStream.options,
          {singleClickAction: 'playpause', doubleClickAction: 'fullscreen'});
      window.fastStream.play();
    });
    await settle(() => browser.execute(() => window.fastStream.player.getVideo().paused), (value) => value === false);
    await browser.pause(400);
    await browser.execute(() => {
      const times = window.__waitTimes = {pauses: 0};
      document.querySelector('.mainplayer .video-container').addEventListener('click', () => {
        times.click = performance.now();
      }, true);
      window.fastStream.player.getVideo().addEventListener('pause', () => {
        times.pauses++;
        times.pause = performance.now();
      });
    });
    const container = await browser.$('.mainplayer .video-container');
    await browser.action('pointer').move({origin: container}).down().up().pause(120).down().up().perform();
    const state = await settle(() => browser.execute(() => ({
      fullscreen: !!document.fullscreenElement,
      paused: window.fastStream.player.getVideo().paused,
    })), (value) => value.fullscreen, 3000);
    await browser.pause(600);
    expect(state).toEqual({fullscreen: true, paused: false});
    expect(await browser.execute(() => window.__waitTimes.pauses)).toBe(0);
    await browser.execute(() => document.exitFullscreen());
    await settle(() => browser.execute(() => !document.fullscreenElement), (value) => value, 3000);

    await browser.pause(800);
    await browser.action('pointer').move({origin: container}).down().up().perform();
    const times = await settle(() => browser.execute(() => window.__waitTimes), (t) => t.pauses === 1, 3000);
    console.log('      click to pause:', Math.round(times.pause - times.click), 'ms');
    expect(times.pause - times.click).toBeGreaterThanOrEqual(250);
    expect(times.pause - times.click).toBeLessThan(800);
  });

  it('leaves a video that has not started paused on a double click, on the big play button and beside it', async function() {
    // A click while the big play button showed played at once, and the double click went fullscreen with it playing.
    await openEmptyPlayer();
    await addSource(mp4Url());
    await waitForPicture();
    await browser.execute(() => {
      Object.assign(window.fastStream.options, {singleClickAction: 'playpause', doubleClickAction: 'fullscreen'});
      const seen = window.__bigPlay = {plays: 0, pressed: []};
      window.fastStream.player.getVideo().addEventListener('play', () => seen.plays++);
      document.addEventListener('mousedown', (e) => seen.pressed.push(
          e.target.closest('.fluid_control_playpause_big_circle') ? 'button' :
          e.target.closest('.video-container') ? 'video' : e.target.className), true);
    });
    const circle = await browser.$('.mainplayer .fluid_control_playpause_big_circle');
    const container = await browser.$('.mainplayer .video-container');
    for (const [where, origin, x] of [['button', circle, 0], ['video', container, -150]]) {
      await browser.action('pointer').move({origin, x, y: 0}).down().up().pause(120).down().up().perform();
      await settle(() => browser.execute(() => !!document.fullscreenElement), (value) => value, 3000);
      await browser.pause(600);
      const state = await browser.execute(() => ({
        fullscreen: !!document.fullscreenElement,
        paused: window.fastStream.player.getVideo().paused,
        plays: window.__bigPlay.plays,
        bigButton: window.fastStream.interfaceController.isBigPlayButtonVisible(),
        pressed: window.__bigPlay.pressed.splice(0),
      }));
      expect(state).toEqual({fullscreen: true, paused: true, plays: 0, bigButton: true, pressed: [where, where]});
      await browser.execute(() => document.exitFullscreen());
      await settle(() => browser.execute(() => !document.fullscreenElement), (value) => value, 3000);
      await browser.pause(400);
    }
  });

  it('starts a video that has not started on a click on the big play button after the double-click wait, at once from the keyboard', async function() {
    for (const by of ['click', 'Enter']) {
      await openEmptyPlayer();
      await addSource(mp4Url());
      await waitForPicture();
      await browser.execute(() => {
        Object.assign(window.fastStream.options, {singleClickAction: 'playpause', doubleClickAction: 'fullscreen'});
        const times = window.__startTimes = {};
        const circle = document.querySelector('.mainplayer .fluid_control_playpause_big_circle');
        circle.addEventListener('click', () => times.press ??= performance.now(), true);
        circle.addEventListener('keydown', () => times.press ??= performance.now(), true);
        window.fastStream.player.getVideo().addEventListener('play', () => times.play ??= performance.now());
      });
      const circle = await browser.$('.mainplayer .fluid_control_playpause_big_circle');
      if (by === 'click') {
        await browser.action('pointer').move({origin: circle}).down().up().perform();
      } else {
        await browser.execute(() => document.querySelector('.mainplayer .fluid_control_playpause_big_circle').focus());
        await browser.keys('Enter');
      }
      const times = await settle(() => browser.execute(() => window.__startTimes), (t) => t.play !== undefined, 3000);
      console.log(`      ${by} to play:`, Math.round(times.play - times.press), 'ms');
      expect(times.press).toBeDefined();
      if (by === 'click') {
        expect(times.play - times.press).toBeGreaterThanOrEqual(250);
        expect(times.play - times.press).toBeLessThan(800);
      } else {
        expect(times.play - times.press).toBeLessThan(200);
      }
      const after = await settle(() => browser.execute(() => ({
        paused: window.fastStream.player.getVideo().paused,
        bigButton: window.fastStream.interfaceController.isBigPlayButtonVisible(),
      })), (value) => !value.bigButton, 3000);
      expect({by, ...after}).toEqual({by, paused: false, bigButton: false});
    }
  });
});

// The hide is decided again on each check, not from flags read once when its timer fired.
describe('Player controls, hiding by themselves', function() {
  const controlsVisible = () => browser.execute(() =>
    document.querySelector('.mainplayer').classList.contains('controls_visible'));

  /**
   * An empty player whose bar may hide (as if a video played), with the pointer over the
   * video at its top left, away from the bar at the bottom.
   * @return {Promise<void>}
   */
  async function playerWithPointerAway() {
    await openEmptyPlayer();
    await browser.execute(() => {
      window.fastStream.interfaceController.hideBigPlayButton();
      window.fastStream.state.playing = true;
    });
    const player = await browser.$('.mainplayer');
    const {width, height} = await player.getSize();
    await browser.action('pointer')
        .move({origin: player, x: -Math.floor(width / 2) + 10, y: -Math.floor(height / 2) + 10})
        .perform();
  }

  it('hides the bar when the pointer left it without a mouseleave', async function() {
    await playerWithPointerAway();
    // The pointer move's own hide goes first.
    await browser.waitUntil(async () => !(await controlsVisible()),
        {timeout: 5000, timeoutMsg: 'the bar never hid at all'});
    // a lost mouseleave from the bar does not refuse every hide after it
    await browser.execute(() => window.fastStream.interfaceController.onControlsMouseEnter());
    expect(await controlsVisible()).toBe(true);
    await browser.waitUntil(async () => !(await controlsVisible()),
        {timeout: 5000, timeoutMsg: 'the bar stayed up for a pointer that had left it'});
  });

  it('shows the bar at the first mouse move after the fullscreen key', async function() {
    // mouse moves right after F show the bar in fullscreen
    await playerWithPointerAway();
    try {
      await browser.action('key').down('f').up('f').perform();
      await browser.waitUntil(async () => browser.execute(() => !!document.fullscreenElement),
          {timeout: 5000, timeoutMsg: 'F did not go fullscreen'});
      await browser.waitUntil(async () => !(await controlsVisible()),
          {timeout: 5000, timeoutMsg: 'the bar did not hide at F'});
      const player = await browser.$('.mainplayer');
      await browser.action('pointer').move({origin: player, x: 1, y: 1}).perform();
      await browser.waitUntil(controlsVisible, {timeout: 1000, timeoutMsg: 'a mouse move did not show the bar'});
    } finally {
      await browser.execute(() => document.fullscreenElement && document.exitFullscreen());
    }
  });

  it('still keeps the bar up while the pointer is over it', async function() {
    await playerWithPointerAway();
    const bar = await browser.$('.mainplayer .fluid_controls_container');
    await bar.moveTo();
    await browser.execute(() => window.fastStream.interfaceController.queueControlsHide(50));
    await browser.pause(2600);
    expect(await controlsVisible()).toBe(true);
  });

  it('hides the bar shown by a way that asks for no hide (the show-controls key)', async function() {
    await playerWithPointerAway();
    await browser.waitUntil(async () => !(await controlsVisible()),
        {timeout: 5000, timeoutMsg: 'the bar never hid at all'});
    await browser.execute(() => window.fastStream.interfaceController.toggleControlBar());
    expect(await controlsVisible()).toBe(true);
    await browser.waitUntil(async () => !(await controlsVisible()),
        {timeout: 5000, timeoutMsg: 'the bar the key showed stayed up'});
  });

  // Focus left on a bar button does not keep the bar up when the mouseleave is lost (swallowed here
  // on purpose).
  it('hides the bar after a click on one of its buttons, when the pointer leaves unheard', async function() {
    await playerWithPointerAway();
    await browser.waitUntil(async () => !(await controlsVisible()),
        {timeout: 5000, timeoutMsg: 'the bar never hid at all'});
    await browser.execute(() => {
      const bar = document.querySelector('.mainplayer .fluid_controls_container');
      window.addEventListener('mouseleave', (e) => {
        if (e.target === bar) e.stopPropagation();
      }, true);
    });
    // The time: focusable as fullscreen is, and with no source a click on it does nothing.
    await (await browser.$('.mainplayer .fluid_control_duration')).click();
    expect(await browser.execute(() => document.activeElement.classList.contains('fluid_control_duration'))).toBe(true);
    const player = await browser.$('.mainplayer');
    const {width, height} = await player.getSize();
    await browser.action('pointer')
        .move({origin: player, x: -Math.floor(width / 2) + 10, y: -Math.floor(height / 2) + 10})
        .perform();
    // still focused, the pointer gone from the bar
    expect(await browser.execute(() => ({
      focused: document.activeElement.classList.contains('fluid_control_duration'),
      hovered: document.querySelector('.mainplayer .fluid_controls_container').matches(':hover'),
    }))).toEqual({focused: true, hovered: false});
    await browser.waitUntil(async () => !(await controlsVisible()),
        {timeout: 6000, timeoutMsg: 'the bar stayed up while a button it holds had the focus a click gave it'});
  });

  it('keeps the bar up while the keyboard is in it', async function() {
    await playerWithPointerAway();
    // Tab until a button of the bar has the focus.
    let inBar = false;
    for (let i = 0; i < 40 && !inBar; i++) {
      await browser.keys(['Tab']);
      inBar = await browser.execute(() =>
        document.querySelector('.mainplayer .fluid_controls_container').contains(document.activeElement));
    }
    expect(inBar).toBe(true);
    await browser.execute(() => window.fastStream.interfaceController.queueControlsHide(50));
    await browser.pause(2600);
    expect(await controlsVisible()).toBe(true);
  });

  it('hides the bar once it may, after a hide was refused', async function() {
    await playerWithPointerAway();
    // Refused while paused; then played on by a way that asks for no hide.
    await browser.execute(() => {
      window.fastStream.state.playing = false;
      window.fastStream.interfaceController.queueControlsHide(50);
    });
    await browser.pause(300);
    expect(await controlsVisible()).toBe(true);
    await browser.execute(() => {
      window.fastStream.state.playing = true;
    });
    await browser.waitUntil(async () => !(await controlsVisible()),
        {timeout: 5000, timeoutMsg: 'the bar stayed up after the refused hide'});
  });
});
