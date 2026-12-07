// @ts-check
import {DefaultOptions} from './defaults/DefaultOptions.mjs';
import {KEYBINDS_VERSION} from './KeybindUtils.mjs';
import {bufferKeepSeconds} from './BufferKeep.mjs';
import {DefaultToolSettings} from './defaults/ToolSettings.mjs';
import {Utils} from '../utils/Utils.mjs';

// Never exported, never imported: this computer's own. The mpv path names the Windows account, and
// a shared file could name a program planted on this computer; the cloud upload switch decides
// what this computer sends.
const LOCAL_ONLY = ['mpvPath', 'cloudAutoUpload'];
// The storage.local items settingsToExport reads.
export const SETTINGS_KEYS = ['options', 'subtitlesSettings', 'toolSettings'];

/**
 * @param {Object<string, *>} options - The saved options.
 * @return {Object<string, *>} A new object.
 */
export function settingsForExport(options) {
  const out = {...options};
  for (const name of LOCAL_ONLY) delete out[name];
  return out;
}

/**
 * What the settings file and the cloud copy hold.
 * @param {Object<string, *>} [options] - The saved options, when already read.
 * @return {Promise<Object<string, *>>}
 */
export async function settingsToExport(options) {
  return {
    ...settingsForExport(options ?? await Utils.getOptionsFromStorage()),
    subtitlesSettings: await Utils.getSubtitlesSettingsFromStorage(),
    toolSettings: await Utils.loadAndParseOptions('toolSettings', DefaultToolSettings),
  };
}

/**
 * Puts this computer's own options back into imported ones.
 * @param {Object<string, *>} imported - Merged over DefaultOptions; changed in place.
 * @param {Object<string, *>} current - The options this computer has now.
 */
export function keepLocalOnly(imported, current) {
  /** @type {Object<string, *>} */
  const defaults = DefaultOptions;
  for (const name of LOCAL_ONLY) {
    imported[name] = typeof current[name] === typeof defaults[name] ? current[name] : defaults[name];
  }
}

/**
 * A layout version above this build's is taken as this build's: kept, no later migration
 * would ever run for that user's keys.
 * @param {Object<string, *>} file - The file's settings object.
 * @return {Object<string, *>} A new object.
 */
export function importedForMigration(file) {
  const out = {...file};
  // A number test, not an integer one: JSON's 1e999 is Infinity.
  if (typeof out.keybindsVersion === 'number' && !(out.keybindsVersion <= KEYBINDS_VERSION)) {
    out.keybindsVersion = KEYBINDS_VERSION;
  }
  return out;
}

/**
 * Holds an imported file's numbers that no field limits (holdToFields does those) and no picker steps
 * (StorageMode.migrateStorage does those) to what the page can save.
 * @param {Object<string, *>} options - Merged over DefaultOptions; changed in place.
 */
export function holdImportedNumbers(options) {
  /** @type {Object<string, *>} */
  const defaults = DefaultOptions;
  options.videoZoom = Number.isFinite(options.videoZoom) ? Math.min(Math.max(options.videoZoom, 0.1), 2) : defaults.videoZoom;
  if (!Number.isFinite(options.videoDelay)) options.videoDelay = defaults.videoDelay;
  // One of the settings' steps: none other is kept (up to an hour).
  options.bufferKeep = bufferKeepSeconds(options.bufferKeep);
}
