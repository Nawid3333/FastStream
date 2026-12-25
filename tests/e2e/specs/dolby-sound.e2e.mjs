// Dolby Digital sound, which Firefox does not decode, played converted (DolbySound.mjs): MP4 files whose only sound
// is AC-3 or E-AC-3 5.1 play with their sound, after a seek too, and a file with AAC beside AC-3 plays the AAC.

import path from 'node:path';
import {browser, expect} from '@wdio/globals';

import {ensureMp4Shape as ensureFile, fixturesDir} from '../mp4Shapes.mjs';
import {withoutSound} from '../soundCheck.mjs';

const LONG_FIXTURE = path.join(fixturesDir, 'long-av.mp4');
/**
 * @param {string} name
 * @return {string} The player's address for a file of the MP4 shapes (the server's origin is set before each spec).
 */
const playerFor = (name) => `/player/index.html?t=${Date.now()}#${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/${name}`;

/** @return {Promise<Object>} The video's time, the sound's state and what the analyzer heard so far. */
async function soundState() {
  return browser.execute(() => {
    const client = window.fastStream;
    const video = client?.currentVideo;
    if (!video) return {};
    if (video.paused) video.play().catch(() => {});
    const player = client.player;
    const audio = player?.audioSourceBuffer?.sourceBuffer?.buffered;
    const ranges = (list) => Array.from({length: list?.length || 0}, (_, i) => [list.start(i), list.end(i)].map((t) => Math.round(t * 10) / 10));
    return {
      currentTime: video.currentTime,
      failed: !!client.interfaceController?.failed,
      player: player?.constructor?.name,
      converting: !!player?.converter,
      track: player?.metaData?.audioTracks?.[player.currentAudioTrack]?.codec || null,
      audioBuffered: ranges(audio),
      hasAudio: video.mozHasAudio,
      notice: client.interfaceController?.statusManager?.statusMessages?.get('audio-unplayable')?.message || '',
      error: client.interfaceController?.statusManager?.statusMessages?.get('error')?.message || '',
      dolby: MediaSource.isTypeSupported('audio/mp4; codecs="ac-3"'),
    };
  });
}

/**
 * Waits until the video plays past a time.
 * @param {number} time - Seconds.
 * @param {string} label - For the log.
 * @return {Promise<Object>}
 */
async function playPast(time, label) {
  let state = {};
  await browser.waitUntil(async () => {
    state = await soundState();
    return state.currentTime > time || state.failed;
  }, {timeout: 60000, interval: 500}).catch(() => {});
  console.log(`      ${label}:`, JSON.stringify(state));
  return state;
}

/**
 * Listens to what the video element plays for a second (its output, captured).
 * @return {Promise<number>} The loudest sample heard, 0 to 1.
 */
async function loudest() {
  const peak = await browser.execute(async () => {
    const video = window.fastStream.currentVideo;
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    context.createMediaStreamSource(video.mozCaptureStream()).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let peak = 0;
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      analyser.getFloatTimeDomainData(samples);
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    }
    await context.close();
    return peak;
  });
  console.log('      loudest:', peak);
  return peak;
}

/**
 * Checks what loudest() heard, last in a case: a machine that plays no sound (Windows' CI runner) skips it, Linux CI
 * (a sound device) fails (soundCheck.mjs). The AAC control of the same film is heard by the same means.
 * @param {Mocha.Context} test - The running case (its `this`).
 * @param {number[]} peaks - What was heard at each point.
 */
function expectHeard(test, peaks) {
  if (peaks.every((peak) => peak === 0)) withoutSound(test, 'nothing heard', {peaks});
  for (const peak of peaks) expect(peak).toBeGreaterThan(0.01);
}

/** @param {Object} state */
function expectSound(state) {
  expect(state.failed).toBe(false);
  expect(state.converting).toBe(true);
  expect(state.hasAudio).toBe(true);
  expect(state.notice).toBe('');
  // The sound's SourceBuffer holds the playhead.
  expect(state.audioBuffered.some(([start, end]) => start <= state.currentTime && end > state.currentTime)).toBe(true);
}

describe('Dolby sound, converted', function() {
  afterEach(async function() {
    // Remembered times outlive the page (client-setup.e2e.mjs): the next case starts at its own beginning.
    await browser.execute(() => new Promise((done) => {
      const manager = window.fastStream?.progressMemory?.indexedDbManager;
      if (!manager) return done();
      manager.clearStorage().then(() => done(), () => done());
    }));
  });

  before(function() {
    // The sound of the long fixture as Dolby Digital, then as Dolby Digital Plus 5.1.
    ensureFile('ac3-only.mp4', ['-i', LONG_FIXTURE, '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'ac3']);
    // Its tracks' ids are not 1 and 2: any number is allowed.
    ensureFile('eac3-51-ids.mp4', [
      '-i',
      LONG_FIXTURE,
      '-map',
      '0:v',
      '-map',
      '0:a',
      '-c:v',
      'copy',
      '-af',
      'aformat=channel_layouts=5.1',
      '-c:a',
      'eac3',
      '-use_stream_ids_as_track_ids',
      '1',
      '-streamid',
      '0:4',
      '-streamid',
      '1:9',
    ]);
    // Silence with a 50 ms tone at 10 s, for where the converted sound puts it.
    ensureFile('ac3-beep.mp4', [
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=40',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=1000:sample_rate=48000:duration=0.05',
      '-filter_complex',
      '[1]aformat=channel_layouts=stereo,adelay=10000:all=1[b];[0][b]amix=inputs=2:duration=first:normalize=0[a]',
      '-map',
      '[a]',
      '-c:a',
      'ac3',
    ]);
    ensureFile('ac3-first.mp4', [
      '-i',
      LONG_FIXTURE,
      '-map',
      '0:v',
      '-map',
      '0:a',
      '-map',
      '0:a',
      '-c:v',
      'copy',
      '-c:a:0',
      'ac3',
      '-c:a:1',
      'copy',
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:1',
      'language=eng',
    ]);
  });

  it('plays an MP4 whose only sound is AC-3 with its sound, and after a seek', async function() {
    await browser.url(playerFor('ac3-only.mp4'));
    const start = await playPast(4, 'start');
    if (start.dolby) return;
    expect(start.currentTime).toBeGreaterThan(4);
    expect(start.track).toBe('ac-3');
    expectSound(start);
    const peaks = [await loudest()];

    await browser.execute(() => {
      window.fastStream.currentTime = 90;
    });
    const later = await playPast(93, 'after a seek to 90 s');
    expect(later.currentTime).toBeGreaterThan(93);
    expectSound(later);
    peaks.push(await loudest());
    // eslint-disable-next-line no-invalid-this
    expectHeard(this, peaks);
  });

  // The end ends the MediaSource (endOfStream once the conversion reached the track's end); a seek back opens it again
  // for the next run's offset and fragments.
  it('plays its sound again after the end, from a seek back', async function() {
    await browser.url(playerFor('ac3-only.mp4'));
    const start = await playPast(1, 'start');
    if (start.dolby) return;
    const duration = await browser.execute(() => window.fastStream.duration);
    await browser.execute((time) => {
      window.fastStream.currentTime = time;
    }, duration - 3);
    let ended = false;
    await browser.waitUntil(async () => {
      ended = await browser.execute(() => {
        const video = window.fastStream.currentVideo;
        if (video.paused && !video.ended) video.play().catch(() => {});
        return video.ended;
      });
      return ended;
    }, {timeout: 30000, interval: 250}).catch(() => {});
    expect(ended).toBe(true);
    await browser.execute(() => {
      window.fastStream.currentTime = 30;
    });
    const again = await playPast(33, 'after the end, from 30 s');
    expect(again.currentTime).toBeGreaterThan(33);
    expectSound(again);
    // eslint-disable-next-line no-invalid-this
    expectHeard(this, [await loudest()]);
  });

  it('plays an MP4 whose only sound is E-AC-3 5.1 with its sound', async function() {
    await browser.url(playerFor('eac3-51-ids.mp4'));
    const state = await playPast(4, 'start');
    if (state.dolby) return;
    expect(state.currentTime).toBeGreaterThan(4);
    expect(state.track).toBe('ec-3');
    expectSound(state);
    // eslint-disable-next-line no-invalid-this
    expectHeard(this, [await loudest()]);
  });

  // A conversion that fails (here made to): the player is built again at its time, plays on without the sound,
  // and says why.
  it('plays on without the sound when the conversion fails', async function() {
    await browser.url(playerFor('ac3-only.mp4'));
    const start = await playPast(3, 'start');
    if (start.dolby) return;
    expectSound(start);
    const failedAt = await browser.execute(() => {
      // Before: the failure builds the player again at once.
      const time = window.fastStream.currentVideo.currentTime;
      window.fastStream.player.onConversionFailed(new Error('made to fail'));
      return time;
    });
    let state = {};
    await browser.waitUntil(async () => {
      state = await soundState();
      return !!state.notice && state.currentTime > failedAt + 2;
    }, {timeout: 45000, interval: 500}).catch(() => {});
    console.log('      after the failure:', JSON.stringify(state));
    expect(state.failed).toBe(false);
    expect(state.converting).toBe(false);
    expect(state.track).toBe(null);
    expect(state.notice).toContain('Dolby Digital (AC-3)');
    expect(state.currentTime).toBeGreaterThan(failedAt + 2);
  });

  it('plays the AAC of an MP4 that has AC-3 first, and lists both', async function() {
    await browser.url(playerFor('ac3-first.mp4'));
    const state = await playPast(2, 'start');
    if (state.dolby) return;
    const levels = await browser.execute(() => Array.from(window.fastStream.getAudioLevels().keys()));
    console.log('      levels:', JSON.stringify(levels));
    expect(state.track).toMatch(/^mp4a/);
    expect(state.converting).toBe(false);
    expect(levels).toEqual(['1:0', '1:1']);
    // eslint-disable-next-line no-invalid-this
    expectHeard(this, [await loudest()]);
  });

  // The conversion run from 9 s, as a seek there starts it: the tone comes where the Dolby track has it.
  it('converts the sound from a seek to the same time as the Dolby track has it', async function() {
    await browser.url(playerFor('ac3-beep.mp4'));
    const result = await browser.execute(async (file) => {
      const {SoundConverter} = await import('/player/players/DolbySound.mjs');
      const mediabunny = await import('/player/modules/remux/mediabunny.mjs');
      const bytes = new Uint8Array(await (await fetch(file)).arrayBuffer());
      /** The first moment louder than 0.05, in seconds; null for none. */
      const onset = async (input, offset) => {
        const track = await input.getPrimaryAudioTrack();
        for await (const sample of new mediabunny.AudioSampleSink(track).samples()) {
          const data = new Float32Array(sample.numberOfFrames);
          sample.copyTo(data, {planeIndex: 0, format: 'f32-planar'});
          const at = data.findIndex((value) => Math.abs(value) > 0.05);
          const time = sample.timestamp + at / sample.sampleRate;
          sample.close();
          if (at >= 0) return offset + time;
        }
        return null;
      };
      const parts = [];
      let offset = null;
      const wrapper = {
        setTimestampOffset: async (value) => {
          offset = value;
        },
        appendBuffer: async (data) => {
          parts.push(data);
        },
      };
      const source = new mediabunny.Input({formats: mediabunny.ALL_FORMATS, source: new mediabunny.BufferSource(bytes)});
      const number = (await source.getPrimaryAudioTrack()).number;
      const ended = Promise.withResolvers();
      const converter = new SoundConverter({
        size: bytes.byteLength,
        read: async (start, end) => bytes.slice(start, end),
        close: () => {},
      }, number, wrapper, {
        playhead: () => 9,
        ahead: () => 60,
        ended: () => ended.resolve(),
        failed: ended.reject,
      });
      const started = performance.now();
      converter.start(9);
      // To the end (40 s): nothing to wait for that far ahead of the playhead.
      const done = await Promise.race([ended.promise.then(() => true), new Promise((resolve) => setTimeout(resolve, 20000, false))]);
      const seconds = (performance.now() - started) / 1000;
      converter.destroy();
      const all = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
      let at = 0;
      for (const part of parts) {
        all.set(part, at);
        at += part.byteLength;
      }
      const converted = new mediabunny.Input({formats: mediabunny.ALL_FORMATS, source: new mediabunny.BufferSource(all)});
      return {
        offset,
        original: await onset(source, 0),
        converted: await onset(converted, offset),
        codec: await (await converted.getPrimaryAudioTrack()).codec,
        done,
        reached: offset + await (await converted.getPrimaryAudioTrack()).computeDuration(),
        // Times faster than it plays (31 s from 9 s on): 56 on the owner's PC, about 2% of a core while it plays.
        speed: Math.round(31 / seconds),
      };
    }, `${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/ac3-beep.mp4`);
    console.log('      tone:', JSON.stringify(result));
    expect(result.done).toBe(true);
    expect(Math.abs(result.reached - 40)).toBeLessThan(0.1);
    expect(result.codec).toBe('opus');
    expect(result.offset).toBeGreaterThan(8.9);
    expect(result.offset).toBeLessThanOrEqual(9);
    expect(Math.abs(result.original - 10)).toBeLessThan(0.02);
    expect(Math.abs(result.converted - result.original)).toBeLessThan(0.02);
  });
});
