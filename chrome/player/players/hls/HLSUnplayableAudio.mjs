// @ts-check
import {isAudioCodec, isUnplayableAudioCodec, unplayableAudioCodecs} from '../AudioCodecSupport.mjs';

const STREAM_INF = '#EXT-X-STREAM-INF:';
const MEDIA = '#EXT-X-MEDIA:';
const TEXT_CODECS = new Set(['wvtt', 'stpp', 'tx3g', 'c608']);

/**
 * A playlist tag's attributes in their order, values as written (quoted strings keep their quotes).
 * @param {string} list
 * @return {Map<string, string>}
 */
function parseAttributes(list) {
  const attributes = new Map();
  for (const [, name, value] of list.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) attributes.set(name, value);
  return attributes;
}

/**
 * @param {Map<string, string>} attributes
 * @return {string}
 */
function writeAttributes(attributes) {
  return [...attributes].map(([name, value]) => name + '=' + value).join(',');
}

/** @param {string} codec */
const isPicture = (codec) => !isAudioCodec(codec) && !TEXT_CODECS.has(codec.split('.')[0].toLowerCase());

/**
 * A master playlist whose every version has only sound Firefox cannot play, as the same playlist without that
 * sound: hls.js drops the versions of codecs MediaSource refuses, and would have none left.
 * @param {string} text
 * @return {?{text: ?string, codecs: string[]}} Null for any other playlist; text null when no version has a picture.
 */
export function masterWithoutUnplayableAudio(text) {
  if (!text.includes(STREAM_INF)) return null;
  const lines = text.split(/\r\n|\r|\n/);
  /** @type {{index: number, attributes: Map<string, string>, codecs: string[]}[]} */
  const variants = [];
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].startsWith(STREAM_INF)) continue;
    const attributes = parseAttributes(lines[index].slice(STREAM_INF.length));
    // Without CODECS hls.js does not know the sound either, and drops nothing.
    const written = attributes.get('CODECS');
    if (written === undefined) return null;
    const codecs = written.replace(/"/g, '').split(',').map((codec) => codec.trim()).filter(Boolean);
    const playable = codecs.some((codec) => isAudioCodec(codec) && !isUnplayableAudioCodec(codec));
    if (playable || !codecs.some(isUnplayableAudioCodec)) return null;
    variants.push({index, attributes, codecs});
  }
  if (!variants.length) return null;
  const unplayable = unplayableAudioCodecs(variants.flatMap((variant) => variant.codecs));
  /** @type {Set<number>} */
  const dropped = new Set();
  let kept = 0;
  for (const {index, attributes, codecs} of variants) {
    const rest = codecs.filter((codec) => !isUnplayableAudioCodec(codec));
    if (rest.some(isPicture)) {
      attributes.set('CODECS', '"' + rest.join(',') + '"');
      // Its sound group is of those codecs too.
      attributes.delete('AUDIO');
      lines[index] = STREAM_INF + writeAttributes(attributes);
      kept++;
      continue;
    }
    // Sound alone: the tag and its URI line go.
    dropped.add(index);
    let uri = index + 1;
    while (uri < lines.length && (lines[uri].trim() === '' || lines[uri].startsWith('#'))) uri++;
    dropped.add(uri);
  }
  if (!kept) return {text: null, codecs: unplayable};
  lines.forEach((line, index) => {
    if (line.startsWith(MEDIA) && parseAttributes(line.slice(MEDIA.length)).get('TYPE') === 'AUDIO') dropped.add(index);
  });
  return {text: lines.filter((line, index) => !dropped.has(index)).join('\n'), codecs: unplayable};
}

const TS_PACKET = 188;

/**
 * A program map's stream as a sound codec: 'playable' for sound hls.js plays, the codec for sound Firefox
 * cannot play, null for anything else.
 * @param {number} type - The stream type.
 * @param {Uint8Array} descriptors - Its descriptors.
 * @return {?string}
 */
function streamCodec(type, descriptors) {
  switch (type) {
    // MPEG-1/2 audio, AAC in ADTS.
    case 0x03: case 0x04: case 0x0f: return 'playable';
    // ATSC A/52.
    case 0x81: return 'ac-3';
    case 0x87: return 'ec-3';
  }
  if (type !== 0x06) return null;
  // DVB: a private stream, its descriptors say what it is.
  for (let at = 0; at + 2 <= descriptors.length; at += 2 + descriptors[at + 1]) {
    const tag = descriptors[at];
    const body = descriptors.subarray(at + 2, at + 2 + descriptors[at + 1]);
    if (tag === 0x6a) return 'ac-3';
    if (tag === 0x7a) return 'ec-3';
    if (tag === 0x7b) return 'dtsc';
    // The extension descriptor's AC-4 one.
    if (tag === 0x7f && body[0] === 0x15) return 'ac-4';
    if (tag === 0x05 && body.length >= 4) {
      const format = String.fromCharCode(...body.subarray(0, 4));
      const codec = {'AC-3': 'ac-3', 'EAC3': 'ec-3', 'AC-4': 'ac-4', 'DTS1': 'dtsc', 'DTS2': 'dtsc', 'DTS3': 'dtsc'}[format];
      if (codec) return codec;
    }
  }
  return null;
}

// Stream types of a picture: MPEG-1/2, MPEG-4 Part 2, H.264, H.265 (and SAMPLE-AES H.264).
const PICTURE_TYPES = new Set([0x01, 0x02, 0x10, 0x1b, 0x24, 0xdb]);

/**
 * The streams a program map lists, as sound codecs.
 * @param {Uint8Array} map - The section from its table id.
 * @param {boolean} complete - Whether all of it is there: without its end, a picture is taken as there.
 * @return {{unplayable: string[], playable: boolean, picture: boolean}}
 */
function programAudio(map, complete) {
  // The section's end, its CRC left out.
  const end = Math.min(3 + (((map[1] & 0x0f) << 8) | map[2]) - 4, map.length);
  const found = new Set();
  let playable = false;
  let picture = !complete;
  for (let entry = 12 + (((map[10] & 0x0f) << 8) | map[11]); entry + 5 <= end;) {
    const infoLength = ((map[entry + 3] & 0x0f) << 8) | map[entry + 4];
    if (PICTURE_TYPES.has(map[entry])) picture = true;
    const codec = streamCodec(map[entry], map.subarray(entry + 5, Math.min(entry + 5 + infoLength, end)));
    if (codec === 'playable') playable = true;
    else if (codec) found.add(codec);
    entry += 5 + infoLength;
  }
  return {unplayable: unplayableAudioCodecs(found), playable, picture};
}

/**
 * The sound of an MPEG-TS segment, from its program map: hls.js leaves out sound Firefox cannot play and plays
 * the picture alone, saying so only in its log.
 * @param {Uint8Array} bytes - The segment from its start, decrypted.
 * @return {?{unplayable: string[], playable: boolean, picture: boolean}} Null when it is no TS or its program
 *   map is not in it.
 */
export function tsAudioCodecs(bytes) {
  let start = 0;
  while (start < TS_PACKET && start < bytes.length &&
    !(bytes[start] === 0x47 && (start + TS_PACKET >= bytes.length || bytes[start + TS_PACKET] === 0x47))) start++;
  if (start >= TS_PACKET || start >= bytes.length) return null;
  let mapPid = -1;
  // A program map longer than its packet: its bytes so far, and its length.
  /** @type {?{bytes: number[], length: number}} */
  let partial = null;
  for (let packet = start; packet + TS_PACKET <= bytes.length; packet += TS_PACKET) {
    if (bytes[packet] !== 0x47) break;
    const pid = ((bytes[packet + 1] & 0x1f) << 8) | bytes[packet + 2];
    const unitStart = (bytes[packet + 1] & 0x40) !== 0;
    const adaptation = (bytes[packet + 3] >> 4) & 3;
    if (!(adaptation & 1) || (pid !== 0 && pid !== mapPid)) continue;
    let at = packet + 4;
    if (adaptation & 2) at += 1 + bytes[at];
    const end = packet + TS_PACKET;
    if (!unitStart) {
      // The map's next packet.
      if (!partial || pid !== mapPid || at >= end) continue;
      partial.bytes.push(...bytes.subarray(at, end));
      if (partial.bytes.length >= partial.length) return programAudio(Uint8Array.from(partial.bytes), true);
      continue;
    }
    // The pointer field.
    at += 1 + bytes[at];
    if (at + 12 > end) continue;
    const length = 3 + (((bytes[at + 1] & 0x0f) << 8) | bytes[at + 2]);
    if (pid === 0) {
      if (bytes[at] !== 0x00) continue;
      for (let entry = at + 8; entry + 4 <= Math.min(at + length - 4, end); entry += 4) {
        // Program 0 is the network's.
        if (((bytes[entry] << 8) | bytes[entry + 1]) === 0) continue;
        mapPid = ((bytes[entry + 2] & 0x1f) << 8) | bytes[entry + 3];
        break;
      }
      continue;
    }
    if (bytes[at] !== 0x02) continue;
    if (at + length <= end) return programAudio(bytes.subarray(at, at + length), true);
    partial = {bytes: Array.from(bytes.subarray(at, end)), length};
  }
  // The segment ended within the map: what it lists so far.
  return partial ? programAudio(Uint8Array.from(partial.bytes), false) : null;
}
