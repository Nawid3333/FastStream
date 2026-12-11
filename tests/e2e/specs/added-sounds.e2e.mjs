// Sounds added to a video from files (the sound menu's "Add a sound file..."): a sound file plays instead of the
// video's own sound, in step with it and shifted as set; a sound of a file with a picture and several sounds is copied
// out first; a Dolby sound is listed but refused; removed, the video's own sound plays again.
//
// The files are cut from the long fixture by ffmpeg. They are handed to the menu's reader as the file picker would
// (a picker would open a window).

import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {browser, expect} from '@wdio/globals';

import {finishDirectoryFixture, recipeOf, startDirectoryFixture} from '../buildFixtures.mjs';
import {fixturesDir} from '../mp4Shapes.mjs';

const LONG_FIXTURE = path.join(fixturesDir, 'long-av.mp4');
const DIR = path.join(fixturesDir, 'added-sounds');
const CUT = ['-i', LONG_FIXTURE, '-t', '40'];
const FILES = {
  'sound.m4a': [...CUT, '-vn', '-c:a', 'aac', '-b:a', '96k', 'sound.m4a'],
  'two-sounds.mkv': [
    ...CUT,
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
    '-metadata:s:a:0',
    'language=eng',
    '-metadata:s:a:1',
    'language=deu',
    '-metadata:s:a:1',
    'title=Dub',
    'two-sounds.mkv',
  ],
  'dolby.mka': [...CUT, '-vn', '-c:a', 'eac3', 'dolby.mka'],
};

function ensureFiles() {
  const recipe = recipeOf(ensureFiles, 'added-sounds', Object.values(FILES).flat());
  if (!startDirectoryFixture(DIR, recipe)) return;
  for (const [name, args] of Object.entries(FILES)) {
    const {status, error, stderr} = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], {cwd: DIR, encoding: 'utf8'});
    if (status !== 0) {
      throw new Error(`could not build ${name} with ffmpeg${error ? ` (${error.message})` : ''}. ` +
        `CI installs ffmpeg; locally it must be on PATH.\n${stderr || ''}`);
    }
  }
  finishDirectoryFixture(DIR, recipe);
}

/**
 * Hands a fixture file to the menu's reader, as the file picker does.
 * @param {string} name
 */
async function addFile(name) {
  await browser.execute(async (url, fileName) => {
    const blob = await (await fetch(url)).blob();
    window.__addedSound = window.fastStream.interfaceController.addedSoundsUI.addFile(new File([blob], fileName));
  }, `${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/added-sounds/${name}`, name);
}

/** @return {Promise<Object>} What plays: the video's time and volume, the added sound's player and its time. */
function state() {
  return browser.execute(() => {
    const client = window.fastStream;
    const synced = client.syncedAudioPlayer;
    const sound = synced?.audioPlayers?.[synced.currentAudioPlayer]?.getVideo();
    const added = client.addedSounds;
    const messages = client.interfaceController.statusManager.statusMessages;
    return {
      time: client.currentVideo?.currentTime || 0,
      videoVolume: client.player?.volume,
      external: synced?.externalSource?.url || null,
      players: synced?.audioPlayers?.length || 0,
      soundTime: sound ? sound.currentTime : null,
      soundPaused: sound ? sound.paused : null,
      delay: synced?.videoDelay,
      active: added.active()?.file?.name || null,
      activeLanguage: added.active()?.language || null,
      sounds: added.sounds.map((one) => ({name: one.file.name, codec: one.codec, language: one.language, playable: one.playable})),
      status: messages.get('added-sound')?.message || '',
      rows: [...document.querySelectorAll('.added_sound_item')].map((row) => ({
        text: row.textContent,
        unplayable: row.classList.contains('added_sound_unplayable'),
      })),
    };
  });
}

/**
 * @param {(s: Object) => boolean} done
 * @param {string} what
 * @return {Promise<Object>}
 */
async function waitFor(done, what) {
  let last = {};
  await browser.waitUntil(async () => {
    last = await state();
    return done(last);
  }, {timeout: 30000, interval: 250, timeoutMsg: `${what}: ${JSON.stringify(last)}`});
  return last;
}

describe('Sounds added from files', function() {
  before(async function() {
    ensureFiles();
    await browser.url(`/player/index.html?t=${Date.now()}#${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/long-av.mp4`);
    await browser.waitUntil(() => browser.execute(() => {
      const video = window.fastStream?.currentVideo;
      if (video?.paused) video.play().catch(() => {});
      return (video?.currentTime || 0) > 1;
    }), {timeout: 30000, interval: 250});
  });

  it('plays a sound file instead of the video\'s own sound, in step with it', async function() {
    await addFile('sound.m4a');
    const s = await waitFor((s) => s.players === 2 && s.soundPaused === false && s.time > 3, 'the added sound plays');
    expect(s.active).toBe('sound.m4a');
    expect(s.external).toMatch(/^blob:/);
    expect(s.videoVolume).toBe(0);
    await waitFor((s) => Math.abs(s.soundTime - s.time) < 0.3, 'in step');
  });

  it('plays it later by the shift set, and the syncer shows its line', async function() {
    await browser.execute(() => {
      const client = window.fastStream;
      client.addedSounds.setShift(client.addedSounds.activeId, 2000);
      // The timeline draws while the controls show (the pointer over the player).
      client.interfaceController.showControlBarTemporarily(60000);
      client.interfaceController.addedSoundsUI.syncer.toggle(client.addedSounds.activeId);
    });
    const s = await waitFor((s) => Math.abs(s.soundTime - (s.time - 2)) < 0.3, 'two seconds later');
    expect(s.delay).toBe(-2000);
    expect(s.status).toContain('+2.00');
    const shown = await browser.execute(() => ({
      track: !!document.querySelector('.timeline_track_container .timeline_sound_track canvas'),
      expanded: document.querySelector('.mainplayer').classList.contains('expanded'),
    }));
    expect(shown).toEqual({track: true, expanded: true});
    // Its line: the added sound's volume, measured from its file (decoded by Firefox's WebCodecs).
    let painted = 0;
    await browser.waitUntil(async () => {
      painted = await browser.execute(() => {
        const canvas = document.querySelector('.timeline_sound_track canvas');
        const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 0) count++;
        return count;
      });
      return painted > 100;
    }, {timeout: 15000, interval: 500, timeoutMsg: `the sound line stayed empty (${painted} pixels)`});
  });

  it('copies the sound picked out of a film with two sounds, and plays it', async function() {
    await addFile('two-sounds.mkv');
    let s = await waitFor((s) => s.sounds.length === 3, 'its two sounds listed');
    expect(s.sounds.slice(1)).toEqual([
      {name: 'two-sounds.mkv', codec: 'aac', language: 'eng', playable: true},
      {name: 'two-sounds.mkv', codec: 'aac', language: 'deu', playable: true},
    ]);
    // Several sounds: none plays by itself.
    expect(s.active).toBe('sound.m4a');
    await browser.execute(() => document.querySelectorAll('.added_sound_item')[2].click());
    s = await waitFor((s) => s.active === 'two-sounds.mkv' && s.players === 2 && s.soundPaused === false, 'the copy plays');
    // The one picked: the second.
    expect(s.activeLanguage).toBe('deu');
    // The copy's progress is gone from the status line once it plays.
    expect(s.status).toBe('');
    expect(s.videoVolume).toBe(0);
    await waitFor((s) => Math.abs(s.soundTime - s.time) < 0.3, 'in step');
  });

  it('lists a Dolby sound but does not play it, and says why', async function() {
    await addFile('dolby.mka');
    const s = await waitFor((s) => s.sounds.length === 4 && /Dolby/.test(s.status), 'refused with its name');
    expect(s.sounds[3]).toMatchObject({codec: 'eac3', playable: false});
    expect(s.rows[3]).toMatchObject({unplayable: true});
    expect(s.active).toBe('two-sounds.mkv');
  });

  it('plays the video\'s own sound again when the added one is removed', async function() {
    await browser.execute(() => window.fastStream.addedSounds.remove(window.fastStream.addedSounds.activeId));
    const s = await waitFor((s) => s.players === 0 && s.external === null, 'the own sound');
    expect(s.videoVolume).toBe(1);
    expect(s.active).toBe(null);
  });
});
