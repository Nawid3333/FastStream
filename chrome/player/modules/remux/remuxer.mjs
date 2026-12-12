// @ts-check
import {EventEmitter} from '../eventemitter.mjs';
import {FSBlob} from '../FSBlob.mjs';
import {ALL_FORMATS, BlobSource, EncodedPacketSink, HLS, Input, Mp4OutputFormat} from './mediabunny.mjs';
import {MP4Writer} from './mp4-writer.mjs';
import {packetBudget} from './packet-budget.mjs';

/** @typedef {import('./mediabunny.mjs').InputAudioTrack} InputAudioTrack */

// No playlist: a UrlSource would send the file's headers to every address the playlist names.
const FILE_FORMATS = ALL_FORMATS.filter((format) => format !== HLS);

/**
 * The file a sound track is copied into: MP4 (.m4a) takes every compressed codec, MOV the PCM
 * kinds MP4 has no sample entry for (8-bit, A-law, mu-law).
 * @param {string} codec - As Mediabunny names it.
 * @return {{container: 'mp4'|'mov', extension: string}}
 */
export function audioContainer(codec) {
  const mp4 = /** @type {string[]} */ (new Mp4OutputFormat().getSupportedAudioCodecs());
  return mp4.includes(codec) ? {container: 'mp4', extension: 'm4a'} : {container: 'mov', extension: 'mov'};
}

/**
 * Copies a stream's video and audio into one MP4 as they are, where MP4Merger gives up:
 * WebM input, several mdat, moof or traf boxes, a zero sample duration, a codec it does not
 * list.
 *
 * Mediabunny reads each track (the init segment followed by the track's fragments), and its
 * packets go into the MP4 with nothing decoded or encoded, so the save is quick and
 * loses nothing. The re-encoder this replaces turned everything into H.264 and AAC with
 * WebCodecs encoders, which Firefox has on no Windows: there every such save failed. An
 * MP4 takes every codec a DASH stream carries (VP8, VP9, AV1, AVC, HEVC; AAC, Opus,
 * Vorbis, MP3, FLAC, AC-3, E-AC-3), so the file is always an .mp4.
 */
export class Remuxer extends EventEmitter {
  /**
   * @param {(callback: () => void) => void} [registerCancel] called with the function
   *     that cancels the save
   */
  constructor(registerCancel) {
    super();
    /** @type {FSBlob|null} */
    this.blobManager = new FSBlob();
    this.cancelled = false;
    this.destroyed = false;
    /** @type {Array<Input>} */
    this.inputs = [];
    this.writer = null;
    /** @type {(() => void)|null} */
    this.stopReading = null;
    if (registerCancel) {
      registerCancel(() => {
        this.cancel();
      });
    }
  }

  cancel() {
    this.cancelled = true;
    // A read waiting on the network ends now, not at the next packet.
    this.stopReading?.();
  }

  /**
   * Ends the save with 'Cancelled' once the user has cancelled it.
   */
  checkCancelled() {
    if (this.cancelled) {
      throw new Error('Cancelled');
    }
  }

  /**
   * @param {import('./mediabunny.mjs').Source} source a track's init segment followed by its fragments, or a whole file
   * @return {Input}
   */
  makeInput(source) {
    const input = new Input({
      source,
      formats: FILE_FORMATS,
    });
    // Disposed in destroy(), which every way out of convert() reaches.
    this.inputs.push(input);
    return input;
  }

  /**
   * The track's codec and the decoder config its first packet carries into the file.
   * @param {import('./mediabunny.mjs').InputVideoTrack|import('./mediabunny.mjs').InputAudioTrack} track a
   *     Mediabunny input track
   * @return {Promise<{codec: string, decoderConfig: VideoDecoderConfig|AudioDecoderConfig}>}
   */
  async describe(track) {
    const codec = await track.getCodec();
    if (!codec) {
      const id = await track.getInternalCodecId();
      throw new Error(`The ${track.type} codec (${id ?? 'unknown'}) cannot be saved`);
    }
    const decoderConfig = await track.getDecoderConfig();
    if (!decoderConfig) {
      throw new Error(`The ${track.type} track has no decoder config`);
    }
    return {codec, decoderConfig};
  }

  /**
   * Copies the streams into one MP4.
   *
   * @param {string|null|undefined} videoMimeType unused: Mediabunny reads the container from the data
   * @param {number} videoDuration in seconds; 0 when there is no video
   * @param {?(ArrayBuffer|Blob)} videoInitSegment - null without one
   * @param {string|null|undefined} audioMimeType unused, as videoMimeType
   * @param {number} audioDuration in seconds; 0 when there is no separate audio
   * @param {?(ArrayBuffer|Blob)} audioInitSegment - null without one
   * @param {Array<{track: number, getEntry: (options?: {keepPinned?: boolean}) => ReturnType<typeof import('../../players/SaveFragmentFetcher.mjs').savedEntry>}>} zippedFragments
   *     the saved fragments in order, each with what reads its data; track 0 is the video, 1 the audio
   * @return {Promise<Blob>} the MP4
   */
  async convert(videoMimeType, videoDuration, videoInitSegment, audioMimeType, audioDuration, audioInitSegment, zippedFragments) {
    try {
      const separateAudio = !!(audioDuration && audioInitSegment);
      if (!videoDuration && !separateAudio) {
        throw new Error('no video or audio');
      }

      // One Blob per track. A Blob made of Blobs only refers to them, so nothing is read
      // into memory here; Mediabunny reads what it needs as it goes. They are the player's
      // stored fragments, so the player keeps them (keepPinned) until the save is over: let
      // go of once read, a fragment could be freed, and its File on disk deleted, before
      // Mediabunny read it.
      const videoParts = videoDuration && videoInitSegment ? [videoInitSegment] : [];
      const audioParts = separateAudio ? [audioInitSegment] : [];
      for (const fragment of zippedFragments) {
        this.checkCancelled();
        const blob = await (await fragment.getEntry({keepPinned: true})).getData();
        (fragment.track === 0 ? videoParts : audioParts).push(blob);
      }

      const videoFile = new Blob(videoParts);
      const audioFile = new Blob(audioParts);
      const take = packetBudget(videoFile.size + audioFile.size);
      const videoInput = videoParts.length ? this.makeInput(new BlobSource(videoFile)) : null;
      const audioInput = separateAudio ? this.makeInput(new BlobSource(audioFile)) : null;
      const videoTrack = videoInput ? await videoInput.getPrimaryVideoTrack() : null;
      // Without a separate audio stream, the audio the video stream carries, if any.
      const audioTrack = audioInput ? await audioInput.getPrimaryAudioTrack() :
        videoInput ? await videoInput.getPrimaryAudioTrack() : null;
      if (audioInput && !audioTrack) {
        throw new Error('The audio stream has no audio track');
      }
      if (!videoTrack && !audioTrack) {
        throw new Error('no video or audio');
      }

      const video = videoTrack ? await this.describe(videoTrack) : null;
      const audio = audioTrack ? await this.describe(audioTrack) : null;

      this.writer = new MP4Writer(/** @type {FSBlob} */ (this.blobManager), {
        video: video?.codec ?? null,
        audio: audio?.codec ?? null,
      });
      await this.writer.start();

      // The two tracks go in together, the packet with the smaller timestamp first, so the
      // muxer does not hold one whole track back waiting for the other. Each track's
      // packets stay in their decode order.
      /**
       * @param {AsyncGenerator<import('./mediabunny.mjs').EncodedPacket, void, unknown>|null} packets
       * @return {Promise<IteratorResult<import('./mediabunny.mjs').EncodedPacket, void>>|{done: true, value?: undefined}}
       */
      const next = (packets) => packets ? packets.next() : {done: true};
      const videoPackets = videoTrack ? new EncodedPacketSink(videoTrack).packets() : null;
      const audioPackets = audioTrack ? new EncodedPacketSink(audioTrack).packets() : null;
      let videoHead = await next(videoPackets);
      let audioHead = await next(audioPackets);
      let videoMeta = video ? {decoderConfig: video.decoderConfig} : undefined;
      let audioMeta = audio ? {decoderConfig: audio.decoderConfig} : undefined;

      const duration = Math.max(videoDuration || 0, audioDuration || 0);
      let first = Infinity;
      let lastPercent = 0;

      while (!videoHead.done || !audioHead.done) {
        this.checkCancelled();
        const takeVideo = !videoHead.done && (audioHead.done || videoHead.value.timestamp <= audioHead.value.timestamp);
        // The one taken is not done: the loop runs while one is not, and takeVideo picks it.
        const packet = /** @type {import('./mediabunny.mjs').EncodedPacket} */ (takeVideo ? videoHead.value : audioHead.value);
        take(packet);

        // Waits until the file has taken it: reading runs no further ahead than writing.
        if (takeVideo) {
          await this.writer.add('video', packet, videoMeta);
          videoMeta = undefined;
          videoHead = await next(videoPackets);
        } else {
          await this.writer.add('audio', packet, audioMeta);
          audioMeta = undefined;
          audioHead = await next(audioPackets);
        }

        first = Math.min(first, packet.timestamp);
        if (duration > 0) {
          const percent = Math.min(100, Math.floor((packet.timestamp - first) / duration * 100));
          if (percent > lastPercent) {
            lastPercent = percent;
            this.emit('progress', percent / 100);
          }
        }
      }

      this.checkCancelled();
      const blob = await this.writer.finalize();
      this.emit('progress', 1);
      this.destroy();
      return blob;
    } catch (e) {
      // Nothing will read the pieces written so far.
      this.destroy(/* immediate */ true);
      throw e;
    }
  }

  /**
   * Copies one sound track into a file of its own, packet by packet: any codec Mediabunny
   * reads, Dolby and DTS included, which Firefox cannot play but a file can hold.
   * @param {import('./mediabunny.mjs').Source} source the file, or a track's init segment followed by its fragments
   * @param {(tracks: Array<InputAudioTrack>) => Promise<InputAudioTrack|null|undefined>} pick the track to copy
   * @param {number} duration in seconds, for the progress; 0 when not known
   * @return {Promise<{blob: Blob, extension: string}>}
   */
  async copyAudio(source, pick, duration) {
    try {
      const input = this.makeInput(source);
      this.stopReading = () => input.dispose();
      this.checkCancelled();
      const track = await pick(await input.getAudioTracks());
      if (!track) {
        throw new Error('The file has no such audio track');
      }
      const {codec, decoderConfig} = await this.describe(track);
      const {container, extension} = audioContainer(codec);
      this.writer = new MP4Writer(/** @type {FSBlob} */ (this.blobManager), {video: null, audio: codec}, undefined, container);
      await this.writer.start();

      /** @type {{decoderConfig: AudioDecoderConfig}|undefined} */
      let meta = {decoderConfig: /** @type {AudioDecoderConfig} */ (decoderConfig)};
      let first = Infinity;
      let lastPercent = 0;
      const take = packetBudget(await source.getSizeOrNull());
      for await (const packet of new EncodedPacketSink(track).packets()) {
        this.checkCancelled();
        take(packet);
        // Waits until the file has taken it: reading runs no further ahead than writing.
        await this.writer.add('audio', packet, meta);
        meta = undefined;
        first = Math.min(first, packet.timestamp);
        if (duration > 0 && Number.isFinite(duration)) {
          const percent = Math.min(100, Math.floor((packet.timestamp - first) / duration * 100));
          if (percent > lastPercent) {
            lastPercent = percent;
            this.emit('progress', percent / 100);
          }
        }
      }

      this.checkCancelled();
      const blob = await this.writer.finalize();
      this.emit('progress', 1);
      this.destroy();
      return {blob, extension};
    } catch (e) {
      this.destroy(/* immediate */ true);
      // A read the cancel stopped fails with the input's disposal, not as a cancel.
      throw this.cancelled ? new Error('Cancelled') : e;
    } finally {
      this.stopReading = null;
    }
  }

  /**
   * Frees what the save opened: the inputs, a file still being written and its pieces.
   * @param {boolean} [immediate] whether the pieces go now; after a save that worked, the
   *     file returned reads from them, so they stay until release(), as MP4Merger's do
   */
  destroy(immediate) {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;

    for (const input of this.inputs) {
      input.dispose();
    }
    this.inputs = [];

    if (this.writer) {
      // Stops a file still being written; a finished one stays as it is.
      this.writer.cancel().catch((e) => console.warn(e));
      this.writer = null;
    }

    if (immediate) {
      this.release(/* removeFiles */ true);
    }
  }

  /**
   * Closes the blob store the saved file's pieces are in, once nothing will read the file
   * again (SaveManager: its URL dropped and the download of it over). See MP4Merger's.
   * @param {boolean} [removeFiles] - Its files on disk go too (MP4Merger.release).
   */
  release(removeFiles = false) {
    const blobManager = this.blobManager;
    this.blobManager = null;
    blobManager?.close(removeFiles);
  }
}
