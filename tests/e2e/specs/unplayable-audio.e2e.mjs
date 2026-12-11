// Sound Firefox cannot decode (Dolby AC-3 / E-AC-3) in each kind of stream: the picture plays and the status line
// names the sound, or, where nothing can play without it, the load error does. MP4Player's own case is in
// mp4-files.e2e.mjs. Before: HLS TS, DASH and an MKV (Firefox's own player) played silently without a word, an
// HLS master playlist failed with hls.js's code.
//
// The streams are cut from the long fixture by ffmpeg, its picture copied and its sound encoded as Dolby.

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {browser, expect} from '@wdio/globals';

import {finishDirectoryFixture, recipeOf, startDirectoryFixture} from '../buildFixtures.mjs';
import {fixturesDir} from '../mp4Shapes.mjs';

const LONG_FIXTURE = path.join(fixturesDir, 'long-av.mp4');
const DIR = path.join(fixturesDir, 'unplayable-audio');
const CUT = ['-i', LONG_FIXTURE, '-t', '12'];
const HLS = ['-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod'];

// Each stream: where it starts, and how ffmpeg writes it into its directory.
const STREAMS = {
  'hls-ts-ac3': ['index.m3u8', [
    ...CUT,
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-c:v',
    'copy',
    '-c:a',
    'ac3',
    ...HLS,
    '-hls_segment_type',
    'mpegts',
    'index.m3u8',
  ]],
  // DVB's way: a private stream whose descriptors say E-AC-3 (the hls muxer cannot pass the flag on).
  'hls-ts-ec3-dvb': ['index.m3u8', [
    ...CUT,
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-c:v',
    'copy',
    '-c:a',
    'eac3',
    '-f',
    'segment',
    '-segment_format',
    'mpegts',
    '-segment_format_options',
    'mpegts_flags=system_b',
    '-segment_time',
    '4',
    '-segment_list_type',
    'm3u8',
    '-segment_list',
    'index.m3u8',
    'index%d.ts',
  ]],
  // As streaming services write it: the sound in its own playlist, and a sound-only version in the master.
  'hls-separate-ec3': ['master.m3u8', [
    ...CUT,
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-c:v',
    'copy',
    '-c:a',
    'eac3',
    ...HLS,
    '-hls_segment_type',
    'fmp4',
    '-hls_fmp4_init_filename',
    'init_%v.mp4',
    '-hls_segment_filename',
    'seg_%v_%d.m4s',
    '-master_pl_name',
    'master.m3u8',
    '-var_stream_map',
    'v:0,agroup:aud a:0,agroup:aud,language:eng,name:eng',
    'v_%v.m3u8',
  ]],
  'hls-muxed-ec3': ['index.m3u8', [
    ...CUT,
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-c:v',
    'copy',
    '-c:a',
    'eac3',
    ...HLS,
    '-hls_segment_type',
    'fmp4',
    'index.m3u8',
  ]],
  'dash-ec3': ['manifest.mpd', [
    ...CUT,
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-c:v',
    'copy',
    '-c:a',
    'eac3',
    '-f',
    'dash',
    '-seg_duration',
    '4',
    'manifest.mpd',
  ]],
  'mkv-ec3': ['film.mkv', [...CUT, '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'eac3', 'film.mkv']],
};

/**
 * Builds a stream's directory unless it is there, built by this recipe.
 * @param {string} name
 */
function ensureStream(name) {
  const dir = path.join(DIR, name);
  const recipe = recipeOf(ensureStream, name, STREAMS[name][1]);
  if (!startDirectoryFixture(dir, recipe)) return;
  const {status, error, stderr} = spawnSync('ffmpeg', ['-y', '-v', 'error', ...STREAMS[name][1]], {cwd: dir, encoding: 'utf8'});
  if (status !== 0) {
    throw new Error(`could not build the ${name} fixture with ffmpeg${error ? ` (${error.message})` : ''}. ` +
      `CI installs ffmpeg; locally it must be on PATH.\n${stderr || ''}`);
  }
  finishDirectoryFixture(dir, recipe);
}

/**
 * Opens a stream and waits until it plays past 2 s or fails.
 * @param {string} name
 * @return {Promise<Object>} The player's state, and the first notice about the sound it showed.
 */
async function open(name) {
  await browser.url(`/player/index.html?t=${Date.now()}#${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/unplayable-audio/${name}/${STREAMS[name][0]}`);
  const read = () => browser.execute(() => {
    const client = window.fastStream;
    const video = client?.currentVideo;
    if (video?.paused) video.play().catch(() => {});
    const messages = client?.interfaceController?.statusManager?.statusMessages;
    return {
      player: client?.player?.constructor?.name || null,
      currentTime: video?.currentTime || 0,
      failed: !!client?.interfaceController?.failed,
      error: messages?.get('error')?.message || '',
      notice: messages?.get('audio-unplayable')?.message || '',
      dolby: MediaSource.isTypeSupported('audio/mp4; codecs="ec-3"') || MediaSource.isTypeSupported('audio/mp4; codecs="ac-3"'),
    };
  });
  let state = {};
  let notice = '';
  await browser.waitUntil(async () => {
    state = await read();
    notice ||= state.notice;
    return state.currentTime > 2 || state.failed;
  }, {timeout: 45000, interval: 500}).catch(() => {});
  state.notice = notice || state.notice;
  console.log(`      ${name}:`, JSON.stringify(state));
  return state;
}

describe('Sound Firefox cannot decode', function() {
  before(function() {
    for (const name of Object.keys(STREAMS)) ensureStream(name);
    expect(fs.existsSync(path.join(DIR, 'mkv-ec3', 'film.mkv'))).toBe(true);
  });

  for (const [name, codec] of [
    ['hls-ts-ac3', 'Dolby Digital (AC-3)'],
    ['hls-ts-ec3-dvb', 'Dolby Digital Plus (E-AC-3)'],
    ['hls-separate-ec3', 'Dolby Digital Plus (E-AC-3)'],
    ['dash-ec3', 'Dolby Digital Plus (E-AC-3)'],
    ['mkv-ec3', 'Dolby Digital Plus (E-AC-3)'],
  ]) {
    it(`plays the picture of ${name} and names its sound`, async function() {
      const state = await open(name);
      expect(state.currentTime).toBeGreaterThan(2);
      expect(state.failed).toBe(false);
      // A Firefox that one day decodes Dolby plays it with its sound.
      if (!state.dolby) expect(state.notice).toContain(codec);
    });
  }

  // The picture shares its SourceBuffer with the sound (hls.js's passthrough): nothing plays, and the load error
  // says why.
  for (const name of ['hls-muxed-ec3']) {
    it(`fails ${name} naming its sound`, async function() {
      const state = await open(name);
      if (state.dolby) return;
      expect(state.failed).toBe(true);
      expect(state.error).toContain('Dolby Digital Plus (E-AC-3)');
    });
  }
});
