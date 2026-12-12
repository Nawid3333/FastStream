import fs from 'node:fs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {fakeStorageSync} from './helpers/fakeStorageSync.mjs';
import {CloudAutoUpload, readChanges, watchSettingsForCloud} from '../../chrome/background/CloudAutoUpload.mjs';
import {META_KEY, chunkKey, readCloudCopy, saveCloudCopy} from '../../chrome/player/options/CloudSettings.mjs';
import {DefaultOptions} from '../../chrome/player/options/defaults/DefaultOptions.mjs';
import {settingsForExport} from '../../chrome/player/options/SettingsFile.mjs';

// The background's automatic upload of the settings to the cloud copy: one write a moment after
// changes in a row, none while the copy holds them already, this computer's id in the meta, and
// turned on it never writes over another computer's copy.

const NOW = Date.UTC(2026, 11, 7, 12);
const DELAY = 2000;
const THIS_PC = 'this-pc';
const OTHER_PC = 'other-pc';

/** @param {Object} options @return {Object} What the cloud copy holds for these options. */
const exported = (options) => ({...settingsForExport(options), subtitlesSettings: {}, toolSettings: {}});

/**
 * An uploader over a stand-in storage.sync, with the options saved as the background reads them.
 * @param {Object} [setup]
 * @param {Object} [setup.options] - Saved over the defaults; the switch on unless said.
 * @param {Object} [setup.sync]
 * @param {string} [setup.os]
 */
function uploaderFor({options = {}, sync = fakeStorageSync(), os = 'win'} = {}) {
  let saved = {...DefaultOptions, cloudAutoUpload: true, ...options};
  const uploader = new CloudAutoUpload({
    area: sync,
    readOptions: async () => saved,
    settings: async (opts) => exported(opts),
    os: async () => os,
    device: async () => THIS_PC,
    delayMs: DELAY,
  });
  return {
    uploader,
    sync,
    /** Saves options as OptionsStore does, and tells the uploader as storage.onChanged does. */
    save(changes) {
      const oldValue = JSON.stringify(saved);
      saved = {...saved, ...changes};
      uploader.heard({options: {oldValue, newValue: JSON.stringify(saved)}}, 'local');
    },
    /** Lets the moment pass, and the upload finish. */
    async settle() {
      await vi.advanceTimersByTimeAsync(DELAY);
      await uploader.running;
    },
    sets: () => sync.calls.filter(([call]) => call === 'set').length,
    cloud: async () => (await readCloudCopy(sync)).settings,
    get saved() {
      return saved;
    },
  };
}

/** @return {Promise<Object>} storage.sync holding another computer's copy of these options. */
async function otherComputersCopy(options, device = OTHER_PC) {
  const sync = fakeStorageSync();
  await saveCloudCopy(sync, exported({...DefaultOptions, ...options}), 'linux', NOW, device);
  sync.calls.length = 0;
  return sync;
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('readChanges', () => {
  const options = (values) => JSON.stringify({...DefaultOptions, ...values});

  it('counts a change to what the cloud copy holds, not a save of the same values', () => {
    expect(readChanges({options: {oldValue: options({}), newValue: options({seekStepSize: 7})}})).toEqual({changed: true, switchedOn: false});
    expect(readChanges({options: {oldValue: options({}), newValue: options({})}})).toEqual({changed: false, switchedOn: false});
    expect(readChanges({subtitlesSettings: {oldValue: '{}', newValue: '{"fontSize":"5vw"}'}}).changed).toBe(true);
    expect(readChanges({toolSettings: {oldValue: '{}', newValue: '{}'}}).changed).toBe(false);
    expect(readChanges({updateData: {oldValue: '{}', newValue: '{"a":1}'}})).toEqual({changed: false, switchedOn: false});
  });

  it('counts the switch, and an option of an older version, as no change: neither is in the copy', () => {
    expect(readChanges({options: {oldValue: options({}), newValue: options({cloudAutoUpload: true})}}))
        .toEqual({changed: false, switchedOn: true});
    expect(readChanges({options: {oldValue: options({cloudAutoUpload: true}), newValue: options({})}}))
        .toEqual({changed: false, switchedOn: false});
    expect(readChanges({options: {oldValue: options({}), newValue: options({mpvPath: 'C:\\mpv\\mpv.exe'})}}).changed).toBe(false);
  });

  it('compares the options as read, so a first save of the defaults is no change', () => {
    // A new computer: nothing saved yet, then the switch turned on writes every option.
    expect(readChanges({options: {newValue: options({cloudAutoUpload: true})}})).toEqual({changed: false, switchedOn: true});
    expect(readChanges({options: {oldValue: 'not json', newValue: options({})}})).toEqual({changed: false, switchedOn: false});
  });
});

describe('the automatic cloud upload', () => {
  it('uploads a change a moment later, with this computer\'s id', async () => {
    const pc = uploaderFor();
    pc.save({seekStepSize: 7});
    await vi.advanceTimersByTimeAsync(DELAY - 1);
    expect(pc.sets()).toBe(0);
    await pc.settle();
    expect(pc.sets()).toBe(1);
    expect(pc.sync.data[META_KEY]).toMatchObject({device: THIS_PC, os: 'win', savedAt: NOW + DELAY});
    expect((await pc.cloud()).seekStepSize).toBe(7);
  });

  it('uploads changes in a row once, the last of them', async () => {
    const pc = uploaderFor();
    pc.save({seekStepSize: 7});
    await vi.advanceTimersByTimeAsync(DELAY / 2);
    pc.save({seekStepSize: 8});
    await vi.advanceTimersByTimeAsync(DELAY / 2);
    pc.save({miniSize: 0.3});
    await pc.settle();
    expect(pc.sets()).toBe(1);
    expect(await pc.cloud()).toMatchObject({seekStepSize: 8, miniSize: 0.3});
  });

  it('writes nothing when the copy holds these settings already, whoever wrote it', async () => {
    const sync = await otherComputersCopy({seekStepSize: 7});
    const pc = uploaderFor({sync, options: {seekStepSize: 6}});
    // As after an import of that copy.
    pc.save({seekStepSize: 7});
    await pc.settle();
    expect(pc.sets()).toBe(0);
    expect(sync.data[META_KEY].device).toBe(OTHER_PC);
  });

  it('writes over another computer\'s copy on a change here', async () => {
    const sync = await otherComputersCopy({seekStepSize: 9});
    const pc = uploaderFor({sync});
    pc.save({seekStepSize: 7});
    await pc.settle();
    expect(sync.data[META_KEY].device).toBe(THIS_PC);
    expect((await pc.cloud()).seekStepSize).toBe(7);
  });

  it('does nothing while switched off, nor for a save of nothing new', async () => {
    const pc = uploaderFor({options: {cloudAutoUpload: false}});
    pc.save({seekStepSize: 7});
    await pc.settle();
    pc.uploader.heard({options: {oldValue: '{}', newValue: '{}'}}, 'local');
    pc.uploader.heard({options: {oldValue: '{}', newValue: '{"seekStepSize":3}'}}, 'sync');
    await pc.settle();
    expect(pc.sync.calls).toEqual([]);
  });

  it('does nothing on Firefox for Android, whose storage.sync stays on the phone', async () => {
    const pc = uploaderFor({os: 'android'});
    pc.save({seekStepSize: 7});
    await pc.settle();
    expect(pc.sync.calls).toEqual([]);
  });

  it('only logs a copy too large, and uploads the next change that fits', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sync = await otherComputersCopy({seekStepSize: 9});
    const before = structuredClone(sync.data);
    const pc = uploaderFor({sync});
    pc.save({autoEnableURLs: Array.from({length: 3000}, (_, i) => `https://site-${i}.example/videos/watch/`)});
    await pc.settle();
    expect(warn).toHaveBeenCalledWith('The automatic cloud upload failed', expect.objectContaining({reason: 'quota'}));
    expect(sync.data).toEqual(before);
    pc.save({autoEnableURLs: []});
    await pc.settle();
    expect(sync.data[META_KEY].device).toBe(THIS_PC);
  });

  it('only logs a storage.sync that fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pc = uploaderFor();
    pc.sync.get = async () => {
      throw new Error('storage.sync is gone');
    };
    pc.save({seekStepSize: 7});
    await pc.settle();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('turning the automatic cloud upload on', () => {
  /** A computer with seek step 7, switched off, then turned on. */
  async function turnOn(sync) {
    const pc = uploaderFor({sync, options: {cloudAutoUpload: false, seekStepSize: 7}});
    pc.save({cloudAutoUpload: true});
    await pc.settle();
    return pc;
  }

  it('uploads at once when there is no copy', async () => {
    const pc = await turnOn(fakeStorageSync());
    expect(pc.sync.data[META_KEY].device).toBe(THIS_PC);
    expect((await pc.cloud()).seekStepSize).toBe(7);
    expect(await pc.cloud()).not.toHaveProperty('cloudAutoUpload');
  });

  it('uploads at once over this computer\'s own copy', async () => {
    const sync = await otherComputersCopy({seekStepSize: 2}, THIS_PC);
    const pc = await turnOn(sync);
    expect((await pc.cloud()).seekStepSize).toBe(7);
  });

  it('leaves another computer\'s copy until the next change here', async () => {
    const sync = await otherComputersCopy({seekStepSize: 9});
    const before = structuredClone(sync.data);
    const pc = await turnOn(sync);
    expect(pc.sets()).toBe(0);
    expect(sync.data).toEqual(before);
    pc.save({seekStepSize: 8});
    await pc.settle();
    expect(sync.data[META_KEY].device).toBe(THIS_PC);
    expect((await pc.cloud()).seekStepSize).toBe(8);
  });

  it('leaves a copy from before the ids, and one it cannot read', async () => {
    const old = await otherComputersCopy({seekStepSize: 9}, '');
    expect(old.data[META_KEY]).not.toHaveProperty('device');
    expect((await turnOn(old)).sets()).toBe(0);
    const broken = fakeStorageSync({[META_KEY]: {v: 2}, [chunkKey(0)]: '{}'});
    expect((await turnOn(broken)).sets()).toBe(0);
  });

  it('writes nothing over another computer\'s copy of the same settings', async () => {
    const sync = await otherComputersCopy({seekStepSize: 7});
    const pc = await turnOn(sync);
    expect(pc.sets()).toBe(0);
  });

  it('leaves another computer\'s copy when a change comes in the same moment', async () => {
    const sync = await otherComputersCopy({seekStepSize: 9});
    const pc = uploaderFor({sync, options: {cloudAutoUpload: false}});
    pc.save({cloudAutoUpload: true});
    pc.save({seekStepSize: 8});
    await pc.settle();
    expect(pc.sets()).toBe(0);
    // The moment after it is an ordinary change again.
    pc.save({seekStepSize: 6});
    await pc.settle();
    expect((await pc.cloud()).seekStepSize).toBe(6);
  });
});

describe('the background', () => {
  it('starts the upload from a module of its own', () => {
    const background = fs.readFileSync(new URL('../../chrome/background/background.mjs', import.meta.url), 'utf8');
    expect(background).toMatch(/^import \{watchSettingsForCloud\} from '\.\/CloudAutoUpload\.mjs';$/m);
    expect(background).toMatch(/^watchSettingsForCloud\(\);$/m);
  });

  it('listens to storage.onChanged, and not at all without storage.sync', () => {
    const addListener = vi.fn();
    vi.stubGlobal('chrome', {storage: {onChanged: {addListener}}});
    watchSettingsForCloud();
    expect(addListener).not.toHaveBeenCalled();
    vi.stubGlobal('chrome', {storage: {sync: fakeStorageSync(), onChanged: {addListener}}});
    watchSettingsForCloud();
    expect(addListener).toHaveBeenCalledTimes(1);
  });
});
