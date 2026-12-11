// @ts-check
import {Localize} from '../modules/Localize.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {StatusTypes} from './StatusManager.mjs';

// The names people know a sound codec by; any other as the file writes it.
const CODEC_NAMES = new Map([
  ['ac-3', 'Dolby Digital (AC-3)'],
  ['ec-3', 'Dolby Digital Plus (E-AC-3)'],
  ['ec+3', 'Dolby Atmos (E-AC-3)'],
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
 * @param {boolean} [failed] - Nothing plays: the load error's message, not the notice's.
 * @return {{key: string, mpv: boolean}}
 */
export function unplayableAudioMessage({isAndroid, isExtension, mpvMode}, failed = false) {
  const key = failed ? 'player_error_audio_unplayable' : 'player_audio_unplayable';
  // No mpv on Android (no native messaging).
  if (isAndroid || !isExtension) return {key, mpv: false};
  return mpvMode ? {key: key + '_mpv', mpv: true} : {key: key + '_mpv_off', mpv: false};
}

/**
 * The text and the click of a message about sound Firefox cannot play.
 * @param {{options: {mpvMode?: boolean}, interfaceController: {saveManager: {openInMpv: () => Promise<void>}}}} client
 * @param {string[]} codecs
 * @param {boolean} failed
 * @return {{message: string, onClick: ?(() => Promise<void>)}}
 */
function unplayableAudioText(client, codecs, failed) {
  const names = [...new Set(codecs.map(codecName))].join(', ');
  const {key, mpv} = unplayableAudioMessage({
    isAndroid: EnvUtils.isAndroid(),
    isExtension: EnvUtils.isExtension(),
    mpvMode: !!client.options.mpvMode,
  }, failed);
  return {
    message: Localize.getMessage(key, [names]),
    onClick: mpv ? () => client.interfaceController.saveManager.openInMpv() : null,
  };
}

/**
 * The picture plays without its sound, which Firefox cannot play: the status line says so and that mpv plays it.
 * @param {{options: {mpvMode?: boolean}, interfaceController: {setStatusMessage: Function,
 *   saveManager: {openInMpv: () => Promise<void>}}}} client
 * @param {string[]} codecs - The file's sound tracks' codecs.
 */
export function showUnplayableAudio(client, codecs) {
  const {message, onClick} = unplayableAudioText(client, codecs, false);
  client.interfaceController.setStatusMessage(StatusTypes.AUDIO_UNPLAYABLE, message, 'warning', NoticeMs, onClick);
}

/**
 * Nothing plays, for sound Firefox cannot play: the load error names it and mpv.
 * @param {{options: {mpvMode?: boolean}, interfaceController: {saveManager: {openInMpv: () => Promise<void>}}}} client
 * @param {string[]} codecs
 * @return {{message: string, onClick: ?(() => Promise<void>)}}
 */
export function unplayableAudioFailure(client, codecs) {
  return unplayableAudioText(client, codecs, true);
}
