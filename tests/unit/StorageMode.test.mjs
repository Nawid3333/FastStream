import {describe, expect, it} from 'vitest';

import {DefaultOptions} from '../../chrome/player/options/defaults/DefaultOptions.mjs';
import {heldRamAmount, RecommendedRamBudget, migrateStorage, optionsForStorageMode, StorageModes, storageModeOf} from
  '../../chrome/player/options/StorageMode.mjs';
import {AheadSteps, BehindSteps, MaxSizeSteps, RamCustom, RamSteps, SpeedSteps} from '../../chrome/player/options/SettingSteps.mjs';

// Two settings, "RAM for buffered video" and "Keep video on disk when this RAM is full", made three ways of keeping
// video, and two pairs that contradicted themselves: no limit with the disk on (the disk never used), and 0 with the
// disk off (nothing kept ahead, the video waiting for each part). "Where to keep downloaded video" names the three;
// both RAM modes keep an amount picked from a few steps, or typed ("Custom...", RamCustom).

const GB = 1e9;
const MB = 1e6;
const MBIT = 125000;

describe('storageModeOf', () => {
  it('reads the three modes from the two settings', () => {
    expect(storageModeOf({ramBudget: 2 * GB, bufferToDisk: true})).toBe(StorageModes.RAM_THEN_DISK);
    expect(storageModeOf({ramBudget: 2 * GB, bufferToDisk: false})).toBe(StorageModes.RAM_ONLY);
    expect(storageModeOf({ramBudget: -1, bufferToDisk: false})).toBe(StorageModes.RAM_ONLY);
    expect(storageModeOf({ramBudget: 0, bufferToDisk: true})).toBe(StorageModes.DISK_ONLY);
  });

  it('reads no limit with the disk on as RAM only: the disk was never used', () => {
    expect(storageModeOf({ramBudget: -1, bufferToDisk: true})).toBe(StorageModes.RAM_ONLY);
  });

  it('reads the defaults as RAM, then disk, with the recommended amount', () => {
    expect(storageModeOf(DefaultOptions)).toBe(StorageModes.RAM_THEN_DISK);
    expect(DefaultOptions.ramBudget).toBe(RecommendedRamBudget);
  });
});

describe('optionsForStorageMode', () => {
  it('keeps the amount picked or typed from one RAM mode to the other, else takes the recommended amount', () => {
    for (const [mode, bufferToDisk] of [[StorageModes.RAM_THEN_DISK, true], [StorageModes.RAM_ONLY, false]]) {
      for (const ramBudget of [...RamSteps, RamCustom.min, 3 * GB, 2750 * MB, RamCustom.max]) {
        expect(optionsForStorageMode(mode, {ramBudget})).toEqual({ramBudget, bufferToDisk});
      }
      for (const ramBudget of [0, -1, 2 * MB, 20 * GB, 1.5 * GB + 1, NaN]) {
        expect(optionsForStorageMode(mode, {ramBudget})).toEqual({ramBudget: RecommendedRamBudget, bufferToDisk});
      }
    }
  });

  it('makes disk only 0 in RAM with the disk', () => {
    expect(optionsForStorageMode(StorageModes.DISK_ONLY, {ramBudget: 2 * GB})).toEqual({ramBudget: 0, bufferToDisk: true});
  });

  it('gives back the mode picked, from any amount before', () => {
    for (const mode of Object.values(StorageModes)) {
      for (const ramBudget of [-1, 0, 512 * MB, 3 * GB]) {
        expect(storageModeOf(optionsForStorageMode(mode, {ramBudget}))).toBe(mode);
      }
    }
  });
});

describe('heldRamAmount', () => {
  it('holds a typed amount to whole MB from the least to the most, and no limit or no number to the most', () => {
    expect(heldRamAmount(3 * GB)).toBe(3 * GB);
    expect(heldRamAmount(2750.4 * MB)).toBe(2750 * MB);
    expect(heldRamAmount(0)).toBe(RamCustom.min);
    expect(heldRamAmount(100 * MB)).toBe(RamCustom.min);
    expect(heldRamAmount(5 * GB)).toBe(RamCustom.max);
    for (const value of [-1, Infinity, NaN]) expect(heldRamAmount(value)).toBe(RamCustom.max);
    for (const step of RamSteps) expect(heldRamAmount(step)).toBe(step);
    expect(RamCustom.max).toBe(Math.max(...RamSteps));
  });
});

describe('migrateStorage', () => {
  // As saved before the pickers: no storageVersion.
  const migrated = (options) => migrateStorage({...DefaultOptions, ...options}, options);

  it('leaves the defaults as they are', () => {
    expect(migrated({})).toEqual({...DefaultOptions});
  });

  it('runs once: what is saved with storageVersion stays as it is', () => {
    const saved = {ramBudget: 2 * MB, bufferToDisk: true, downloadAll: false, bufferAhead: 45, storageVersion: DefaultOptions.storageVersion};
    expect(migrateStorage({...DefaultOptions, ...saved}, saved)).toMatchObject(saved);
    const before = {ramBudget: 2 * MB, bufferToDisk: true, downloadAll: false, bufferAhead: 45};
    expect(migrateStorage({...DefaultOptions, ...before}, before))
        .toMatchObject({ramBudget: RamCustom.min, bufferAhead: 60, storageVersion: DefaultOptions.storageVersion});
  });

  it('takes no limit with the disk on as RAM only, now with its largest limit', () => {
    expect(migrated({ramBudget: -1, bufferToDisk: true})).toMatchObject({ramBudget: 4 * GB, bufferToDisk: false});
    expect(migrated({ramBudget: -1, bufferToDisk: false})).toMatchObject({ramBudget: 4 * GB, bufferToDisk: false});
  });

  it('takes 0 with the disk off, which kept nothing ahead, as RAM only with the recommended amount', () => {
    expect(migrated({ramBudget: 0, bufferToDisk: false})).toMatchObject({ramBudget: RecommendedRamBudget, bufferToDisk: false});
  });

  it('holds the amount of both RAM modes to what can be typed, and leaves disk only at 0', () => {
    expect(migrated({ramBudget: 300 * MB, bufferToDisk: true})).toMatchObject({ramBudget: 300 * MB, bufferToDisk: true});
    expect(migrated({ramBudget: 2 * GB, bufferToDisk: true})).toMatchObject({ramBudget: 2 * GB, bufferToDisk: true});
    expect(migrated({ramBudget: 20 * GB, bufferToDisk: true})).toMatchObject({ramBudget: 4 * GB, bufferToDisk: true});
    expect(migrated({ramBudget: 3 * GB, bufferToDisk: false}).ramBudget).toBe(3 * GB);
    expect(migrated({ramBudget: 20 * GB, bufferToDisk: false}).ramBudget).toBe(4 * GB);
    expect(migrated({ramBudget: 100 * MB, bufferToDisk: false}).ramBudget).toBe(RamCustom.min);
    expect(migrated({ramBudget: 2.5 * GB + 400e3, bufferToDisk: true}).ramBudget).toBe(2500 * MB);
    expect(migrated({ramBudget: 0, bufferToDisk: true})).toMatchObject({ramBudget: 0, bufferToDisk: true});
  });

  it('takes "Seconds ahead" with no limit as the whole video, as it downloaded', () => {
    expect(migrated({bufferAhead: -1, downloadAll: false, maxVideoSize: 5 * GB}))
        .toMatchObject({bufferAhead: DefaultOptions.bufferAhead, downloadAll: true, maxVideoSize: -1});
  });

  it('takes a largest size of 0, which predownloaded nothing, as the time ahead alone', () => {
    expect(migrated({maxVideoSize: 0, downloadAll: true, bufferAhead: 600}))
        .toMatchObject({downloadAll: false, maxVideoSize: DefaultOptions.maxVideoSize, bufferAhead: 600});
  });

  it('sets the time ahead to its default with the whole video, the least a video too large for the room keeps', () => {
    expect(migrated({downloadAll: true, bufferAhead: 3600}).bufferAhead).toBe(DefaultOptions.bufferAhead);
  });

  it('moves each number to the nearest step of its picker, by ratio', () => {
    expect(migrated({downloadAll: false, bufferAhead: 0}).bufferAhead).toBe(30);
    expect(migrated({downloadAll: false, bufferAhead: 3000}).bufferAhead).toBe(3600);
    expect(migrated({downloadAll: false, bufferAhead: 86400}).bufferAhead).toBe(3600);
    expect(migrated({downloadAll: false, bufferAhead: 400}).bufferAhead).toBe(300);
    expect(migrated({maxVideoSize: 3 * GB}).maxVideoSize).toBe(2 * GB);
    expect(migrated({maxVideoSize: 50 * GB}).maxVideoSize).toBe(20 * GB);
    expect(migrated({maxVideoSize: -1}).maxVideoSize).toBe(-1);
    expect(migrated({bufferBehind: 0}).bufferBehind).toBe(20);
    expect(migrated({bufferBehind: 120}).bufferBehind).toBe(60);
    expect(migrated({bufferBehind: -1}).bufferBehind).toBe(-1);
    expect(migrated({maxSpeed: 0}).maxSpeed).toBe(2 * MBIT);
    expect(migrated({maxSpeed: 30 * MBIT}).maxSpeed).toBe(20 * MBIT);
    expect(migrated({maxSpeed: -1}).maxSpeed).toBe(-1);
  });

  it('leaves every value on a step, and RAM for video on one or in the typed range, whatever was saved', () => {
    const odd = [-1, 0, 1, 7, 45, 999, 1e5, 3.5e9, 1e12, Infinity, NaN];
    for (const value of odd) {
      for (const downloadAll of [true, false]) {
        for (const bufferToDisk of [true, false]) {
          const options = migrated({
            bufferAhead: value,
            maxVideoSize: value,
            bufferBehind: value,
            maxSpeed: value,
            ramBudget: value,
            downloadAll,
            bufferToDisk,
          });
          expect(AheadSteps).toContain(options.bufferAhead);
          expect(MaxSizeSteps).toContain(options.maxVideoSize);
          expect(BehindSteps).toContain(options.bufferBehind);
          expect(SpeedSteps).toContain(options.maxSpeed);
          const ram = options.ramBudget;
          expect(ram === 0 || (ram >= RamCustom.min && ram <= RamCustom.max && ram % MB === 0)).toBe(true);
          expect(migrateStorage({...options})).toEqual(options);
        }
      }
    }
  });

  it('is what the players and the background read: saved options are migrated when they are loaded', async () => {
    const {Utils} = await import('../../chrome/player/utils/Utils.mjs');
    const read = Utils.readStoredConfig;
    Utils.readStoredConfig = async () => ({ramBudget: -1, bufferToDisk: true, bufferAhead: -1, computerMemory: 8});
    try {
      const options = await Utils.getOptionsFromStorage();
      expect(options).toMatchObject({ramBudget: 4 * GB, bufferToDisk: false, bufferAhead: 300, downloadAll: true, maxVideoSize: -1});
      expect(options).not.toHaveProperty('computerMemory');
    } finally {
      Utils.readStoredConfig = read;
    }
  });
});
