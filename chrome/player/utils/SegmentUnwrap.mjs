// @ts-check
import {SEGMENT_FIRST_BOXES, mediaRun, startsLikeSegment} from './ContainerSniff.mjs';

// Some streaming hosters disguise each HLS segment as an image so that image CDNs carry it, and the site's own
// player takes the media out again. Seen: the stream after a whole picture; inside a PNG or WebP chunk; gzipped,
// with its length before it, inside a PNG's pixels. No marker or site is named here: media, or a gzip of it, is
// looked for wherever such a file can hold it. docs/notes/player.md, "Streams that hide what they are".

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
// The chunks that make a PNG's picture; any other chunk's data may hold media.
const PNG_PICTURE_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
const EXIF_HEADER = 'Exif\0\0';
// A media segment is a few MB (10 s of 4K, about 20 MB); a gzip or picture that unpacks to more is not one.
const MAX_UNPACKED = 32 * 1024 * 1024;
// What one segment may cost in all, whatever it holds: bytes unpacked, streams tried (a gzip with no
// length is tried at up to 11), and media with its length before it checked whole (each check reads it all).
const SEGMENT_BUDGET = {unpacked: 2 * MAX_UNPACKED, unpackTries: 24, framedChecks: 64};
// Packets a transport stream's PAT may come after: ffmpeg writes the SDT first.
const PAT_PACKETS = 8;
// Lengths tried for a gzip stream followed by filler: its last bytes may equal the filler's.
const GZIP_TRAILER = 8;

/**
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {number} length
 * @return {string}
 */
const ascii = (bytes, at, length) => String.fromCharCode(...bytes.subarray(at, at + length));

/**
 * @param {Uint8Array} bytes
 * @param {number} at
 * @return {number}
 */
const u32 = (bytes, at) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;

/** @typedef {typeof SEGMENT_BUDGET} Budget What a segment may still cost. */

/** @param {Budget} budget */
const canUnpack = (budget) => budget.unpacked > 0 && budget.unpackTries > 0;

/**
 * Unpacks with the browser's DecompressionStream, which gives nothing when bytes follow the stream's end.
 * @param {Uint8Array} bytes
 * @param {CompressionFormat} format
 * @param {Budget} budget
 * @return {Promise<Uint8Array|null>} Null when the bytes are not one whole stream, or unpack to too much.
 */
async function unpack(bytes, format, budget) {
  if (!canUnpack(budget)) return null;
  budget.unpackTries--;
  const input = /** @type {Uint8Array<ArrayBuffer>} */ (bytes);
  const reader = new Blob([input]).stream()
      .pipeThrough(new DecompressionStream(format)).getReader();
  /** @type {Uint8Array[]} */
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      budget.unpacked -= value.length;
      if (size > MAX_UNPACKED || budget.unpacked < 0) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * A chunk's data; `zlib` when it is compressed (a PNG's zTXt, or iTXt marked so).
 * @typedef {{data: Uint8Array, zlib?: boolean}} ChunkData
 * @typedef {{chunks: ChunkData[], pixels: (budget: Budget) => Promise<Uint8Array|null>}} PngParts
 */

/**
 * A PNG's chunks other than its picture's, and its raw pixel bytes (unfiltered, all channels, no colour applied).
 * @param {Uint8Array} bytes
 * @return {PngParts|null} Null when the bytes are no PNG.
 */
function pngParts(bytes) {
  if (bytes.length < 33 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return null;
  /** @type {ChunkData[]} */
  const chunks = [];
  /** @type {Uint8Array[]} */
  const idat = [];
  let header = null;
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = u32(bytes, at);
    const type = ascii(bytes, at + 4, 4);
    const data = bytes.subarray(at + 8, Math.min(at + 8 + length, bytes.length));
    if (type === 'IHDR') header = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    else if (!PNG_PICTURE_CHUNKS.has(type)) chunks.push(textOf(type, data));
    at += 12 + length;
  }
  return {chunks, pixels: async (budget) => header && idat.length ? await pngPixels(header, idat, budget) : null};
}

/**
 * What a chunk holds once its own header is off: Exif data after "Exif\0\0", a text chunk's text.
 * @param {string} type
 * @param {Uint8Array} data
 * @return {ChunkData}
 */
function textOf(type, data) {
  if (ascii(data, 0, EXIF_HEADER.length) === EXIF_HEADER) return {data: data.subarray(EXIF_HEADER.length)};
  const keywordEnd = type === 'tEXt' || type === 'zTXt' || type === 'iTXt' ? data.indexOf(0) : -1;
  if (keywordEnd < 0) return {data};
  if (type === 'tEXt') return {data: data.subarray(keywordEnd + 1)};
  if (type === 'zTXt') return {data: data.subarray(keywordEnd + 2), zlib: true};
  // iTXt: compressed or not, method, language\0, translated keyword\0, then the text.
  const language = data.indexOf(0, keywordEnd + 3);
  const translated = language < 0 ? -1 : data.indexOf(0, language + 1);
  return translated < 0 ? {data} : {data: data.subarray(translated + 1), zlib: data[keywordEnd + 1] === 1};
}

/**
 * @param {Uint8Array} header - IHDR's data.
 * @param {Uint8Array[]} idat
 * @param {Budget} budget
 * @return {Promise<Uint8Array|null>} Null for what this does not read: other than 8 or 16 bits a sample, or
 *     interlaced.
 */
async function pngPixels(header, idat, budget) {
  if (!canUnpack(budget) || header.length < 13) return null;
  const width = u32(header, 0);
  const height = u32(header, 4);
  const depth = header[8];
  const channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[header[9]];
  if (!channels || (depth !== 8 && depth !== 16) || header[12] !== 0) return null;
  const pixelBytes = channels * depth / 8;
  const stride = width * pixelBytes;
  if (!stride || (stride + 1) * height > MAX_UNPACKED) return null;
  const compressed = new Uint8Array(idat.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of idat) {
    compressed.set(part, at);
    at += part.length;
  }
  const raw = await unpack(compressed, 'deflate', budget);
  if (!raw || raw.length < (stride + 1) * height) return null;
  return unfilter(raw, stride, height, pixelBytes);
}

/**
 * Undoes a PNG's per-row filters (None, Sub, Up, Average, Paeth).
 * @param {Uint8Array} raw - Each row: its filter byte, then `stride` bytes.
 * @param {number} stride
 * @param {number} height
 * @param {number} pixelBytes
 * @return {Uint8Array|null}
 */
function unfilter(raw, stride, height, pixelBytes) {
  const out = new Uint8Array(stride * height);
  for (let row = 0; row < height; row++) {
    const filter = raw[row * (stride + 1)];
    const line = raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1));
    const at = row * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= pixelBytes ? out[at + x - pixelBytes] : 0;
      const up = row ? out[at - stride + x] : 0;
      const upLeft = row && x >= pixelBytes ? out[at - stride + x - pixelBytes] : 0;
      let predicted;
      if (filter === 0) predicted = 0;
      else if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else {
        return null;
      }
      out[at + x] = (line[x] + predicted) & 255;
    }
  }
  return out;
}

/**
 * A RIFF file's (WebP's) chunks.
 * @param {Uint8Array} bytes
 * @return {ChunkData[]}
 */
function riffChunks(bytes) {
  if (ascii(bytes, 0, 4) !== 'RIFF' || bytes.length < 20) return [];
  /** @type {ChunkData[]} */
  const chunks = [];
  for (let at = 12; at + 8 <= bytes.length;) {
    const length = (bytes[at + 4] | (bytes[at + 5] << 8) | (bytes[at + 6] << 16) | (bytes[at + 7] << 24)) >>> 0;
    chunks.push(textOf(ascii(bytes, at, 4), bytes.subarray(at + 8, Math.min(at + 8 + length, bytes.length))));
    at += 8 + length + (length & 1);
  }
  return chunks;
}

/**
 * The media in a part of a file: run to the part's end or to filler (mediaRun), gzipped, or with its length before it.
 * @param {Uint8Array} part
 * @param {Budget} budget
 * @return {Promise<Uint8Array|null>}
 */
async function mediaIn(part, budget) {
  const run = mediaRun(part, 0);
  if (run) return part.subarray(run.start, run.end);
  return await gzippedMedia(part, budget) ?? framedMedia(part, budget);
}

/**
 * Media gzipped somewhere in `part`: the gzip stream with its length (32 bits, big-endian) before it, or alone to the
 * part's end or to filler.
 * @param {Uint8Array} part
 * @param {Budget} budget
 * @return {Promise<Uint8Array|null>}
 */
async function gzippedMedia(part, budget) {
  if (!canUnpack(budget)) return null;
  let filler = part.length - 1;
  while (filler > 0 && part[filler - 1] === part[part.length - 1]) filler--;
  for (let at = part.indexOf(0x1F); at >= 0 && at + 18 <= part.length; at = part.indexOf(0x1F, at + 1)) {
    if (part[at + 1] !== 0x8B || part[at + 2] !== 0x08) continue;
    const framed = at >= 4 ? u32(part, at - 4) : 0;
    const ends = new Set(framed >= 18 && at + framed <= part.length ? [at + framed] : []);
    ends.add(part.length);
    if (filler > at && filler < part.length - 1) {
      for (let end = filler; end <= Math.min(filler + GZIP_TRAILER, part.length - 1); end++) ends.add(end);
    }
    for (const end of ends) {
      if (!canUnpack(budget)) return null;
      const unpacked = await unpack(part.subarray(at, end), 'gzip', budget);
      if (!unpacked) continue;
      const run = mediaRun(unpacked, 0);
      if (run) return unpacked.subarray(run.start, run.end);
      if (unpacked.length >= 16 && startsLikeSegment(unpacked)) return unpacked;
    }
  }
  return null;
}

/**
 * Media with its length (32 bits, big-endian) before it, then other bytes: a transport stream or MP4 boxes that run
 * exactly that far; a transport stream's PAT among its first packets.
 * @param {Uint8Array} part
 * @param {Budget} budget
 * @return {Uint8Array|null}
 */
function framedMedia(part, budget) {
  for (let at = 4; at + 16 <= part.length; at++) {
    const length = u32(part, at - 4);
    if (length < 16 || at + length >= part.length) continue;
    const ts = part[at] === 0x47 && length % 188 === 0 && part[at + 188] === 0x47 &&
      part[at + length - 188] === 0x47;
    if (!ts && !(u32(part, at) <= length && SEGMENT_FIRST_BOXES.has(ascii(part, at + 4, 4)))) continue;
    if (--budget.framedChecks < 0) return null;
    const media = part.subarray(at, at + length);
    const run = mediaRun(media, 0);
    if (run && run.end === length && (run.start === 0 || (ts && run.start < PAT_PACKETS * 188))) {
      return media.subarray(run.start);
    }
  }
  return null;
}

/**
 * The media a segment holds when it is disguised as something else.
 * @param {Uint8Array} bytes - The whole segment, decrypted.
 * @return {Promise<Uint8Array|null>} Null when it starts as a segment does, or no media was found in it. A PNG or
 *     WebP is never a segment, however its first bytes look.
 */
export async function unwrapSegment(bytes) {
  const png = pngParts(bytes);
  const riff = png ? [] : riffChunks(bytes);
  if (!png && !riff.length && startsLikeSegment(bytes)) return null;
  const run = mediaRun(bytes, 1);
  if (run) return bytes.subarray(run.start, run.end);
  const budget = {...SEGMENT_BUDGET};
  for (const chunk of png?.chunks ?? riff) {
    if (chunk.zlib && !canUnpack(budget)) continue;
    const part = chunk.zlib ? await unpack(chunk.data, 'deflate', budget) : chunk.data;
    const media = part && await mediaIn(part, budget);
    if (media) return media;
  }
  const pixels = await png?.pixels(budget);
  if (pixels) {
    const media = await mediaIn(pixels, budget);
    if (media) return media;
  }
  return await gzippedMedia(bytes, budget);
}
