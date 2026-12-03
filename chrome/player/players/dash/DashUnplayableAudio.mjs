// @ts-check
import {isAudioCodec, isUnplayableAudioCodec, unplayableAudioCodecs} from '../AudioCodecSupport.mjs';

/**
 * The sound of a DASH manifest as dash.js parsed it, before it drops the adaptation sets Firefox cannot play
 * (its capabilities filter runs after MANIFEST_LOADED): it then plays the picture alone, saying nothing.
 * @param {*} manifest - dash.js's manifest object.
 * @return {{unplayable: string[], playable: boolean, picture: boolean}}
 */
export function manifestAudioCodecs(manifest) {
  /** @type {string[]} */
  const codecs = [];
  let picture = false;
  for (const period of manifest?.Period || []) {
    for (const set of period?.AdaptationSet || []) {
      const representations = set?.Representation || [];
      const isAudio = set.contentType === 'audio' || /^audio\//.test(set.mimeType || '') ||
        representations.some((/** @type {*} */ rep) => /^audio\//.test(rep?.mimeType || ''));
      if (!isAudio) {
        picture ||= set.contentType === 'video' || /^video\//.test(set.mimeType || '') ||
          representations.some((/** @type {*} */ rep) => /^video\//.test(rep?.mimeType || ''));
        continue;
      }
      for (const rep of representations.length ? representations : [set]) {
        const codec = rep?.codecs || set.codecs;
        if (typeof codec === 'string') codecs.push(codec);
      }
    }
  }
  return {
    unplayable: unplayableAudioCodecs(codecs),
    playable: codecs.some((codec) => isAudioCodec(codec) && !isUnplayableAudioCodec(codec)),
    picture,
  };
}
