// @ts-check
import {EncodedAudioPacketSource, EncodedVideoPacketSource, MovOutputFormat, Mp4OutputFormat, Output, StreamTarget} from './mediabunny.mjs';
import {TimestampRebaser} from './TimestampRebaser.mjs';
/**
 * A Mediabunny encoded packet: one piece of a track's encoded data (mediabunny.d.mts gives
 * Mediabunny's own types).
 * @typedef {import('./mediabunny.mjs').EncodedPacket} EncodedPacket
 */

/**
 * A piece of the file (store): what of it is written, its bytes, and once it is full the
 * blob manager's identifier of them in their place.
 * @typedef {{filledRanges: Array<[number, number]>, data: Uint8Array|string, flushed: boolean}} Piece
 */
// The file is kept in RAM in pieces of this size, and each piece that is full moves to
// the blob manager (disk).
const PIECE_SIZE = 16 * 1024 * 1024;

/**
 * Writes packets copied from a stream into a fragmented MP4, with Mediabunny.
 *
 * Takes Mediabunny's packets as its readers give them, in decode order per track, and
 * gives the file back as a Blob. The file starts at 0: see TimestampRebaser.mjs.
 */
export class MP4Writer {
  /**
   * @param {import('../FSBlob.mjs').FSBlob} blobManager the FSBlob full pieces move to
   * @param {{video: ?string, audio: ?string}} tracks each track's codec as Mediabunny
   *     names it ('vp9', 'opus', ...), or null for a track the file does not have
   * @param {number} [pieceSize] how much to keep in RAM at a time, for the tests
   * @param {'mp4'|'mov'} [container] MOV for a codec MP4 does not take (audioContainer)
   */
  constructor(blobManager, tracks, pieceSize = PIECE_SIZE, container = 'mp4') {
    this.blobManager = blobManager;
    this.pieceSize = pieceSize;
    this.type = container === 'mov' ? 'video/quicktime' : tracks.video ? 'video/mp4' : 'audio/mp4';
    /** @type {Array<Piece>} */
    this.pieces = [];
    this.error = null;
    // One packet at a time, in the order they came: the muxer takes a track's packets in
    // decode order.
    this.muxing = Promise.resolve();

    /**
     * @type {{video?: import('./mediabunny.mjs').EncodedVideoPacketSource,
     *   audio?: import('./mediabunny.mjs').EncodedAudioPacketSource}}
     */
    this.sources = {};
    if (tracks.video) {
      this.sources.video = new EncodedVideoPacketSource(/** @type {import('./mediabunny.mjs').VideoCodec} */ (tracks.video));
    }
    if (tracks.audio) {
      this.sources.audio = new EncodedAudioPacketSource(/** @type {import('./mediabunny.mjs').AudioCodec} */ (tracks.audio));
    }
    // It hands back one of the tracks it was given: the keys of sources.
    this.rebaser = new TimestampRebaser(Object.keys(this.sources), (track, timestamp, item) => {
      this.mux(/** @type {'video'|'audio'} */ (track), timestamp, item);
    });

    this.output = new Output({
      format: container === 'mov' ? new MovOutputFormat({fastStart: 'fragmented'}) : new Mp4OutputFormat({fastStart: 'fragmented'}),
      target: new StreamTarget(new WritableStream({
        write: (chunk) => {
          if (chunk.type !== 'write') {
            throw new Error(`MP4Writer: Mediabunny sent a ${chunk.type} chunk`);
          }
          this.store(chunk.data, chunk.position);
        },
      })),
    });
    if (this.sources.video) {
      this.output.addVideoTrack(this.sources.video);
    }
    if (this.sources.audio) {
      this.output.addAudioTrack(this.sources.audio);
    }
  }

  /**
   * Opens the file. Packets can be added after this resolves.
   */
  async start() {
    await this.output.start();
  }

  /**
   * Adds a packet.
   *
   * @param {'video'|'audio'} track
   * @param {EncodedPacket} packet the next of its track, in decode order
   * @param {Object} [meta] the first packet of a track carries its decoder config:
   *     `{decoderConfig}`
   * @return {Promise<void>} resolves once the file has taken it (the first packets wait in
   *     TimestampRebaser until every track has sent one), and rejects with the first error
   *     the file hit
   */
  add(track, packet, meta) {
    if (!this.error) {
      try {
        // Whole microseconds: seconds would gather float error in the subtraction.
        this.rebaser.push(track, packet.microsecondTimestamp, {packet, meta});
      } catch (e) {
        this.fail(/** @type {Error} */ (e));
      }
    }
    return this.muxing.then(() => {
      if (this.error) {
        throw this.error;
      }
    });
  }

  /**
   * Queues a packet the rebaser passed on.
   *
   * @param {'video'|'audio'} track
   * @param {number} timestamp the packet's, moved, in microseconds
   * @param {{packet: EncodedPacket, meta: Object}} item
   */
  mux(track, timestamp, {packet, meta}) {
    const moved = packet.clone({timestamp: timestamp / 1e6});
    const source = this.sources[track];
    this.muxing = this.muxing
        // A packet comes only for a track the file has: one with a source.
        .then(() => this.error ? undefined : /** @type {NonNullable<typeof source>} */ (source).add(moved, meta))
        .catch((e) => this.fail(e));
  }

  /**
   * @param {Error} e
   */
  fail(e) {
    if (!this.error) {
      this.error = e;
    }
  }

  /**
   * Finishes the file, once every chunk has been added.
   *
   * @return {Promise<Blob>} the MP4
   */
  async finalize() {
    this.rebaser.flush();
    await this.muxing;
    if (this.error) {
      throw this.error;
    }
    await this.output.finalize();
    return this.assemble();
  }

  /**
   * Stops writing. Does nothing once finalize() has begun.
   */
  async cancel() {
    if (this.output.state === 'pending' || this.output.state === 'started') {
      await this.output.cancel();
    }
  }

  /**
   * Puts data where Mediabunny says it goes. A piece moves to the blob manager as soon
   * as it is full; Mediabunny writes a fragmented MP4 front to back, so nothing comes
   * back to a piece after that.
   *
   * @param {Uint8Array} data
   * @param {number} position where data starts in the file
   */
  store(data, position) {
    const pieceSize = this.pieceSize;
    const startPos = position;
    const endPos = position + data.byteLength;
    const startPiece = Math.floor(startPos / pieceSize);
    const endPiece = Math.floor((endPos - 1) / pieceSize);

    for (let i = startPiece; i <= endPiece; i++) {
      let piece = this.pieces[i];
      if (!piece) {
        piece = {
          filledRanges: [],
          data: new Uint8Array(pieceSize),
          flushed: false,
        };
        this.pieces[i] = piece;
      }

      if (piece.flushed) {
        throw new Error('MP4Writer: data came back to a piece already moved to disk');
      }

      const start = Math.max(startPos, i * pieceSize);
      const end = Math.min(endPos, (i + 1) * pieceSize);
      const offset = start - i * pieceSize;
      const length = end - start;

      // Its bytes: not flushed (above).
      /** @type {Uint8Array} */ (piece.data).set(data.subarray(start - startPos, end - startPos), offset);
      piece.filledRanges.push([offset, offset + length]);

      // Merge filled ranges
      /** @type {Array<[number, number]>} */
      const newFilledRanges = [];
      const ranges = piece.filledRanges;
      /** @type {[number, number]|undefined} */
      let last;
      ranges.sort(function(a, b) {
        return a[0]-b[0] || a[1]-b[1];
      });
      ranges.forEach(function(r) {
        if (!last || r[0] > last[1]) {
          newFilledRanges.push(last = r);
        } else if (r[1] > last[1]) {
          last[1] = r[1];
        }
      });
      piece.filledRanges = newFilledRanges;

      // Check if the piece is full
      if (piece.filledRanges.length === 1 && piece.filledRanges[0][0] === 0 && piece.filledRanges[0][1] === pieceSize) {
        // Full but not yet flushed: its data is still its bytes.
        piece.data = this.blobManager.createBlob(/** @type {Uint8Array} */ (piece.data));
        piece.flushed = true;
      }
    }
  }

  /**
   * @return {Promise<Blob>} the pieces, back in one file
   */
  async assemble() {
    // Every piece but the last is full and on disk
    for (let i = 0; i < this.pieces.length; i++) {
      if (!this.pieces[i]) {
        throw new Error('MP4Writer: a piece of the file was never written');
      }
    }

    const data = await Promise.all(this.pieces.map((piece, i) => {
      if (piece.flushed) {
        // Flushed: its data is the blob manager's identifier.
        return this.blobManager.getBlob(/** @type {string} */ (piece.data));
      } else if (i === this.pieces.length - 1) {
        // Last piece: up to where it was filled
        const end = piece.filledRanges[piece.filledRanges.length - 1][1];
        return /** @type {Uint8Array} */ (piece.data).slice(0, end);
      } else {
        throw new Error('MP4Writer: a piece before the last was never filled');
      }
    }));

    // Its own pieces, staged for this file: none is gone before it is assembled.
    return new Blob(/** @type {BlobPart[]} */ (data), {
      type: this.type,
    });
  }
}
