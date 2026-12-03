// @ts-check
// Sound in a codec Firefox has no decoder for (Dolby, DTS). Where the picture plays without it, a player emits
// DefaultPlayerEvents.AUDIO_UNPLAYABLE; where nothing plays, it fails with an UnplayableAudioError.

// Sample entries (RFC 6381) of such sound: Dolby AC-3, E-AC-3 (ec+3: with Atmos, Apple's HLS name), AC-4,
// TrueHD and the DTS family.
const NO_DECODER = new Set(['ac-3', 'ec-3', 'ec+3', 'ac-4', 'mlpa', 'dtsc', 'dtse', 'dtsh', 'dtsl', 'dtsx']);

// Sample entries of sound Firefox decodes.
const DECODED = new Set(['mp4a', 'opus', 'flac', 'mp3', 'vorbis', 'alac', 'ulaw', 'alaw', 'lpcm']);

/**
 * @param {string} codec - As a manifest or a file writes it, e.g. 'ec-3', 'mp4a.40.2'.
 * @return {string} The sample entry, lower case.
 */
function sampleEntry(codec) {
  return String(codec).trim().split('.')[0].toLowerCase();
}

/**
 * Whether a codec is sound Firefox cannot play: a known Dolby or DTS one that Firefox's MediaSource refuses.
 * @param {string} codec
 * @return {boolean}
 */
export function isUnplayableAudioCodec(codec) {
  const entry = sampleEntry(codec);
  if (!NO_DECODER.has(entry)) return false;
  return !globalThis.MediaSource?.isTypeSupported?.(`audio/mp4; codecs="${entry}"`);
}

/**
 * Whether a codec is sound, played or not.
 * @param {string} codec
 * @return {boolean}
 */
export function isAudioCodec(codec) {
  const entry = sampleEntry(codec);
  return NO_DECODER.has(entry) || DECODED.has(entry);
}

/**
 * The unplayable sound codecs among some, each once, in the sample entry's form ('ec-3').
 * @param {Iterable<string>} codecs
 * @return {string[]}
 */
export function unplayableAudioCodecs(codecs) {
  const found = new Set();
  for (const codec of codecs) {
    if (isUnplayableAudioCodec(codec)) found.add(sampleEntry(codec));
  }
  return [...found];
}

/**
 * The sound codecs that make MediaSource refuse a MIME type: 'video/mp4;codecs="avc1.64001f,ec-3"' -> ['ec-3'].
 * None when the rest of it is refused too (a picture Firefox cannot decode either).
 * @param {string|undefined} mimeType
 * @return {string[]}
 */
export function unplayableCodecsOfMimeType(mimeType) {
  const match = /codecs\s*=\s*"?([^";]+)/i.exec(mimeType || '');
  if (!match) return [];
  const codecs = match[1].split(',').map((codec) => codec.trim()).filter(Boolean);
  const unplayable = unplayableAudioCodecs(codecs);
  const rest = codecs.filter((codec) => !isUnplayableAudioCodec(codec));
  const container = String(mimeType).split(';')[0].trim();
  if (rest.length && !globalThis.MediaSource?.isTypeSupported?.(`${container}; codecs="${rest.join(',')}"`)) return [];
  return unplayable;
}

/** Nothing in a video plays: its only sound is in codecs Firefox cannot play, and it has no picture without it. */
export class UnplayableAudioError extends Error {
  /** @param {string[]} codecs */
  constructor(codecs) {
    super('No track Firefox can play: the sound is ' + codecs.join(', '));
    this.name = 'UnplayableAudioError';
    this.codecs = codecs;
  }
}
