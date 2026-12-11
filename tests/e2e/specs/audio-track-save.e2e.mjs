// One sound track of a video saved as a file of its own (the sound menu's download): an MP4's track, and the second
// language of an HLS stream that never played (its playlist and parts fetched for the save). The file is read back by
// Firefox: sound only, as long as the video.

import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {browser, expect} from '@wdio/globals';

import {finishDirectoryFixture, recipeOf, startDirectoryFixture} from '../buildFixtures.mjs';
import {fixturesDir} from '../mp4Shapes.mjs';

const LONG_FIXTURE = path.join(fixturesDir, 'long-av.mp4');
const DIR = path.join(fixturesDir, 'audio-track-save', 'hls-two-languages');
const HLS = [
  '-i',
  LONG_FIXTURE,
  '-t',
  '24',
  '-map',
  '0:v',
  '-map',
  '0:a',
  '-map',
  '0:a',
  '-c:v',
  'copy',
  '-c:a',
  'aac',
  '-b:a',
  '96k',
  '-f',
  'hls',
  '-hls_time',
  '4',
  '-hls_playlist_type',
  'vod',
  '-hls_segment_type',
  'fmp4',
  '-hls_fmp4_init_filename',
  'init_%v.mp4',
  '-hls_segment_filename',
  'seg_%v_%d.m4s',
  '-master_pl_name',
  'master.m3u8',
  '-var_stream_map',
  'v:0,agroup:aud a:0,agroup:aud,language:eng,name:eng,default:yes a:1,agroup:aud,language:deu,name:deu',
  'v_%v.m3u8',
];

function ensureStream() {
  const recipe = recipeOf(ensureStream, 'hls-two-languages', HLS);
  if (!startDirectoryFixture(DIR, recipe)) return;
  const {status, error, stderr} = spawnSync('ffmpeg', ['-y', '-v', 'error', ...HLS], {cwd: DIR, encoding: 'utf8'});
  if (status !== 0) {
    throw new Error(`could not build the HLS fixture with ffmpeg${error ? ` (${error.message})` : ''}. ` +
      `CI installs ffmpeg; locally it must be on PATH.\n${stderr || ''}`);
  }
  finishDirectoryFixture(DIR, recipe);
}

/**
 * Opens a video and waits until it plays past 2 s.
 * @param {string} url
 */
async function open(url) {
  await browser.url(`/player/index.html?t=${Date.now()}#${url}`);
  await browser.waitUntil(() => browser.execute(() => {
    const video = window.fastStream?.currentVideo;
    if (video?.paused) video.play().catch(() => {});
    return (video?.currentTime || 0) > 2;
  }), {timeout: 45000, interval: 250, timeoutMsg: `${url} did not play`});
}

/**
 * Saves one sound track as the menu's download does (without its name question), and reads the file back.
 * @param {(levels: Array<Object>) => ?string} pick - The level id to save, from the savable levels.
 * @return {Promise<Object>}
 */
function saveAndRead(pick) {
  return browser.execute(async (pickSource) => {
    const client = window.fastStream;
    const levels = [...client.interfaceController.saveManager.savableAudioLevels().values()]
        .map(({id, language, label, audioCodec}) => ({id, language, label, audioCodec}));
    const levelId = new Function('levels', `return (${pickSource})(levels);`)(levels);
    const check = client.player.canSaveAudio(levelId);
    const result = await client.player.saveAudioTrack(levelId, {registerCancel: () => {}, onProgress: () => {}});
    const url = URL.createObjectURL(result.blob);
    const video = document.createElement('video');
    video.src = url;
    const read = await new Promise((done) => {
      video.onloadedmetadata = () => done({duration: video.duration, width: video.videoWidth, sound: video.mozHasAudio});
      video.onerror = () => done({error: video.error?.message || String(video.error?.code)});
    });
    URL.revokeObjectURL(url);
    result.release?.(true);
    return {levels, levelId, check, size: result.blob.size, type: result.blob.type, extension: result.extension, ...read};
  }, pick.toString());
}

describe('One sound track saved as a file', function() {
  before(function() {
    ensureStream();
  });

  it('saves an MP4\'s sound as an M4A of sound only', async function() {
    await open(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/long-av.mp4`);
    const saved = await saveAndRead((levels) => levels[0].id);
    console.log('      mp4:', JSON.stringify(saved));
    expect(saved.check.canSave).toBe(true);
    expect(saved.extension).toBe('m4a');
    expect(saved.error).toBeUndefined();
    expect(saved.width).toBe(0);
    expect(saved.sound).toBe(true);
    expect(saved.duration).toBeGreaterThan(150);
  });

  it('saves the language of an HLS stream that never played', async function() {
    await open(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/audio-track-save/hls-two-languages/master.m3u8`);
    const saved = await saveAndRead((levels) => levels.find((level) => level.language === 'deu')?.id ?? null);
    console.log('      hls:', JSON.stringify(saved));
    expect(saved.levels.map((level) => level.language).sort()).toEqual(['deu', 'eng']);
    expect(saved.levelId).not.toBe(null);
    expect(saved.error).toBeUndefined();
    expect(saved.width).toBe(0);
    expect(saved.sound).toBe(true);
    expect(saved.duration).toBeGreaterThan(22);
  });
});
