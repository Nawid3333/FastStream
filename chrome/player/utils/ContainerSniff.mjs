// @ts-check

// Servers and URLs can call a Matroska file video/mp4; mp4box then fails where Firefox's own
// player, which goes by the bytes, plays it.

/**
 * An MP4 starts with a box: a 32-bit size (0, 1, or at least 8), then four printable characters.
 * @param {Uint8Array} bytes - The file's first bytes.
 * @return {boolean} False when they cannot be the start of an MP4's first box; true when
 *     they can, or when fewer than 8 bytes tell nothing.
 */
export function startsLikeMp4(bytes) {
  if (bytes.length < 8) return true;
  const size = new DataView(bytes.buffer, bytes.byteOffset, 8).getUint32(0);
  if (size !== 0 && size !== 1 && size < 8) return false;
  for (let i = 4; i < 8; i++) {
    if (bytes[i] < 0x20 || bytes[i] > 0x7E) return false;
  }
  return true;
}

const TS_PACKET = 188;
// How far into a segment hls.js looks for a transport stream's first packet (TSDemuxer.syncOffset).
const TS_PROBE_WINDOW = TS_PACKET * 5;
// The boxes a fragmented MP4 init or media segment starts with, and their first letters.
const SEGMENT_FIRST_BOXES = new Set(['ftyp', 'styp', 'sidx', 'moof', 'emsg', 'prft', 'moov']);
const BOX_FIRST_LETTERS = new Set([...SEGMENT_FIRST_BOXES].map((type) => type.charCodeAt(0)));

/**
 * @param {Uint8Array} bytes
 * @param {number} at
 * @return {string} The four bytes there as characters.
 */
const fourCC = (bytes, at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

/**
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {number} packets - How many in a row must start with the sync byte, as far as the bytes go.
 * @return {boolean}
 */
function tsPacketsAt(bytes, at, packets) {
  for (let i = 0; i < packets && at + i * TS_PACKET < bytes.length; i++) {
    if (bytes[at + i * TS_PACKET] !== 0x47) return false;
  }
  return true;
}

/**
 * Whether a transport stream of three packets or more runs from `at` to the end (a last one cut short allowed).
 * @param {Uint8Array} bytes
 * @param {number} at
 * @return {boolean}
 */
function tsRunsToEnd(bytes, at) {
  if (bytes.length - at < TS_PACKET * 3) return false;
  for (let i = at; i < bytes.length; i += TS_PACKET) {
    if (bytes[i] !== 0x47) return false;
  }
  return true;
}

/**
 * Whether MP4 boxes, the first one a segment can start with, follow one another from `at` to exactly the end.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @return {boolean}
 */
function boxesRunToEnd(bytes, at) {
  if (bytes.length - at < 16 || !BOX_FIRST_LETTERS.has(bytes[at + 4]) ||
    !SEGMENT_FIRST_BOXES.has(fourCC(bytes, at + 4))) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = at;
  while (i + 8 <= bytes.length) {
    let size = view.getUint32(i);
    if (size === 0) return true;
    if (size === 1) {
      if (i + 16 > bytes.length) return false;
      size = view.getUint32(i + 8) * 2 ** 32 + view.getUint32(i + 12);
    }
    if (size < 8) return false;
    for (let c = i + 4; c < i + 8; c++) {
      if (bytes[c] < 0x20 || bytes[c] > 0x7E) return false;
    }
    i += size;
  }
  return i === bytes.length;
}

/**
 * Whether the bytes start as a segment hls.js reads: a transport stream (its first packet within the bytes hls.js
 * looks at), an MP4 box, ID3, ADTS or MPEG audio, AC-3, or WebVTT.
 * @param {Uint8Array} bytes
 * @return {boolean}
 */
function startsLikeSegment(bytes) {
  for (let i = 0; i < Math.min(TS_PROBE_WINDOW, bytes.length); i++) {
    if (bytes[i] === 0x47 && tsPacketsAt(bytes, i, 3)) return true;
  }
  if (bytes.length < 8) return true;
  if (SEGMENT_FIRST_BOXES.has(fourCC(bytes, 4)) && startsLikeMp4(bytes)) return true;
  if (fourCC(bytes, 0).startsWith('ID3') || (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0) ||
    (bytes[0] === 0x0B && bytes[1] === 0x77)) return true;
  const bom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 3 : 0;
  return String.fromCharCode(...bytes.subarray(bom, bom + 6)) === 'WEBVTT';
}

/**
 * Where a segment's media starts when its server put something else before it. Some streaming hosters serve each
 * HLS segment as a picture: a whole JPEG or PNG, then the transport stream. The site's player cuts the picture
 * off; hls.js looks for the stream's first packet only near the start, and fails ("fragParsingError").
 * The media is a transport stream or fragmented MP4 that runs from its start to the segment's end, which nothing
 * else does by chance.
 * @param {Uint8Array} bytes - The whole segment.
 * @return {number} Where its media starts: 0 when it starts as a segment does, or no media follows.
 */
export function wrappedMediaStart(bytes) {
  if (startsLikeSegment(bytes)) return 0;
  for (let i = 1; i + 16 <= bytes.length; i++) {
    if (bytes[i] === 0x47 ? tsRunsToEnd(bytes, i) : boxesRunToEnd(bytes, i)) return i;
  }
  return 0;
}
