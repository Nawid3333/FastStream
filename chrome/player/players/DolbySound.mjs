// @ts-check
// Dolby Digital sound (AC-3, E-AC-3), which Firefox does not decode, played all the same: Mediabunny's WebAssembly
// build of ffmpeg's decoder (@mediabunny/ac3) decodes it, Mediabunny mixes it to stereo and has Firefox encode it as
// Opus (WebCodecs), and the Opus goes into the video's own audio SourceBuffer a little ahead of the playhead
// (MP4Player). One media element: the sound keeps step with the picture by itself.

import {boundedMp4Source} from './mp4/MP4AudioSave.mjs';

/** @typedef {typeof import('../modules/remux/mediabunny.mjs')} Mediabunny */
/** @typedef {import('./mp4/SourceBufferWrapper.mjs').SourceBufferWrapper} SourceBufferWrapper */

/** What the SourceBuffer of a converted track takes. */
export const CONVERTED_MIME = 'audio/mp4; codecs="opus"';
// mp4box's names of Dolby Digital and Dolby Digital Plus.
const DOLBY = new Set(['ac-3', 'ec-3']);
const BITRATE = 160000;
// Short fragments: after a seek the sound is there soon.
const FRAGMENT_SECONDS = 0.5;
// How often a conversion waiting for the playhead looks again; a seek or a reset wakes it at once.
const ROOM_POLL_MS = 500;
// A read of the file that failed (the network) is tried again after these waits, as the picture's ranges are
// (MP4Player's RANGE_RETRY_DELAYS_MS); only then is the conversion given up.
const READ_RETRY_MS = [2000, 4000, 8000];

let failed = false;

/**
 * @param {string|undefined} codec - mp4box's codec string.
 * @return {boolean} The track's sound is Dolby Digital and this Firefox can convert it.
 */
export function canConvertSound(codec) {
  return !failed && DOLBY.has((codec || '').toLowerCase()) && typeof AudioEncoder === 'function' &&
    typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(CONVERTED_MIME);
}

/** A conversion failed: on this page Dolby plays without its sound from now on, as Firefox alone plays it. */
export function soundConversionFailed() {
  failed = true;
}

/** @type {?Promise<Mediabunny>} */
let loaded = null;

/** @return {Promise<Mediabunny>} Mediabunny, with the Dolby decoder registered. */
function loadDecoder() {
  loaded ??= (async () => {
    const mediabunny = await import('../modules/remux/mediabunny.mjs');
    // Its worker from its file: the extension's policy loads no blob: worker.
    /** @type {any} */ (globalThis)[Symbol.for('@mediabunny/ac3:workerUrl')] =
      new URL('../modules/remux/mediabunny-ac3.worker.js', import.meta.url).href;
    const {registerAc3Decoder} = await import('../modules/remux/mediabunny-ac3.mjs');
    registerAc3Decoder();
    return mediabunny;
  })();
  return loaded;
}

/**
 * @typedef {{size: number, read: (start: number, end: number) => Promise<Uint8Array>, close: () => void}} SoundFile
 * The file, read in byte ranges (the player's stored ranges).
 */

/**
 * @typedef {{from: number, cancelled: boolean, wake: ?(() => void)}} Run
 * One conversion, from a time on.
 */

/**
 * @param {Uint8Array[]} parts
 * @return {Uint8Array<ArrayBuffer>}
 */
function joined(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export class SoundConverter {
  /**
   * @param {SoundFile} file
   * @param {number} trackId - The track's id in the file (its tkhd).
   * @param {SourceBufferWrapper} wrapper - The audio SourceBuffer, made for CONVERTED_MIME.
   * @param {{playhead: () => number, ahead: () => number, ended: () => void, failed: (error: unknown) => void}} events
   *   ahead: seconds to convert past the playhead.
   * @param {() => Promise<Mediabunny>} [load] - The tests' Mediabunny.
   */
  constructor(file, trackId, wrapper, events, load = loadDecoder) {
    this.file = file;
    this.trackId = trackId;
    this.wrapper = wrapper;
    this.events = events;
    this.load = load;
    /** @type {?Run} */
    this.run = null;
    // The last sample converted reached the track's end.
    this.ended = false;
    this.destroyed = false;
    // A read of the file failed since the last one that worked, and how often the run was tried again for it.
    this.readFailed = false;
    this.readRetries = 0;
    /**
     * @type {?Promise<{mediabunny: Mediabunny, input: import('../modules/remux/mediabunny.mjs').Input,
     *   track: import('../modules/remux/mediabunny.mjs').InputAudioTrack}>}
     */
    this.opened = null;
  }

  /**
   * Converts from the time on, instead of the conversion running: what that one queued is the caller's to remove.
   * @param {number} time - Seconds.
   */
  start(time) {
    if (this.destroyed) return;
    this.stopRun();
    this.ended = false;
    /** @type {Run} */
    const run = {from: Math.max(0, time), cancelled: false, wake: null};
    this.run = run;
    this.convert(run).catch((e) => {
      if (run.cancelled || this.destroyed) return;
      if (this.readFailed && this.readRetries < READ_RETRY_MS.length) {
        console.warn('A read for the converted sound failed; trying again', e);
        setTimeout(() => {
          if (this.run === run && !this.destroyed) this.start(this.events.playhead());
        }, READ_RETRY_MS[this.readRetries++]);
        return;
      }
      this.stopRun();
      this.events.failed(e);
    });
  }

  /** The playhead moved: a conversion waiting for it looks again. */
  wake() {
    this.run?.wake?.();
  }

  stopRun() {
    const run = this.run;
    if (!run) return;
    run.cancelled = true;
    run.wake?.();
    this.run = null;
  }

  destroy() {
    this.destroyed = true;
    this.stopRun();
    this.file.close();
    // Its reads and caches go with it.
    this.opened?.then(({input}) => input.dispose(), () => {});
  }

  /**
   * @param {number} start
   * @param {number} end
   * @return {Promise<Uint8Array>}
   */
  async read(start, end) {
    try {
      const bytes = await this.file.read(start, end);
      this.readFailed = false;
      return bytes;
    } catch (e) {
      this.readFailed = true;
      throw e;
    }
  }

  open() {
    const opened = this.opened ??= (async () => {
      const mediabunny = await this.load();
      const input = new mediabunny.Input({
        formats: mediabunny.ALL_FORMATS,
        source: boundedMp4Source(mediabunny.CustomSource, {
          getSize: () => this.file.size,
          read: (start, end) => this.read(start, end),
        }),
      });
      const track = (await input.getAudioTracks()).find((audio) => audio.id === this.trackId);
      if (!track) throw new Error(`The file has no audio track ${this.trackId}`);
      if (!(await track.canDecode())) throw new Error(`No decoder for ${track.codec}`);
      return {mediabunny, input, track};
    })();
    // A failed opening (a read) is made again by the next run.
    opened.catch(() => {
      if (this.opened === opened) this.opened = null;
    });
    return opened;
  }

  /** @param {Run} run */
  async convert(run) {
    const {mediabunny, track} = await this.open();
    if (run.cancelled) return;

    let ftyp = new Uint8Array(0);
    let moof = new Uint8Array(0);
    // A seek's conversion starts at 0, and the SourceBuffer's offset puts it at its time.
    /** @type {?number} */
    let first = null;
    const output = new mediabunny.Output({
      target: new mediabunny.NullTarget(),
      format: new mediabunny.Mp4OutputFormat({
        fastStart: 'fragmented',
        minimumFragmentDuration: FRAGMENT_SECONDS,
        onFtyp: (data) => {
          ftyp = data.slice();
        },
        onMoov: (data) => {
          if (!run.cancelled) this.append(joined(ftyp, data), false);
        },
        onMoof: (data) => {
          moof = data.slice();
        },
        onMdat: (data) => {
          if (!run.cancelled) this.append(joined(moof, data), true);
        },
      }),
    });
    const source = new mediabunny.AudioSampleSource({
      codec: 'opus',
      bitrate: BITRATE,
      transform: {numberOfChannels: 2, sampleRate: 48000},
    });
    output.addAudioTrack(source);

    try {
      await output.start();
      for await (const sample of new mediabunny.AudioSampleSink(track).samples(run.from)) {
        if (run.cancelled) {
          sample.close();
          break;
        }
        if (first === null) {
          first = sample.timestamp;
          this.wrapper.setTimestampOffset(first).catch((e) => console.warn('The converted sound\'s offset was refused', e));
        }
        const end = sample.timestamp + sample.duration;
        sample.setTimestamp(sample.timestamp - first);
        try {
          await source.add(sample);
        } finally {
          sample.close();
        }
        // Converting again: the reads work.
        this.readRetries = 0;
        await this.room(run, end);
      }
    } catch (e) {
      await output.cancel().catch(() => {});
      throw e;
    }
    if (run.cancelled) {
      await output.cancel().catch(() => {});
      return;
    }
    await output.finalize();
    if (run.cancelled) return;
    this.ended = true;
    this.events.ended();
  }

  /**
   * @param {Uint8Array<ArrayBuffer>} data
   * @param {boolean} media - A media segment, which a reset drops while it is queued.
   */
  append(data, media) {
    this.wrapper.appendBuffer(data, {media}).catch((e) => {
      if (/** @type {Error} */ (e)?.name !== 'AbortError') console.warn('The converted sound was refused', e);
    });
  }

  /**
   * Waits while the conversion is far enough past the playhead (events.ahead).
   * @param {Run} run
   * @param {number} end - Seconds: where the conversion is.
   */
  async room(run, end) {
    while (!run.cancelled && end - this.events.playhead() > this.events.ahead()) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ROOM_POLL_MS);
        run.wake = () => {
          clearTimeout(timer);
          resolve(undefined);
        };
      });
      run.wake = null;
    }
  }
}
