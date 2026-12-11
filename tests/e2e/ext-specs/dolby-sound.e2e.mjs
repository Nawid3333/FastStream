// Dolby Digital sound converted in the installed extension (DolbySound.mjs): its page's policy has to let the
// decoder's WebAssembly run ('wasm-unsafe-eval') and its worker load from the extension's own file. The web player
// (specs/dolby-sound.e2e.mjs) has no such policy; this is where a wrong manifest would show.

import fs from 'node:fs';
import path from 'node:path';

import {browser, expect} from '@wdio/globals';

import {addSourceInPlayer} from '../extension-page.mjs';
import {ensureMp4Shape, fixturesDir} from '../mp4Shapes.mjs';

// The extension's fixture server serves the fixtures folder's own files only.
const FILE = 'dolby-ac3-only.mp4';

describe('Dolby sound in the extension', function() {
  before(function() {
    const shape = ensureMp4Shape('ac3-only.mp4', [
      '-i',
      path.join(fixturesDir, 'long-av.mp4'),
      '-map',
      '0:v',
      '-map',
      '0:a',
      '-c:v',
      'copy',
      '-c:a',
      'ac3',
    ]);
    const served = path.join(fixturesDir, FILE);
    if (!fs.existsSync(served)) fs.copyFileSync(shape, served);
  });

  it('plays an MP4 whose only sound is AC-3 with its sound', async function() {
    await browser.url(globalThis.__EXT_OPENER_URL__ + 'embed?t=' + Date.now());
    await browser.waitUntil(async () => browser.execute(() => {
      const frame = document.querySelector('iframe#fs');
      return !!frame && frame.src.startsWith('moz-extension://');
    }), {timeout: 15000, timeoutMsg: 'the embed page never got its player'});
    await browser.switchFrame(await browser.$('iframe#fs'));
    await browser.waitUntil(async () => browser.execute(() => !!window.fastStream),
        {timeout: 30000, timeoutMsg: 'the player never started'});
    await addSourceInPlayer(globalThis.__EXT_OPENER_URL__ + 'fixtures/' + FILE);
    await browser.execute(() => window.fastStream.userInteracted());

    let state = {};
    await browser.waitUntil(async () => {
      state = await browser.execute(() => {
        const client = window.fastStream;
        const video = client.currentVideo;
        if (video?.paused) video.play().catch(() => {});
        const player = client.player;
        const buffered = player?.audioSourceBuffer?.sourceBuffer?.buffered;
        return {
          currentTime: video?.currentTime || 0,
          converting: !!player?.converter,
          track: player?.metaData?.audioTracks?.[player.currentAudioTrack]?.codec || null,
          audioEnd: buffered?.length ? buffered.end(buffered.length - 1) : 0,
          hasAudio: !!video?.mozHasAudio,
          notice: client.interfaceController?.statusManager?.statusMessages?.get('audio-unplayable')?.message || '',
          dolby: MediaSource.isTypeSupported('audio/mp4; codecs="ac-3"'),
        };
      });
      return state.currentTime > 3 || !!state.notice;
    }, {timeout: 60000, interval: 500}).catch(() => {});
    console.log('      state:', JSON.stringify(state));
    if (state.dolby) return;
    expect(state.notice).toBe('');
    expect(state.converting).toBe(true);
    expect(state.track).toBe('ac-3');
    expect(state.hasAudio).toBe(true);
    expect(state.audioEnd).toBeGreaterThan(state.currentTime);
  });
});
