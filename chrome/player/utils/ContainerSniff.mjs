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
// How many packets of a found transport stream are searched for its PAT, where a segment starts.
const PAT_SEARCH_PACKETS = 8;
// The boxes a fragmented MP4 init or media segment starts with, and their first letters.
export const SEGMENT_FIRST_BOXES = new Set(['ftyp', 'styp', 'sidx', 'moof', 'emsg', 'prft', 'moov']);
const BOX_FIRST_LETTERS = new Set([...SEGMENT_FIRST_BOXES].map((type) => type.charCodeAt(0)));
// The boxes any MP4 may start with: a segment that does is left as it is.
const MP4_FIRST_BOXES = new Set([...SEGMENT_FIRST_BOXES, 'mdat', 'free', 'skip', 'wide', 'pdin', 'uuid']);
// Box headers read in all while looking for an fMP4 after something else: a crafted run of tiny boxes stays cheap.
const BOX_WALK_BUDGET = 1 << 20;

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
 * Where three whole transport stream packets or more, run from `at`, end: at the segment's end (fewer than 188
 * bytes after the last are let be), or where filler starts. `failed` keeps, per place in a packet, where a run
 * broke: any start before it at that place breaks there too, so a segment is read once, however many sync bytes it
 * holds.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {Int32Array} failed - TS_PACKET entries, -1 for none yet.
 * @param {number} filler - Where the bytes' last value starts repeating to the end (fillerStart).
 * @return {number} The end of the run's last packet, or -1.
 */
function tsRunEnd(bytes, at, failed, filler) {
  const place = at % TS_PACKET;
  if (failed[place] > at) return -1;
  let p = at;
  for (; p + TS_PACKET <= bytes.length; p += TS_PACKET) {
    if (bytes[p] !== 0x47) break;
  }
  const packets = (p - at) / TS_PACKET;
  if (packets >= 3 && (p + TS_PACKET > bytes.length || p >= filler)) return p;
  failed[place] = p;
  return -1;
}

/**
 * Where the bytes end in one value repeated: an image's pixels after what was packed into them.
 * @param {Uint8Array} bytes
 * @return {number} Where the repeats start; the length when the last two bytes differ.
 */
function fillerStart(bytes) {
  let i = bytes.length - 1;
  while (i > 0 && bytes[i - 1] === bytes[bytes.length - 1]) i--;
  return i > 0 && i < bytes.length - 1 ? i : bytes.length;
}

/**
 * Where a transport stream found from `at` starts as a segment: at its PAT (payload start, PID 0) among its first
 * packets, else at `at`. A picture's last bytes hold a sync byte 188 before the stream by chance, 1 time in 256.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @return {number}
 */
function patAtOrAfter(bytes, at) {
  for (let p = at; p < at + PAT_SEARCH_PACKETS * TS_PACKET && p + TS_PACKET <= bytes.length; p += TS_PACKET) {
    if ((bytes[p + 1] & 0x5F) === 0x40 && bytes[p + 2] === 0) return p;
  }
  return at;
}

/**
 * Whether MP4 boxes, the first one a segment can start with, follow one another from `at` to exactly the end.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {{left: number}} budget - Box headers it may still read.
 * @return {boolean}
 */
function boxesRunToEnd(bytes, at, budget) {
  if (budget.left <= 0 || bytes.length - at < 16 || !BOX_FIRST_LETTERS.has(bytes[at + 4]) ||
    !SEGMENT_FIRST_BOXES.has(fourCC(bytes, at + 4))) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = at;
  while (i + 8 <= bytes.length) {
    if (--budget.left < 0) return false;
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
export function startsLikeSegment(bytes) {
  for (let i = 0; i < Math.min(TS_PROBE_WINDOW, bytes.length); i++) {
    if (bytes[i] === 0x47 && tsPacketsAt(bytes, i, 3)) return true;
  }
  if (bytes.length < 8) return true;
  if (MP4_FIRST_BOXES.has(fourCC(bytes, 4)) && startsLikeMp4(bytes)) return true;
  if (fourCC(bytes, 0).startsWith('ID3') || (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0) ||
    (bytes[0] === 0x0B && bytes[1] === 0x77)) return true;
  const bom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 3 : 0;
  return String.fromCharCode(...bytes.subarray(bom, bom + 6)) === 'WEBVTT';
}

/**
 * Where media runs in bytes that hold something else too. Some streaming hosters serve each HLS segment as a
 * picture: a whole JPEG or PNG, then the transport stream; hls.js looks for the stream's first packet only near the
 * start, and fails ("fragParsingError"). The media is a transport stream or fragmented MP4 that runs to the
 * bytes' end, or a transport stream that runs to filler (the rest of an image it was packed into); nothing else
 * does by chance. A transport stream starts at its PAT. One pass over the bytes.
 * @param {Uint8Array} bytes
 * @param {number} from - Where to start looking.
 * @return {{start: number, end: number}|null}
 */
export function mediaRun(bytes, from) {
  const failed = new Int32Array(TS_PACKET).fill(-1);
  const budget = {left: BOX_WALK_BUDGET};
  const filler = fillerStart(bytes);
  for (let i = from; i + 16 <= bytes.length; i++) {
    if (bytes[i] === 0x47) {
      const end = tsRunEnd(bytes, i, failed, filler);
      if (end >= 0) return {start: patAtOrAfter(bytes, i), end};
    } else if (boxesRunToEnd(bytes, i, budget)) {
      return {start: i, end: bytes.length};
    }
  }
  return null;
}
