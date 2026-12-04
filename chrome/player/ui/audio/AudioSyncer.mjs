// @ts-check
import {Localize} from '../../modules/Localize.mjs';
import {AudioUtils} from '../../utils/AudioUtils.mjs';
import {SubtitleSyncUtils} from '../../utils/SubtitleSyncUtils.mjs';
import {Utils} from '../../utils/Utils.mjs';
import {WebUtils} from '../../utils/WebUtils.mjs';
import {PressTracker} from '../PressTracker.mjs';
import {StatusTypes} from '../StatusManager.mjs';

// Volume values a second, as the audio analyzer measures them.
const RATE = 10;
// An added sound is measured in pieces of this many seconds, as the timeline comes to them.
const PIECE_SECONDS = 10;
// One wheel step, in milliseconds; with Shift ten times that.
const WHEEL_STEP_MS = 10;
// A shift from the wheel is applied once the wheel rests this long: each one resyncs the sound.
const WHEEL_SETTLE_MS = 300;

/**
 * Adds a decoded piece of sound to the volume values it falls in.
 * @param {Array<Float32Array>} planes - Its channels.
 * @param {number} sampleRate
 * @param {number} timestamp - Seconds, its first frame's.
 * @param {Map<number, [number, number]>} sums - Each value's sum of squares and count, by its index.
 */
export function addToVolumeSums(planes, sampleRate, timestamp, sums) {
  const frames = planes[0]?.length || 0;
  for (let i = 0; i < frames; i++) {
    const index = Math.floor((timestamp + i / sampleRate) * RATE);
    let square = 0;
    for (const plane of planes) square += plane[i] * plane[i];
    let sum = sums.get(index);
    if (!sum) {
      sum = [0, 0];
      sums.set(index, sum);
    }
    sum[0] += square / planes.length;
    sum[1]++;
  }
}

/**
 * @param {[number, number]} sum
 * @return {number} dB of full scale (a full-scale sine is -3 dB), at least the floor the analyzer has.
 */
export function volumeOf([sumOfSquares, count]) {
  if (!count || sumOfSquares <= 0) return AudioUtils.VOLUME_FLOOR_DB;
  return Math.max(AudioUtils.VOLUME_FLOOR_DB, 10 * Math.log10(sumOfSquares / count));
}

/**
 * An added sound's volume values as they are measured: its reader, its decoder once it is known to decode, and the
 * pieces asked for (measured in turn on the queue).
 * @typedef {{values: Map<number, number>, pieces: Set<number>, input: Promise<import('../../modules/remux/mediabunny.mjs').Input>,
 *   sink?: Promise<?import('../../modules/remux/mediabunny.mjs').AudioSampleSink>,
 *   queue: Promise<void>}} Measure
 */

/**
 * The sound syncer: the timeline with a line of the sound that plays, shifted as it plays. Dragged, or turned with the
 * wheel over it, the line moves and the sound with it. An added sound is set against the video's own sound (the
 * volume line above it); the video's own sound against its picture (the frames).
 */
export class AudioSyncer {
  /** @param {import('../../FastStreamClient.mjs').FastStreamClient} client */
  constructor(client) {
    this.client = client;
    this.started = false;
    /** @type {?string} The added sound synced; null for the video's own. */
    this.soundId = null;
    // The shift while it is dragged, in milliseconds; applied when it is let go.
    /** @type {?number} */
    this.pendingShift = null;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    this.wheelTimer = undefined;
    // The added sounds' volume values, in their own time: by sound, by index. One reader per sound, its pieces
    // measured one after another.
    /** @type {Map<string, Measure>} */
    this.measured = new Map();
    this.drawnKey = '';
    this.framesWereShown = false;
    this.onOpenHandle = this.onOpen.bind(this);
    this.onCloseHandle = this.onClose.bind(this);
    this.renderHandle = this.render.bind(this);

    this.track = WebUtils.create('div', '', 'timeline_track timeline_sound_track');
    this.canvas = /** @type {HTMLCanvasElement} */ (WebUtils.create('canvas', '', 'timeline_sound_canvas'));
    this.track.appendChild(this.canvas);
    this.setupInput();
  }

  /** @return {import('./AddedSounds.mjs').AddedSounds} */
  get added() {
    return this.client.addedSounds;
  }

  /**
   * Opens the syncer for a sound, or closes it when it is open for that sound already.
   * @param {?string} soundId - An added sound's; null for the video's own.
   */
  toggle(soundId) {
    const fineTimeControls = this.client.interfaceController.fineTimeControls;
    if (this.started && this.soundId === soundId) {
      if (!fineTimeControls.isStateActive(this.onOpenHandle)) {
        fineTimeControls.prioritizeState(this.onOpenHandle);
        return;
      }
      this.stop();
      return;
    }
    if (this.started) this.stop();
    this.soundId = soundId;
    this.start();
  }

  start() {
    if (this.started || !this.client.currentVideo) return;
    this.started = true;
    this.pendingShift = null;
    this.drawnKey = '';
    this.client.interfaceController.fineTimeControls.pushState(this.onOpenHandle, this.onCloseHandle);
  }

  stop() {
    if (!this.started) return;
    this.applyPending();
    this.started = false;
    this.client.interfaceController.fineTimeControls.removeState(this.onOpenHandle);
  }

  /** The syncer closes without applying a shift being dragged: its sound or its video is gone. */
  discard() {
    clearTimeout(this.wheelTimer);
    this.wheelTimer = undefined;
    this.pendingShift = null;
    this.stop();
  }

  /** The sound synced is gone (removed, another plays): the syncer closes. */
  soundsChanged() {
    if (this.started && this.soundId !== null && !this.added.get(this.soundId)) {
      this.discard();
    } else if (this.started && this.added.activeId !== this.soundId) {
      this.stop();
    }
    this.forgetGone();
  }

  /** Lets the measures of sounds that are gone go. */
  forgetGone() {
    for (const [id, measure] of this.measured) {
      if (!this.added.get(id)?.blob) {
        this.measured.delete(id);
        measure.input.then((input) => input.dispose(), () => {});
      }
    }
  }

  onOpen() {
    const fineTimeControls = this.client.interfaceController.fineTimeControls;
    fineTimeControls.on('render', this.renderHandle);
    fineTimeControls.ui.timelineTrackContainer.appendChild(this.track);
    fineTimeControls.ui.timelineAudio.style.height = '22px';
    // The video's own sound is set against its picture.
    this.framesWereShown = fineTimeControls.renderFrames;
    if (this.soundId === null) fineTimeControls.shouldRenderFrames(true);
    this.drawnKey = '';
    this.showShift(Localize.getMessage(this.soundId === null ? 'player_audio_sync_own_instructions' : 'player_audio_sync_instructions'));
    fineTimeControls.renderTimeline();
  }

  onClose() {
    const fineTimeControls = this.client.interfaceController.fineTimeControls;
    fineTimeControls.off('render', this.renderHandle);
    fineTimeControls.ui.timelineAudio.style.height = '';
    if (this.soundId === null && !this.framesWereShown) fineTimeControls.shouldRenderFrames(false);
    this.track.remove();
    this.client.interfaceController.setStatusMessage(StatusTypes.ADDED_SOUND, null, 'info');
  }

  /** @return {number} The shift of the sound synced, in milliseconds, as it shows (dragged or applied). */
  shift() {
    return this.pendingShift ?? this.added.getShift(this.soundId);
  }

  /**
   * @param {number} shift - Milliseconds.
   */
  moveTo(shift) {
    this.pendingShift = Math.round(shift);
    this.drawnKey = '';
    this.showShift();
    this.client.interfaceController.fineTimeControls.renderTimeline();
  }

  applyPending() {
    clearTimeout(this.wheelTimer);
    this.wheelTimer = undefined;
    if (this.pendingShift === null) return;
    const shift = this.pendingShift;
    this.pendingShift = null;
    this.added.setShift(this.soundId, shift);
  }

  /** @param {string} [instructions] - Said before the shift. */
  showShift(instructions) {
    const shift = Localize.getMessage('player_audio_sync_shift', [SubtitleSyncUtils.formatShift(this.shift() / 1000)]);
    this.client.interfaceController.setStatusMessage(StatusTypes.ADDED_SOUND, instructions ? `${instructions} ${shift}` : shift, 'info', instructions ? 8000 : 3000);
  }

  setupInput() {
    let lastX = 0;
    this.track.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      lastX = e.clientX;
      PressTracker.follow(e, {
        move: (event) => {
          const x = /** @type {MouseEvent} */ (event).clientX;
          const duration = this.client.player?.getVideo().duration;
          if (!(Number.isFinite(duration) && duration > 0) || !this.track.clientWidth) return;
          const seconds = (x - lastX) / this.track.clientWidth * /** @type {number} */ (duration);
          lastX = x;
          this.moveTo(this.shift() + seconds * 1000);
        },
        end: () => this.applyPending(),
      });
    });
    this.track.addEventListener('wheel', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const step = (e.shiftKey ? 10 : 1) * WHEEL_STEP_MS;
      this.moveTo(this.shift() + (e.deltaY < 0 ? step : -step));
      clearTimeout(this.wheelTimer);
      this.wheelTimer = setTimeout(() => this.applyPending(), WHEEL_SETTLE_MS);
    }, {passive: false});
  }

  /**
   * The timeline's 'render': the line drawn again when what it shows changed.
   * @param {number} minTime
   * @param {number} maxTime
   */
  render(minTime, maxTime) {
    if (!this.started || !this.client.player) return;
    const duration = this.client.player.getVideo().duration;
    if (!(Number.isFinite(duration) && duration > 0)) return;

    const sound = this.soundId === null ? null : this.added.get(this.soundId);
    if (this.soundId !== null && !sound?.blob) return;
    // Where its sound is in its own time: a copy starts at 0, its first sound at `start` in the file.
    const offset = this.shift() / 1000 + (sound?.start || 0);
    const values = sound ? this.valuesOf(sound, minTime - offset, maxTime - offset) : null;
    const version = sound ? this.measured.get(sound.id)?.values.size : this.client.audioAnalyzer.getVolumeData().length;
    const width = Math.round(this.track.clientWidth * (maxTime - minTime) / duration * window.devicePixelRatio);
    const height = Math.round((this.track.clientHeight || 22) * window.devicePixelRatio);
    // The values fill in as they are measured (the analyzer's background run, a piece decoded): twice a second at most.
    const key = `${minTime}|${maxTime}|${offset}|${version}|${width}|${height}|${Math.floor(Date.now() / 500)}`;
    if (key === this.drawnKey) return;
    this.drawnKey = key;

    this.canvas.style.left = minTime / duration * 100 + '%';
    this.canvas.style.width = (maxTime - minTime) / duration * 100 + '%';
    this.canvas.width = Math.max(1, width);
    this.canvas.height = Math.max(1, height);
    const context = this.canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, this.canvas.width, this.canvas.height);

    const own = this.client.audioAnalyzer.getVolumeData();
    const count = Math.round((maxTime - minTime) * RATE);
    const barWidth = Math.max(1, Math.floor(this.canvas.width / count / 2));
    const range = AudioUtils.VOLUME_CEILING_DB - AudioUtils.VOLUME_FLOOR_DB;
    context.fillStyle = 'rgb(255, 170, 40)';
    for (let i = 0; i < count; i++) {
      const index = Math.round((minTime + i / RATE - offset) * RATE);
      const volume = values ? values.get(index) : own[index];
      if (volume === undefined) continue;
      const level = Utils.clamp((volume - AudioUtils.VOLUME_FLOOR_DB) / range, 0, 1);
      context.fillRect(i / count * this.canvas.width, Math.floor((0.5 - level / 2) * this.canvas.height), barWidth, Math.ceil(level * this.canvas.height));
    }
  }

  /**
   * An added sound's volume values from one time to another (its own), measured as they are first needed.
   * @param {import('./AddedSounds.mjs').AddedSound} sound
   * @param {number} from - Seconds.
   * @param {number} to
   * @return {Map<number, number>}
   */
  valuesOf(sound, from, to) {
    let measure = this.measured.get(sound.id);
    if (!measure) {
      // Mediabunny (1.6 MB) only once a sound is measured: the player starts without it. The blob is taken now: a
      // sound removed before the import is done has none, and forgetGone disposes this input once it is made.
      const blob = /** @type {Blob} */ (sound.blob);
      const mediabunny = import('../../modules/remux/mediabunny.mjs');
      const input = mediabunny.then(({ALL_FORMATS, BlobSource, Input}) =>
        new Input({source: new BlobSource(blob), formats: ALL_FORMATS}));
      const opened = Promise.all([mediabunny, input]).then(async ([{AudioSampleSink}, reader]) => {
        const track = await reader.getPrimaryAudioTrack();
        return track && await track.canDecode() ? new AudioSampleSink(track) : null;
      });
      measure = {values: new Map(), pieces: new Set(), input, queue: opened.then(() => {})};
      measure.sink = opened;
      this.measured.set(sound.id, measure);
    }
    for (let piece = Math.max(0, Math.floor(from / PIECE_SECONDS)); piece * PIECE_SECONDS < to; piece++) {
      if (measure.pieces.has(piece)) continue;
      measure.pieces.add(piece);
      const current = /** @type {Measure} */ (measure);
      current.queue = current.queue.then(() => this.measurePiece(sound, current, piece))
          .catch((e) => {
            if (this.measured.get(sound.id) === current) console.warn('Could not measure the added sound', e);
          });
    }
    return measure.values;
  }

  /**
   * @param {import('./AddedSounds.mjs').AddedSound} sound
   * @param {Measure} measure
   * @param {number} piece
   */
  async measurePiece(sound, measure, piece) {
    const sink = await measure.sink;
    if (!sink || this.measured.get(sound.id) !== measure) return;
    /** @type {Map<number, [number, number]>} */
    const sums = new Map();
    for await (const sample of sink.samples(piece * PIECE_SECONDS, (piece + 1) * PIECE_SECONDS)) {
      try {
        const planes = [];
        for (let channel = 0; channel < sample.numberOfChannels; channel++) {
          const plane = new Float32Array(sample.numberOfFrames);
          sample.copyTo(plane, {planeIndex: channel, format: 'f32-planar'});
          planes.push(plane);
        }
        addToVolumeSums(planes, sample.sampleRate, sample.timestamp, sums);
      } finally {
        sample.close();
      }
    }
    if (this.measured.get(sound.id) !== measure) return;
    for (const [index, sum] of sums) measure.values.set(index, volumeOf(sum));
    this.drawnKey = '';
    if (this.started && this.soundId === sound.id) this.client.interfaceController.fineTimeControls.renderTimeline();
  }
}
