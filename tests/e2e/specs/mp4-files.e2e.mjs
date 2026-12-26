// MP4 files of shapes the MP4 fixture is not, through MP4Player: audio only, fragmented, long and
// fragmented, more than 30 ranges, ranges without the file's length (`bytes 0-1023/*`), and 6.0 AAC
// (AacLayout.mjs).
//
// The fragmented files are cut from the MP4 fixture by ffmpeg, as save-fmp4.e2e.mjs's are.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {browser, expect} from '@wdio/globals';

import {windowsAacLayout} from '../../../chrome/player/players/mp4/AacLayout.mjs';
import {ensureMp4Shape as ensureFile, fixturesDir} from '../mp4Shapes.mjs';

const MP4_FIXTURE = path.join(fixturesDir, 'sample.mp4');
// 160 s, 17 MB: 18 of MP4Player's 1 MB ranges. wdio.conf.mjs writes it.
const LONG_FIXTURE = path.join(fixturesDir, 'long-av.mp4');

const LENGTHLESS_PORT = 41886;
const LENGTHLESS_ORIGIN = `http://127.0.0.1:${LENGTHLESS_PORT}`;
let server;


/**
 * Where a file's AAC config (AudioSpecificConfig) is: the DecoderSpecificInfo in its esds box.
 * @param {Buffer} bytes - The file.
 * @return {{start: number, end: number}}
 */
function aacConfigRange(bytes) {
  let pos = bytes.indexOf('esds');
  if (pos < 0) throw new Error('the file has no esds box');
  pos += 4 + 4; // the box type, then its version and flags
  const descriptor = () => {
    const tag = bytes[pos++];
    let length = 0;
    for (let i = 0; i < 4; i++) {
      const byte = bytes[pos++];
      length = (length << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) break;
    }
    return {tag, length};
  };
  if (descriptor().tag !== 3) throw new Error('no ES_Descriptor');
  pos += 3; // ES_ID and flags (none set by ffmpeg)
  if (descriptor().tag !== 4) throw new Error('no DecoderConfigDescriptor');
  pos += 13;
  const info = descriptor();
  if (info.tag !== 5) throw new Error('no DecoderSpecificInfo');
  return {start: pos, end: pos + info.length};
}

/**
 * Copies ffmpeg's 6.0 file with its PCE relabelled the way the film's encoder
 * (Lavc62.4.100) wrote it: the front pair and the centre, a lone side channel, the back pair.
 * The same four elements, so the same length: changed in place.
 * @param {string} name - The copy, under fixtures/mp4-shapes/.
 * @param {string} from - ffmpeg's 6.0 file, under fixtures/mp4-shapes/.
 * @return {void}
 */
function ensureFilmLayout(name, from) {
  const dir = path.join(fixturesDir, 'mp4-shapes');
  const file = path.join(dir, name);
  if (fs.existsSync(file)) return;
  const bytes = fs.readFileSync(path.join(dir, from));
  const {start, end} = aacConfigRange(bytes);
  const asc = bytes.subarray(start, end);
  let pos = 0;
  const read = (count) => {
    let value = 0;
    for (let i = 0; i < count; i++, pos++) value = (value << 1) | ((asc[pos >> 3] >> (7 - (pos & 7))) & 1);
    return value;
  };
  const write = (count, value) => {
    for (let i = 0; i < count; i++, pos++) {
      const mask = 1 << (7 - (pos & 7));
      asc[pos >> 3] = (value >> (count - 1 - i)) & 1 ? asc[pos >> 3] | mask : asc[pos >> 3] & ~mask;
    }
  };
  // AAC LC, a rate by index, channelConfiguration 0, the GASpecificConfig's three flags; the
  // PCE's tag, object type and rate.
  const head = [read(5), read(4), read(4), read(3)];
  read(10);
  const countsAt = pos;
  const counts = [read(4), read(4), read(4), read(2), read(3), read(4), read(1), read(1), read(1)];
  const elements = [];
  for (let i = 0; i < counts[0] + counts[1] + counts[2]; i++) elements.push({cpe: read(1), tag: read(4)});
  const pairs = elements.filter((e) => e.cpe);
  const singles = elements.filter((e) => !e.cpe);
  if (head[0] !== 2 || head[1] === 15 || head[2] !== 0 || head[3] !== 0 || counts.slice(3).some(Boolean) ||
      pairs.length !== 2 || singles.length !== 2) {
    throw new Error(`ffmpeg's 6.0 is not two pairs and two singles: ${asc.toString('hex')}`);
  }
  pos = countsAt;
  write(4, 2);
  write(4, 1);
  write(4, 1);
  pos += 2 + 3 + 4 + 3;
  for (const e of [pairs[0], singles[0], singles[1], pairs[1]]) {
    write(1, e.cpe);
    write(4, e.tag);
  }
  const partial = file + '.part.mp4';
  fs.writeFileSync(partial, bytes);
  fs.renameSync(partial, file);
}

/**
 * Copies a file as a phone writes it: its moov, the last box, names the place it was filmed in `udta/©xyz`.
 * @param {string} name - The copy, under fixtures/mp4-shapes/.
 * @param {string} from - Its path.
 * @return {void}
 */
function ensurePlace(name, from) {
  const file = path.join(fixturesDir, 'mp4-shapes', name);
  if (fs.existsSync(file)) return;
  const bytes = fs.readFileSync(from);
  const moov = bytes.lastIndexOf('moov') - 4;
  const size = bytes.readUInt32BE(moov);
  if (moov + size !== bytes.length) throw new Error(`the moov of ${from} is not its last box`);
  /** @param {string} type @param {Buffer} body */
  const box = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  const place = box('udta', box('\xa9xyz', Buffer.from('\x00\x12\x15\xc7+48.1000+011.5000/', 'latin1')));
  const partial = file + '.part.mp4';
  fs.writeFileSync(partial, Buffer.concat([bytes.subarray(0, moov), box('moov', Buffer.concat([bytes.subarray(moov + 8), place]))]));
  fs.renameSync(partial, file);
}

/**
 * A fixture's AAC config.
 * @param {string} name - Under fixtures/mp4-shapes/.
 * @return {Uint8Array}
 */
function aacConfig(name) {
  const bytes = fs.readFileSync(path.join(fixturesDir, 'mp4-shapes', name));
  const {start, end} = aacConfigRange(bytes);
  return new Uint8Array(bytes.subarray(start, end));
}

/**
 * The video's state, and a nudge to play when it is paused.
 * @return {Promise<Object>}
 */
async function videoState() {
  return browser.execute(() => {
    const video = window.fastStream?.currentVideo;
    if (!video) return {};
    if (video.paused) video.play().catch(() => {});
    const buffered = Array.from({length: video.buffered.length}, (_, i) => [video.buffered.start(i), video.buffered.end(i)]);
    return {
      player: window.fastStream.player?.constructor.name,
      currentTime: video.currentTime,
      readyState: video.readyState,
      duration: window.fastStream.duration,
      elementDuration: video.duration,
      buffered,
      error: video.error?.message || null,
      failed: !!window.fastStream.interfaceController?.failed,
    };
  });
}

/**
 * Waits until the video plays past a time.
 * @param {number} time - Seconds.
 * @param {string} label - For the log.
 * @return {Promise<Object>} The video's state.
 */
async function playPast(time, label) {
  let state = {};
  await browser.waitUntil(async () => {
    state = await videoState();
    return state.currentTime > time;
  }, {timeout: 45000, interval: 500}).catch(() => {});
  console.log(`      ${label}:`, JSON.stringify(state));
  return state;
}

/**
 * Opens the player at a source and waits for its time to move.
 * @param {string} source - The file's URL.
 * @return {Promise<Object>} What the video reported.
 */
async function playFor(source) {
  await browser.url(`/player/index.html?t=${Date.now()}#${source}`);
  return playPast(1, 'start');
}

/**
 * Seeks the player and waits for it to play on from there.
 * @param {number} time - Where to, in seconds.
 * @return {Promise<Object>} What the video reported.
 */
async function seekAndPlay(time) {
  await browser.execute((time) => {
    window.fastStream.currentTime = time;
  }, time);
  return playPast(time + 1, `after a seek to ${time} s`);
}

/**
 * Waits until the player's duration passes a time. A fragmented file without a mehd box
 * has the duration that has been parsed, which grows as its ranges come in.
 * @param {number} time - Seconds.
 * @return {Promise<number>} The duration when the wait ended.
 */
async function durationPast(time) {
  let duration = 0;
  await browser.waitUntil(async () => {
    duration = await browser.execute(() => window.fastStream.duration);
    return duration > time;
  }, {timeout: 30000, interval: 500}).catch(() => {});
  console.log(`      duration: ${duration}`);
  return duration;
}

describe('MP4 files of other shapes', function() {
  before(async function() {
    ensureFile('audio-only.mp4', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=10', '-c:a', 'aac', '-b:a', '64k']);
    ensurePlace('phone.mp4', path.join(fixturesDir, 'mp4-shapes', 'audio-only.mp4'));
    ensureFile('fragmented.mp4', ['-i', MP4_FIXTURE, '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov']);
    ensureFile('long-fragmented.mp4', ['-i', LONG_FIXTURE, '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov']);
    ensureFile('longer-fragmented.mp4',
        ['-stream_loop', '2', '-i', LONG_FIXTURE, '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov']);
    ensureFile('long-6.0.mp4', ['-i', LONG_FIXTURE, '-c:v', 'copy', '-af', 'aformat=channel_layouts=6.0', '-c:a', 'aac']);
    ensureFilmLayout('long-6.0-film.mp4', 'long-6.0.mp4');
    // Two audio tracks in two languages: the film's sound, and a tone.
    ensureFile('two-audio.mp4', [
      '-i',
      LONG_FIXTURE,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:duration=160',
      '-map',
      '0:v',
      '-map',
      '0:a',
      '-map',
      '1:a',
      '-c:v',
      'copy',
      '-c:a:0',
      'copy',
      '-c:a:1',
      'aac',
      '-shortest',
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:1',
      'language=jpn',
    ]);
    // Dolby AC-3 first, which Firefox does not decode, then the same sound in AAC.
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
    // Dolby AC-3 as its only sound, as a film with only Dolby Digital Plus had.
    ensureFile('ac3-only.mp4', ['-i', LONG_FIXTURE, '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'ac3']);

    const bytes = fs.readFileSync(LONG_FIXTURE);
    server = http.createServer((req, res) => {
      const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Range',
        'Access-Control-Expose-Headers': 'Content-Range',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        return res.end();
      }
      const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (req.url.startsWith('/in-two-pieces/')) {
        // A file of less than one of MP4Player's ranges, its moov at the end: half of it, a pause
        // long enough for the player to read that much, then the rest.
        const file = fs.readFileSync(path.join(fixturesDir, 'mp4-shapes', path.basename(req.url)));
        const start = Number(match?.[1] || 0);
        const end = Math.min(match?.[2] ? Number(match[2]) : file.length - 1, file.length - 1);
        res.writeHead(206, {...cors, 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${start}-${end}/${file.length}`});
        const body = file.subarray(start, end + 1);
        res.write(body.subarray(0, body.length >> 1));
        setTimeout(() => res.end(body.subarray(body.length >> 1)), 300);
        return;
      }
      if (!match) {
        res.writeHead(200, {...cors, 'Content-Type': 'video/mp4'});
        return res.end(bytes);
      }
      const start = Number(match[1]);
      const end = Math.min(match[2] ? Number(match[2]) : bytes.length - 1, bytes.length - 1);
      if (start > end) {
        res.writeHead(416, cors);
        return res.end();
      }
      res.writeHead(206, {...cors, 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${start}-${end}/*`});
      res.end(bytes.subarray(start, end + 1));
    });
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(LENGTHLESS_PORT, '127.0.0.1', resolve);
    });
  });

  after(async function() {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('plays an MP4 that has no video track', async function() {
    const state = await playFor(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/audio-only.mp4`);
    expect(state.currentTime).toBeGreaterThan(1);
    expect(state.failed).toBe(false);
  });

  it('plays an MP4 that names the place it was filmed, as phones write it', async function() {
    const state = await playFor(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/phone.mp4`);
    expect(state.currentTime).toBeGreaterThan(1);
    expect(state.failed).toBe(false);
    // Not the element's own player, which FastStream falls back to.
    expect(state.player).toBe('MP4Player');
  });

  // The first range reaches mp4box piece by piece (feedPiece): media then moov in a later piece
  // still plays.
  it('plays a short MP4 whose moov comes in a later piece of its first range', async function() {
    // The server cuts the file in half: this checks nothing if the moov moves to the first half.
    const file = fs.readFileSync(path.join(fixturesDir, 'mp4-shapes', 'audio-only.mp4'));
    expect(file.lastIndexOf('moov')).toBeGreaterThan(file.length / 2);
    const state = await playFor(`${LENGTHLESS_ORIGIN}/in-two-pieces/audio-only.mp4`);
    expect(state.currentTime).toBeGreaterThan(1);
    expect(state.failed).toBe(false);
  });

  it('plays a fragmented MP4', async function() {
    const state = await playFor(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/fragmented.mp4`);
    expect(state.currentTime).toBeGreaterThan(1);
    expect(state.duration).toBeCloseTo(10, 0);
    expect(state.failed).toBe(false);
  });

  it('plays a long fragmented MP4, far into it', async function() {
    const start = await playFor(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/long-fragmented.mp4`);
    expect(start.currentTime).toBeGreaterThan(1);
    expect(await durationPast(150)).toBeGreaterThan(150);
    const later = await seekAndPlay(120);
    expect(later.currentTime).toBeGreaterThan(121);
    expect(later.failed).toBe(false);
  });

  it('plays a fragmented MP4 bigger than its buffered ranges, past them and back', async function() {
    const start = await playFor(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/longer-fragmented.mp4`);
    expect(start.currentTime).toBeGreaterThan(1);
    // The first 30 ranges reach about 280 s of the 480.
    expect(await durationPast(250)).toBeGreaterThan(250);
    const middle = await seekAndPlay(250);
    expect(middle.currentTime).toBeGreaterThan(251);
    expect(await durationPast(450)).toBeGreaterThan(450);
    // The ranges' times, which say which ones have been played through and can go. The one
    // at the parse edge was given the metadata's duration as its end, 0 without a mehd box.
    const times = await browser.execute(() => {
      const client = window.fastStream;
      const frags = client.getFragments(client.player.getCurrentVideoLevelID()) || [];
      const timed = frags.filter((frag) => frag && frag.start !== undefined);
      return {
        count: frags.length,
        timed: timed.length,
        backwards: timed.filter((frag) => !(frag.end >= frag.start)).map((frag) => [frag.sn, frag.start, frag.end]),
      };
    });
    console.log('      ranges:', JSON.stringify(times));
    expect(times.timed).toBeGreaterThan(30);
    expect(times.backwards).toEqual([]);
    const later = await seekAndPlay(450);
    expect(later.currentTime).toBeGreaterThan(451);
    // Firefox sometimes stalls here with data buffered (its own stall, at readyState 2) until
    // MP4Player's watchdog nudges it: playback goes on from about 60 s.
    const back = await seekAndPlay(60);
    console.log('      nudged to:', await browser.execute(() => {
      const to = window.fastStream.player.stallWatchdog.nudgedTo;
      return Number.isNaN(to) ? 'not nudged' : to;
    }));
    expect(back.currentTime).toBeGreaterThan(61);
    expect(back.currentTime).toBeLessThan(70);
    expect(back.failed).toBe(false);
  });

  it('plays an MP4 whose sound is 6.0 AAC, as this ffmpeg writes it', async function() {
    // Lavc62.30 and older write the front centre after the front pair: relabelled. Lavc63.1 (CI's
    // Windows ffmpeg) writes it first: played as written. The next test does not depend on it.
    const asc = aacConfig('long-6.0.mp4');
    console.log(`      its AAC config: ${Buffer.from(asc).toString('hex')}, relabelled: ${!!windowsAacLayout(asc)}`);
    const state = await playFor(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/long-6.0.mp4`);
    expect(state.currentTime).toBeGreaterThan(1);
    expect(state.failed).toBe(false);
  });

  it('plays an MP4 whose 6.0 AAC has a lone side channel, as the reported film had', async function() {
    expect(windowsAacLayout(aacConfig('long-6.0-film.mp4'))).not.toBe(null);
    const state = await playFor(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/long-6.0-film.mp4`);
    expect(state.currentTime).toBeGreaterThan(1);
    expect(state.failed).toBe(false);
  });

  // MP4Player played the first audio track, always: a file whose first one Firefox
  // cannot decode failed outright, and a second language could not be chosen.
  it('plays an MP4 whose first audio track Firefox cannot decode, from the one it can', async function() {
    const state = await playFor(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/ac3-first.mp4`);
    const audio = await browser.execute(() => {
      const player = window.fastStream.player;
      return {
        codec: player.metaData.audioTracks[player.currentAudioTrack].codec,
        ac3: MediaSource.isTypeSupported('audio/mp4; codecs="ac-3"'),
        levels: Array.from(window.fastStream.getAudioLevels().keys()),
      };
    });
    console.log('      audio:', JSON.stringify(audio));
    expect(state.currentTime).toBeGreaterThan(1);
    expect(state.failed).toBe(false);
    // A Firefox that one day decodes AC-3 may play either. The AC-3 is listed too: it plays converted
    // (dolby-sound.e2e.mjs), but the AAC is taken first.
    if (!audio.ac3) {
      expect(audio.codec).toMatch(/^mp4a/);
      expect(audio.levels).toEqual(['1:0', '1:1']);
    }
  });

  // Its only sound in a codec Firefox cannot decode: an audio SourceBuffer of it threw "Codec not
  // supported". Since 2026-12 the sound plays converted (dolby-sound.e2e.mjs); without the conversion (it failed on
  // the page) the picture plays without sound, and the status line says why.
  it('plays the picture of an MP4 whose only sound Firefox cannot decode, and says why without the conversion', async function() {
    // An empty player, its options in (client-setup.e2e.mjs), then the source as main.mjs hands it over.
    await browser.url(`/player/index.html?t=${Date.now()}`);
    await browser.waitUntil(async () => browser.execute(() => !!window.fastStream?.optionsApplied),
        {timeout: 30000, timeoutMsg: 'the player never started'});
    const error = await browser.execute(async (url) => {
      try {
        const [{soundConversionFailed}, {VideoSource}, {URLUtils}] = await Promise.all([
          import('/player/players/DolbySound.mjs'),
          import('/player/VideoSource.mjs'),
          import('/player/utils/URLUtils.mjs'),
        ]);
        soundConversionFailed();
        window.fastStream.addSource(new VideoSource(url, {}, URLUtils.getModeFromURL(url)), true);
        return null;
      } catch (e) {
        return String(e);
      }
    }, `${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/ac3-only.mp4`);
    expect(error).toBe(null);
    const state = await playPast(1, 'start');
    const played = await browser.execute(() => ({
      ac3: MediaSource.isTypeSupported('audio/mp4; codecs="ac-3"'),
      audioTrack: window.fastStream.player.currentAudioTrack,
      notice: window.fastStream.interfaceController.statusManager.statusMessages.get('audio-unplayable').message,
    }));
    console.log('      played:', JSON.stringify(played));
    expect(state.currentTime).toBeGreaterThan(1);
    expect(state.failed).toBe(false);
    // A Firefox that one day decodes AC-3 plays it with its sound.
    if (!played.ac3) {
      expect(played.audioTrack).toBe(null);
      expect(played.notice).toContain('Dolby Digital (AC-3)');
    }
  });

  it('switches the audio track of an MP4 while it plays, and plays on', async function() {
    const start = await playFor(`${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/mp4-shapes/two-audio.mp4`);
    expect(start.currentTime).toBeGreaterThan(1);
    const levels = await browser.execute(() => Array.from(window.fastStream.getAudioLevels().values())
        .map((level) => ({id: level.id, language: level.language})));
    expect(levels.map((level) => level.language).sort()).toEqual(['eng', 'jpn']);
    const before = await browser.execute(() => window.fastStream.getCurrentAudioLevelID());
    const other = levels.find((level) => level.id !== before).id;
    const at = await browser.execute((id) => {
      window.fastStream.setCurrentAudioLevelID(id);
      return window.fastStream.currentTime;
    }, other);
    const after = await playPast(at + 3, 'after the switch');
    const audio = await browser.execute(() => {
      const player = window.fastStream.player;
      const buffered = player.audioSourceBuffer.buffered;
      const time = player.currentTime;
      return {
        id: window.fastStream.getCurrentAudioLevelID(),
        trackId: player.metaData.audioTracks[player.currentAudioTrack].id,
        segmented: player.mp4box.fragmentedTracks.map((track) => track.id),
        audioAtPlayhead: Array.from({length: buffered.length}, (_, i) => [buffered.start(i), buffered.end(i)])
            .some(([s, e]) => s <= time && time < e),
      };
    });
    console.log('      audio:', JSON.stringify(audio));
    expect(audio.id).toBe(other);
    expect(audio.segmented).toContain(audio.trackId);
    expect(audio.audioAtPlayhead).toBe(true);
    expect(after.currentTime).toBeGreaterThan(at + 3);
    expect(after.failed).toBe(false);
    // And it goes on loading the new track after a seek.
    const later = await seekAndPlay(100);
    expect(later.currentTime).toBeGreaterThan(101);
    expect(later.failed).toBe(false);
  });

  it('plays an MP4 from a server that does not give its length, far into it', async function() {
    const start = await playFor(`${LENGTHLESS_ORIGIN}/long-av.mp4`);
    expect(start.currentTime).toBeGreaterThan(1);
    const later = await seekAndPlay(120);
    expect(later.currentTime).toBeGreaterThan(121);
    expect(later.failed).toBe(false);
  });
});
