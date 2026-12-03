// @ts-check
import {Localize} from '../modules/Localize.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {StatusTypes} from './StatusManager.mjs';

// The names people know a sound codec by; any other as the file writes it.
const CODEC_NAMES = new Map([
  ['ac-3', 'Dolby Digital (AC-3)'],
  ['ec-3', 'Dolby Digital Plus (E-AC-3)'],
  ['ac-4', 'Dolby AC-4'],
  ['mlpa', 'Dolby TrueHD'],
  ['dtsc', 'DTS'],
  ['dtse', 'DTS Express'],
  ['dtsh', 'DTS-HD'],
  ['dtsl', 'DTS-HD Master Audio'],
  ['dtsx', 'DTS:X'],
]);

// Long enough to be read once the missing sound is noticed; the status line is free again afterwards.
const NoticeMs = 30000;

/**
 * @param {string} codec - As the file writes it (mp4box's track codec, e.g. 'ec-3' or 'mp4a.40.2').
 * @return {string}
 */
export function codecName(codec) {
  const base = String(codec).split('.')[0];
  return CODEC_NAMES.get(base) || base;
}

/**
 * Which message tells it: mpv plays such sound, a click opens the video there when MPV mode is on.
 * @param {{isAndroid: boolean, isExtension: boolean, mpvMode: boolean}} where
 * @return {{key: string, mpv: boolean}}
 */
export function unplayableAudioMessage({isAndroid, isExtension, mpvMode}) {
  // No mpv on Android (no native messaging).
  if (isAndroid || !isExtension) return {key: 'player_audio_unplayable', mpv: false};
  return mpvMode ? {key: 'player_audio_unplayable_mpv', mpv: true} : {key: 'player_audio_unplayable_mpv_off', mpv: false};
}

/**
 * The picture plays without its sound, which Firefox cannot play: the status line says so and that mpv plays it.
 * @param {{options: {mpvMode?: boolean}, interfaceController: {setStatusMessage: Function,
 *   saveManager: {openInMpv: () => Promise<void>}}}} client
 * @param {string[]} codecs - The file's sound tracks' codecs.
 */
export function showUnplayableAudio(client, codecs) {
  const names = [...new Set(codecs.map(codecName))].join(', ');
  const {key, mpv} = unplayableAudioMessage({isAndroid: EnvUtils.isAndroid(), isExtension: EnvUtils.isExtension(),
    mpvMode: !!client.options.mpvMode});
  client.interfaceController.setStatusMessage(StatusTypes.AUDIO_UNPLAYABLE, Localize.getMessage(key, [names]),
      'warning', NoticeMs, mpv ? () => client.interfaceController.saveManager.openInMpv() : null);
}
