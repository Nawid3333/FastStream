// @ts-check
import {unplayableAudioCodecs} from './AudioCodecSupport.mjs';

// Matroska codec IDs of sound Firefox cannot play, as the sample entries the status line names.
const UNPLAYABLE = new Map([
  ['A_AC3', 'ac-3'],
  ['A_EAC3', 'ec-3'],
  ['A_AC4', 'ac-4'],
  ['A_TRUEHD', 'mlpa'],
  ['A_DTS', 'dtsc'],
  ['A_DTS/EXPRESS', 'dtse'],
  ['A_DTS/LOSSLESS', 'dtsl'],
]);
const PLAYABLE = /^A_(AAC|OPUS|VORBIS|FLAC|MPEG\/L[23]|PCM)/;

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const CODEC_ID = 0x86;
const CLUSTER = 0x1f43b675;

/**
 * An EBML element's head: its ID (the marker bits kept), its size and where its data starts.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @return {?{id: number, size: number, unknown: boolean, start: number}} Null when it does not fit.
 */
function elementAt(bytes, at) {
  const idLength = Math.clz32(bytes[at] || 0) - 23;
  if (idLength < 1 || idLength > 4 || at + idLength >= bytes.length) return null;
  let id = 0;
  for (let i = 0; i < idLength; i++) id = id * 256 + bytes[at + i];
  const sizeAt = at + idLength;
  const sizeLength = Math.clz32(bytes[sizeAt] || 0) - 23;
  if (sizeLength < 1 || sizeLength > 8 || sizeAt + sizeLength > bytes.length) return null;
  let size = bytes[sizeAt] & (0xff >> sizeLength);
  let unknown = size === (0xff >> sizeLength);
  for (let i = 1; i < sizeLength; i++) {
    size = size * 256 + bytes[sizeAt + i];
    unknown &&= bytes[sizeAt + i] === 0xff;
  }
  return {id, size, unknown, start: sizeAt + sizeLength};
}

/**
 * The sound of a Matroska (MKV, WebM) file from its track list, which comes before its media: the Segment's
 * top-level elements are walked by their sizes (its SeekHead names the track list's ID too).
 * @param {Uint8Array} bytes - The file from its start.
 * @return {?{unplayable: string[], playable: boolean}} Null when it is no Matroska file or its track list is not in it.
 */
export function matroskaAudioCodecs(bytes) {
  const header = elementAt(bytes, 0);
  if (!header || header.id !== EBML || header.unknown) return null;
  const segment = elementAt(bytes, header.start + header.size);
  if (!segment || segment.id !== SEGMENT) return null;
  let tracks = null;
  for (let at = segment.start; at < bytes.length;) {
    const element = elementAt(bytes, at);
    if (!element || element.id === CLUSTER) return null;
    if (element.id === TRACKS) {
      tracks = element;
      break;
    }
    if (element.unknown) return null;
    at = element.start + element.size;
  }
  if (!tracks) return null;
  const tracksEnd = tracks.unknown ? bytes.length : Math.min(bytes.length, tracks.start + tracks.size);
  const found = new Set();
  let playable = false;
  for (let at = tracks.start; at < tracksEnd;) {
    const entry = elementAt(bytes, at);
    if (!entry || entry.unknown) break;
    const entryEnd = Math.min(tracksEnd, entry.start + entry.size);
    for (let inner = entry.id === TRACK_ENTRY ? entry.start : entryEnd; inner < entryEnd;) {
      const child = elementAt(bytes, inner);
      if (!child || child.unknown) break;
      if (child.id === CODEC_ID && child.start + child.size <= entryEnd) {
        const id = String.fromCharCode(...bytes.subarray(child.start, child.start + child.size)).replace(/\0+$/, '');
        if (PLAYABLE.test(id)) playable = true;
        const codec = UNPLAYABLE.get(id) || UNPLAYABLE.get(id.split('/')[0]);
        if (codec) found.add(codec);
      }
      inner = child.start + child.size;
    }
    at = entry.start + entry.size;
  }
  return {unplayable: unplayableAudioCodecs(found), playable};
}
