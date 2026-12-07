// @ts-check
import {deviceId, holdsSettings, isMeta, META_KEY, saveCloudCopy} from '../player/options/CloudSettings.mjs';
import {DefaultToolSettings} from '../player/options/defaults/ToolSettings.mjs';
import {DefaultSubtitlesSettings} from '../player/options/defaults/DefaultSubtitlesSettings.mjs';
import {settingsForExport, settingsToExport, SETTINGS_KEYS} from '../player/options/SettingsFile.mjs';
import {EnvUtils} from '../player/utils/EnvUtils.mjs';
import {Utils} from '../player/utils/Utils.mjs';

// The automatic upload of the settings to the cloud copy (docs/notes/player.md, "Settings in the
// cloud"). Here and not on the options page: a player saves options too, and the background
// hears every save of storage.local, wherever it came from.

export const UPLOAD_DELAY_MS = 2000;

/**
 * @typedef {Object} UploadParts
 * @property {import('../player/options/CloudSettings.mjs').SyncArea} area - storage.sync.
 * @property {() => Promise<Object<string, *>>} readOptions - The saved options.
 * @property {(options: Object<string, *>) => Promise<Object>} settings - What the cloud copy holds.
 * @property {() => Promise<string>} os
 * @property {() => Promise<string>} device - This computer's id.
 * @property {number} [delayMs]
 */

/**
 * @param {*} json - A storage.local value, as saved.
 * @return {?Object<string, *>}
 */
function parsed(json) {
  try {
    const value = typeof json === 'string' ? JSON.parse(json) : null;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (e) {
    return null;
  }
}

/** @type {Object<string, (stored: ?Object<string, *>) => Object<string, *>>} Each item as settingsToExport reads it. */
const AS_EXPORTED = {
  options: (stored) => settingsForExport(Utils.optionsFromStored(stored)),
  subtitlesSettings: (stored) => Utils.mergeOptions(DefaultSubtitlesSettings, stored || {}),
  toolSettings: (stored) => Utils.mergeOptions(DefaultToolSettings, stored || {}),
};

/**
 * What a storage.local change means for the cloud copy. Compared as exported: a save of the
 * same values, or of only the switch, changes nothing there.
 * @param {Object<string, {oldValue?: *, newValue?: *}>} changes
 * @return {{changed: boolean, switchedOn: boolean}}
 */
export function readChanges(changes) {
  let changed = false;
  let switchedOn = false;
  for (const key of SETTINGS_KEYS) {
    const change = changes[key];
    if (!change) continue;
    const before = parsed(change.oldValue);
    const after = parsed(change.newValue);
    if (JSON.stringify(AS_EXPORTED[key](before)) !== JSON.stringify(AS_EXPORTED[key](after))) changed = true;
    if (key === 'options' && !before?.cloudAutoUpload && after?.cloudAutoUpload === true) switchedOn = true;
  }
  return {changed, switchedOn};
}

/**
 * While the switch is on, uploads the settings a moment after they change: one write for changes
 * in a row, none when the copy already holds them. Turned on, it writes only over no copy, this
 * computer's own, or one holding these settings: another computer's stays until the next change
 * here, and the options page says it is there.
 */
export class CloudAutoUpload {
  /** @param {UploadParts} parts */
  constructor({area, readOptions, settings, os, device, delayMs = UPLOAD_DELAY_MS}) {
    this.area = area;
    this.readOptions = readOptions;
    this.settings = settings;
    this.os = os;
    this.device = device;
    this.delayMs = delayMs;
    /** @type {?ReturnType<typeof setTimeout>} */
    this.timer = null;
    this.switchedOn = false;
    /** @type {Promise<void>} One upload at a time. */
    this.running = Promise.resolve();
  }

  /**
   * storage.onChanged's listener.
   * @param {Object<string, {oldValue?: *, newValue?: *}>} changes
   * @param {string} areaName
   */
  heard(changes, areaName) {
    if (areaName !== 'local') return;
    const {changed, switchedOn} = readChanges(changes);
    if (!changed && !switchedOn) return;
    this.switchedOn ||= switchedOn;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      // Turned on in this moment: a change made with it waits for the next.
      const carefully = this.switchedOn;
      this.switchedOn = false;
      this.running = this.running.then(() => this.upload(carefully));
    }, this.delayMs);
  }

  /**
   * @param {boolean} carefully - Only over no copy, this computer's own, or the same settings.
   * @return {Promise<void>} Never rejects: a failed upload is only logged, the next change tries again.
   */
  async upload(carefully) {
    try {
      const options = await this.readOptions();
      if (!options.cloudAutoUpload) return;
      const os = await this.os();
      // Its storage.sync stays on the phone; the switch is not shown there.
      if (os === 'android') return;
      const settings = await this.settings(options);
      const device = await this.device();
      const meta = (await this.area.get(META_KEY))?.[META_KEY];
      if (isMeta(meta) && await holdsSettings(meta, settings)) return;
      if (carefully && meta !== undefined && !(isMeta(meta) && meta.device === device)) return;
      await saveCloudCopy(this.area, settings, os, Date.now(), device);
    } catch (e) {
      console.warn('The automatic cloud upload failed', e);
    }
  }
}

/** In the background: listens for the settings' saves. */
export function watchSettingsForCloud() {
  const area = globalThis.chrome?.storage?.sync;
  if (!area) return;
  const uploader = new CloudAutoUpload({
    area,
    readOptions: () => Utils.getOptionsFromStorage(),
    settings: (options) => settingsToExport(options),
    os: () => EnvUtils.os(),
    device: deviceId,
  });
  chrome.storage.onChanged.addListener((changes, areaName) => uploader.heard(changes, areaName));
}
