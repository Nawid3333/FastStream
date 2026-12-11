import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {DefaultKeybinds} from '../../chrome/player/options/defaults/DefaultKeybinds.mjs';
import {DefaultOptions} from '../../chrome/player/options/defaults/DefaultOptions.mjs';
import {
  ADDED_IN_VERSION_2,
  ADDED_IN_VERSION_3,
  ADDED_IN_VERSION_6,
  DEFAULT_SEEK_STEP_SIZE,
  FIXED_SEEKS,
  KEYBINDS_VERSION,
  MOVED_IN_VERSION_2,
  MOVED_IN_VERSION_3,
  MOVED_IN_VERSION_4,
  OLD_SEEK_STEP_SIZE,
  SEEK_PERCENTS,
  SPEED_PRESETS,
  actionsForKey,
  applySpeedPreset,
  conflictPartners,
  findKeybindConflicts,
  isTextEntryTarget,
  SILENT_MAX_PLAYBACK_RATE,
  describePlaybackRate,
  formatPlaybackRate,
  keyDisplayName,
  keybindLabel,
  migrateKeybinds,
  seekPercentAction,
  seekPercentTarget,
  speedPresetAction,
} from '../../chrome/player/options/KeybindUtils.mjs';
import {Utils} from '../../chrome/player/utils/Utils.mjs';

// Pure keybind logic. Nothing here can be seen in a browser until someone presses the
// key, and a wrong answer is silent: a jump to the wrong place, a speed that does not
// revert, two actions on one key.

describe('action names', () => {
  it('names the percent seeks and the speed presets the way DefaultKeybinds does', () => {
    expect(seekPercentAction(50)).toBe('SeekPercent50');
    expect(speedPresetAction(1)).toBe('SpeedPreset1');
    expect(speedPresetAction(2.5)).toBe('SpeedPreset2_5');
    expect(speedPresetAction(16)).toBe('SpeedPreset16');
    for (const action of ADDED_IN_VERSION_2) {
      expect(DefaultKeybinds).toHaveProperty(action);
    }
    expect(ADDED_IN_VERSION_2).toHaveLength(SEEK_PERCENTS.length + SPEED_PRESETS.length);
    for (const action of ADDED_IN_VERSION_3) {
      expect(DefaultKeybinds).toHaveProperty(action);
    }
  });

  it('names each fixed seek after its signed amount', () => {
    for (const [action, seconds] of Object.entries(FIXED_SEEKS)) {
      expect(action).toBe(`Seek${seconds < 0 ? 'Backward' : 'Forward'}${Math.abs(seconds)}s`);
    }
  });
});

// The options page showed the names a binding is saved under: "Shift+KeyW", "BracketLeft",
// "AltRight". It shows the keys as they are pressed.
describe('keyDisplayName', () => {
  it('names a key by what it types, or its own name', () => {
    expect(keyDisplayName('KeyZ')).toBe('Z');
    expect(keyDisplayName('Shift+KeyW')).toBe('Shift+W');
    expect(keyDisplayName('Digit0')).toBe('0');
    expect(keyDisplayName('BracketLeft')).toBe('[');
    expect(keyDisplayName('Minus')).toBe('-');
    expect(keyDisplayName('Period')).toBe('.');
    expect(keyDisplayName('Backslash')).toBe('\\');
    expect(keyDisplayName('Shift+ArrowUp')).toBe('Shift+↑');
    expect(keyDisplayName('AltRight')).toBe('Right Alt');
    expect(keyDisplayName('Control+Alt+KeyS')).toBe('Ctrl+Alt+S');
    expect(keyDisplayName('Space')).toBe('Space');
    expect(keyDisplayName('Shift+Backspace')).toBe('Shift+Backspace');
    expect(keyDisplayName('F5')).toBe('F5');
    expect(keyDisplayName('Numpad3')).toBe('Num 3');
    // Names a binding can be saved under that showed as they are.
    expect(keyDisplayName('MetaLeft')).toBe('Left Meta');
    expect(keyDisplayName('Control+NumpadAdd')).toBe('Ctrl+Num +');
    expect(keyDisplayName('NumpadEnter')).toBe('Num Enter');
    expect(keyDisplayName('CapsLock')).toBe('Caps Lock');
    expect(keyDisplayName('Shift+PageDown')).toBe('Shift+Page Down');
  });

  it('keeps a character the layout types, a "+" among them', () => {
    expect(keyDisplayName('ß')).toBe('ß');
    expect(keyDisplayName('+')).toBe('+');
    expect(keyDisplayName('Control++')).toBe('Ctrl++');
  });

  it('shows a binding with a line break in it instead of throwing', () => {
    // An imported "Space\n" matched nothing (. stops at a line break), and reading the match
    // threw: the options page stopped half drawn.
    expect(keyDisplayName('Space\n')).toBe('Space\n');
    expect(keyDisplayName('Shift+\nKeyW')).toBe('Shift+\nKeyW');
    expect(keyDisplayName('Control+Alt+\n')).toBe('Ctrl+Alt+\n');
  });

  it('shows no key as the text it is given', () => {
    expect(keyDisplayName('None', 'Keine')).toBe('Keine');
    expect(keyDisplayName('None')).toBe('None');
  });

  it('shows every default binding as a key, never a saved name', () => {
    for (const key of Object.values(DefaultKeybinds)) {
      expect(keyDisplayName(key)).not.toMatch(/Key[A-Z]|Digit|Bracket|Arrow|Period|Comma|Minus|Equal|Backquote/);
    }
  });
});

describe('seekPercentTarget', () => {
  it('scales the duration', () => {
    expect(seekPercentTarget(100, 50)).toBe(50);
    expect(seekPercentTarget(200, 10)).toBe(20);
    expect(seekPercentTarget(3661.5, 90)).toBeCloseTo(3295.35, 5);
  });

  it('has nowhere to go without a finite, positive duration', () => {
    // A live stream reports Infinity, and the currentTime setter throws on that.
    for (const duration of [Infinity, -Infinity, NaN, 0, -5, undefined, null]) {
      expect(seekPercentTarget(duration, 50)).toBeNull();
    }
  });
});

describe('applySpeedPreset', () => {
  // A client with a playback rate and a per-key memory, as KeybindManager keeps them.
  const player = (rate = 1, maxRate = 16) => {
    const state = {rate, memory: {}};
    state.press = (preset) => {
      const key = speedPresetAction(preset);
      const result = applySpeedPreset(preset, state.rate, maxRate, state.memory[key]);
      state.memory[key] = result.remembered;
      state.rate = result.rate;
      return state.rate;
    };
    return state;
  };

  it('sets the speed, and the same key again reverts to what it replaced', () => {
    const p = player();
    expect(p.press(3)).toBe(3);
    expect(p.press(3)).toBe(1);
    expect(p.press(3)).toBe(3);
  });

  it('remembers per key: 3x, 5x, 5x again lands on 3x, not 1x', () => {
    const p = player();
    expect(p.press(3)).toBe(3);
    expect(p.press(5)).toBe(5);
    expect(p.press(5)).toBe(3);
  });

  it('keeps one memory per key, not one shared slot: 3x, 5x, 5x, then 3x again returns to 1x', () => {
    // A single shared "previous speed" would answer 3x or 5x here; the 3x key remembers
    // the 1x it replaced, whatever the other keys did in between.
    const p = player();
    p.press(3);
    p.press(5);
    expect(p.press(5)).toBe(3);
    expect(p.press(3)).toBe(1);
  });

  it('gives each key its own memory: 4x remembers the 3x it replaced', () => {
    const p = player();
    p.press(3);
    expect(p.press(4)).toBe(4);
    expect(p.press(4)).toBe(3);
    expect(p.press(3)).toBe(1);
  });

  it('reverts to 1x when the preset is already active on the first press', () => {
    const p = player(3);
    expect(p.press(3)).toBe(1);
  });

  it('does nothing for the 1x preset at 1x', () => {
    const p = player(1);
    expect(p.press(1)).toBe(1);
    expect(p.memory).toEqual({SpeedPreset1: undefined});
  });

  it('treats a rate adjusted by hand as whatever the next revert returns to', () => {
    const p = player();
    p.press(3);
    p.rate = 1.7;
    expect(p.press(5)).toBe(5);
    expect(p.press(5)).toBe(1.7);
  });

  it('is not left dead when the rate is put back to the preset by hand', () => {
    const p = player();
    p.press(3);
    p.press(3);
    expect(p.memory.SpeedPreset3).toBe(3);
    p.rate = 3;
    expect(p.press(3)).toBe(1);
    expect(p.press(3)).toBe(3);
  });

  it('is not fooled by rounding in a rate that was stored and read back', () => {
    const p = player(2.5000000001);
    expect(p.press(2.5)).toBe(1);
    const q = player(2.99995);
    expect(q.press(3)).toBe(1);
  });

  it('clamps to the largest rate the browser allows', () => {
    const firefox = player(1, 8);
    expect(firefox.press(16)).toBe(8);
    expect(firefox.press(16)).toBe(1);

    // On Firefox 16x and 8x are the same speed, so the second key finds it active.
    const both = player(1, 8);
    both.press(16);
    expect(both.press(8)).toBe(1);
  });

  it('plays 16x with the 16x key, silent, as the player passes Firefox\'s own limit', () => {
    // His decision: the key gave 8x, the same as the 8x key.
    expect(SILENT_MAX_PLAYBACK_RATE).toBe(16);
    const p = player(1, SILENT_MAX_PLAYBACK_RATE);
    expect(p.press(16)).toBe(16);
    expect(p.press(16)).toBe(1);
    expect(p.press(8)).toBe(8);
    expect(p.press(16)).toBe(16);
    expect(p.press(16)).toBe(8);
  });

  it('does not clamp when the largest rate is unknown', () => {
    for (const maxRate of [undefined, NaN, null]) {
      expect(applySpeedPreset(16, 1, maxRate, undefined).rate).toBe(16);
    }
  });
});

describe('formatPlaybackRate', () => {
  it('shows a rate the way the on-screen indicator does', () => {
    expect(formatPlaybackRate(1)).toBe('1×');
    expect(formatPlaybackRate(2)).toBe('2×');
    expect(formatPlaybackRate(2.5)).toBe('2.5×');
    expect(formatPlaybackRate(0.1)).toBe('0.1×');
  });

  it('shows what the 0.1 steps add up to, not their floating-point leftovers', () => {
    expect(formatPlaybackRate(1 + 0.1 + 0.1)).toBe('1.2×');
    expect(formatPlaybackRate(0.30000000000000004)).toBe('0.3×');
  });
});

describe('describePlaybackRate', () => {
  it('says "no sound" only above the rate with sound', () => {
    expect(describePlaybackRate(16, 8, 'no sound')).toBe('16× · no sound');
    expect(describePlaybackRate(8, 8, 'no sound')).toBe('8×');
    expect(describePlaybackRate(8.00000001, 8, 'no sound')).toBe('8×');
    expect(describePlaybackRate(2.5, 8, 'no sound')).toBe('2.5×');
  });
});

describe('actionsForKey', () => {
  it('finds the action bound to exactly that key string', () => {
    expect(actionsForKey('Shift+KeyW', DefaultKeybinds)).toEqual(['WindowedFullscreen']);
    expect(actionsForKey('KeyW', DefaultKeybinds)).toEqual(['SpeedPreset3_5']);
    expect(actionsForKey('Digit5', DefaultKeybinds)).toEqual(['SeekPercent50']);
    expect(actionsForKey('KeyK', DefaultKeybinds)).toEqual(['SeekForward10s']);
    expect(actionsForKey('KeyZ', DefaultKeybinds)).toEqual(['SeekBackward60s']);
    expect(actionsForKey('Shift+Backspace', DefaultKeybinds)).toEqual(['UndoSeek']);
    expect(actionsForKey('KeyU', DefaultKeybinds)).toEqual([]);
  });

  it('takes a map, a list of entries or an object alike', () => {
    const object = {A: 'KeyA', B: 'KeyB'};
    expect(actionsForKey('KeyB', object)).toEqual(['B']);
    expect(actionsForKey('KeyB', Object.entries(object))).toEqual(['B']);
    expect(actionsForKey('KeyB', new Map(Object.entries(object)))).toEqual(['B']);
  });

  it('lets an action that ignores extra modifiers match with them held', () => {
    const keybinds = {SaveVideo: 'KeyD', Other: 'KeyG'};
    expect(actionsForKey('KeyD', keybinds)).toEqual(['SaveVideo']);
    expect(actionsForKey('Shift+KeyD', keybinds)).toEqual(['SaveVideo']);
    expect(actionsForKey('Control+Shift+KeyD', keybinds)).toEqual(['SaveVideo']);
    // ... but only for that action, and only on the same base key.
    expect(actionsForKey('Shift+KeyG', keybinds)).toEqual([]);
    expect(actionsForKey('Shift+KeyE', keybinds)).toEqual([]);
  });

  it('does not match a bare key against a binding that needs a modifier', () => {
    expect(actionsForKey('KeyW', {A: 'Shift+KeyW'})).toEqual([]);
    expect(actionsForKey('Shift+KeyW', {A: 'KeyW'})).toEqual([]);
  });

  it('survives a value that is not a string', () => {
    expect(actionsForKey('KeyA', {SaveVideo: 5, B: null})).toEqual([]);
  });

  it('matches nothing for a press with no key code, even a binding recorded from one', () => {
    // WebUtils.getKeyString gives '' (or 'Shift+') for a keydown whose code is empty. The
    // options page saved that as the binding, and every such press fired it.
    const keybinds = {SaveVideo: '', Screenshot: 'Shift+', PlayPause: 'Space'};
    expect(actionsForKey('', keybinds)).toEqual([]);
    expect(actionsForKey('Shift+', keybinds)).toEqual([]);
    expect(actionsForKey('Control+Shift+', keybinds)).toEqual([]);
    expect(actionsForKey('Space', keybinds)).toEqual(['PlayPause']);
  });

  it('fires a binding to a typed "+", with a modifier or without', () => {
    // WebUtils.getKeyString names "+" (German + key, numpad +, US Shift+=) by its character.
    // Split at every '+', '+' and 'Control++' named no key, and no such binding ever fired.
    expect(actionsForKey('+', {A: '+'})).toEqual(['A']);
    expect(actionsForKey('Control++', {A: 'Control++'})).toEqual(['A']);
    expect(actionsForKey('+', {A: 'Control++'})).toEqual([]);
    expect(actionsForKey('Control++', {A: '+'})).toEqual([]);
    // An action that ignores extra modifiers, on "+".
    expect(actionsForKey('Control++', {SaveVideo: '+'})).toEqual(['SaveVideo']);
    expect(actionsForKey('Alt++', {SaveVideo: 'Control++'})).toEqual([]);
  });
});

describe('findKeybindConflicts and conflictPartners', () => {
  it('finds none in the defaults', () => {
    expect(findKeybindConflicts(DefaultKeybinds)).toEqual([]);
    expect(conflictPartners(DefaultKeybinds).size).toBe(0);
  });

  it('finds two actions on one key, and each one names the other', () => {
    const keybinds = {...DefaultKeybinds, Mute: 'KeyQ'};
    const clashes = findKeybindConflicts(keybinds);
    expect(clashes).toHaveLength(1);
    expect(clashes[0].key).toBe('KeyQ');
    expect([...clashes[0].actions].sort()).toEqual(['Mute', 'SpeedPreset3']);

    const partners = conflictPartners(keybinds);
    expect(partners.get('Mute')).toEqual(['SpeedPreset3']);
    expect(partners.get('SpeedPreset3')).toEqual(['Mute']);
    expect(partners.has('Fullscreen')).toBe(false);
  });

  it('lists three on one key as one clash', () => {
    const keybinds = {A: 'KeyQ', B: 'KeyQ', C: 'KeyQ', D: 'KeyR'};
    expect(findKeybindConflicts(keybinds)).toHaveLength(1);
    expect(conflictPartners(keybinds).get('A')).toEqual(['B', 'C']);
  });

  it('finds two actions on a typed "+"', () => {
    expect(findKeybindConflicts({A: '+', B: '+'})).toEqual([{key: '+', actions: ['A', 'B']}]);
    expect(findKeybindConflicts({A: 'Control++', B: 'Control++'})).toEqual([{key: 'Control++', actions: ['A', 'B']}]);
    expect(findKeybindConflicts({A: '+', B: 'Control++'})).toEqual([]);
  });

  it('ignores unbound actions, however many there are', () => {
    expect(findKeybindConflicts({A: 'None', B: 'None', C: '', D: undefined})).toEqual([]);
  });

  it('counts a key that an action with loose modifiers also answers to', () => {
    const clashes = findKeybindConflicts({SaveVideo: 'KeyD', Other: 'Shift+KeyD'});
    expect(clashes).toHaveLength(1);
    expect([...clashes[0].actions].sort()).toEqual(['Other', 'SaveVideo']);
  });

  it('copes with nothing at all', () => {
    expect(findKeybindConflicts(undefined)).toEqual([]);
    expect(findKeybindConflicts(null)).toEqual([]);
    expect(findKeybindConflicts({})).toEqual([]);
  });
});

describe('keybindLabel', () => {
  it('reads out the percent seeks and speed presets', () => {
    expect(keybindLabel('SeekPercent10')).toBe('Seek to 10%');
    expect(keybindLabel('SeekPercent90')).toBe('Seek to 90%');
    expect(keybindLabel('SpeedPreset1')).toBe('Speed preset 1x');
    expect(keybindLabel('SpeedPreset2_5')).toBe('Speed preset 2.5x');
    expect(keybindLabel('SpeedPreset16')).toBe('Speed preset 16x');
  });

  it('reads out the fixed seeks', () => {
    expect(keybindLabel('SeekForward10s')).toBe('Seek Forward 10s');
    expect(keybindLabel('SeekBackward60s')).toBe('Seek Backward 60s');
  });

  it('spaces out every other name as before', () => {
    expect(keybindLabel('PlayPause')).toBe('Play Pause');
    expect(keybindLabel('SeekForwardFrame')).toBe('Seek Forward Frame');
    expect(keybindLabel('HidePlayer')).toBe('Hide Player');
  });

  it('gives every default a label, and no two the same', () => {
    const labels = Object.keys(DefaultKeybinds).map(keybindLabel);
    expect(labels.every((label) => label.length > 0 && !/_|undefined/.test(label))).toBe(true);
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('isTextEntryTarget', () => {
  const element = (tagName, extra = {}) => ({tagName, ...extra});

  it('is true where the user types', () => {
    expect(isTextEntryTarget(element('INPUT', {type: 'text'}))).toBe(true);
    expect(isTextEntryTarget(element('input', {type: 'number'}))).toBe(true);
    expect(isTextEntryTarget(element('INPUT', {type: 'search'}))).toBe(true);
    expect(isTextEntryTarget(element('INPUT', {type: 'url'}))).toBe(true);
    expect(isTextEntryTarget(element('INPUT', {type: 'password'}))).toBe(true);
    expect(isTextEntryTarget(element('INPUT'))).toBe(true);
    expect(isTextEntryTarget(element('TEXTAREA'))).toBe(true);
    expect(isTextEntryTarget(element('SELECT'))).toBe(true);
    expect(isTextEntryTarget(element('DIV', {isContentEditable: true}))).toBe(true);
  });

  it('is false for controls the keybinds should still reach', () => {
    for (const type of ['range', 'checkbox', 'radio', 'button', 'color', 'file']) {
      expect(isTextEntryTarget(element('INPUT', {type}))).toBe(false);
    }
    expect(isTextEntryTarget(element('VIDEO'))).toBe(false);
    expect(isTextEntryTarget(element('BUTTON'))).toBe(false);
    expect(isTextEntryTarget(element('DIV'))).toBe(false);
    expect(isTextEntryTarget(element('BODY'))).toBe(false);
  });

  it('is false for anything that is not an element', () => {
    for (const target of [null, undefined, 5, 'INPUT', {}]) {
      expect(isTextEntryTarget(target)).toBe(false);
    }
  });
});

describe('migrateKeybinds', () => {
  let info;
  beforeEach(() => {
    info = vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The saved options merged over the defaults, as Utils.getOptionsFromStorage hands them
  // to the migration: the real merge, so a change to it shows here too.
  const mergedOver = (saved) => Utils.mergeOptions(DefaultOptions, saved);
  const legacy = {
    WindowedFullscreen: 'KeyW',
    NextChapter: 'KeyA',
    PreviousVideo: 'KeyB',
    FlipVideo: 'KeyE',
    RotateVideo: 'KeyR',
    ToggleVisualFilters: 'KeyQ',
  };

  it('moves each plain-letter default of the old layout to the new one', () => {
    const stored = {keybinds: {...legacy}};
    const options = migrateKeybinds(mergedOver(stored), stored);
    for (const action of Object.keys(MOVED_IN_VERSION_2)) {
      expect(options.keybinds[action]).toBe(DefaultKeybinds[action]);
    }
    expect(options.keybindsVersion).toBe(KEYBINDS_VERSION);
    expect(findKeybindConflicts(options.keybinds)).toEqual([]);
  });

  it('gives the speed keys and percent seeks to a user who had none', () => {
    const stored = {keybinds: {...legacy}};
    const {keybinds} = migrateKeybinds(mergedOver(stored), stored);
    expect(keybinds.SpeedPreset3).toBe('KeyQ');
    expect(keybinds.SpeedPreset3_5).toBe('KeyW');
    expect(keybinds.SeekPercent50).toBe('Digit5');
  });

  it('leaves a binding the user chose alone, and unbinds the new default that clashes', () => {
    const stored = {keybinds: {...legacy, ResetPlaybackRate: 'KeyY', VolumeReset: 'KeyH', Mute: 'Digit5'}};
    const {keybinds} = migrateKeybinds(mergedOver(stored), stored);
    expect(keybinds.ResetPlaybackRate).toBe('KeyY');
    expect(keybinds.VolumeReset).toBe('KeyH');
    expect(keybinds.Mute).toBe('Digit5');
    expect(keybinds.SpeedPreset5).toBe('None');
    expect(keybinds.SpeedPreset16).toBe('None');
    expect(keybinds.SeekPercent50).toBe('None');
    expect(keybinds.SpeedPreset3).toBe('KeyQ');
    expect(findKeybindConflicts(keybinds)).toEqual([]);
  });

  it('leaves a moved action unbound when its new key is already the user\'s', () => {
    const stored = {keybinds: {...legacy, PlayPause: 'Shift+KeyW'}};
    const {keybinds} = migrateKeybinds(mergedOver(stored), stored);
    expect(keybinds.PlayPause).toBe('Shift+KeyW');
    expect(keybinds.WindowedFullscreen).toBe('None');
    expect(findKeybindConflicts(keybinds)).toEqual([]);
  });

  it('keeps a binding the user remapped away from the old default', () => {
    const stored = {keybinds: {...legacy, WindowedFullscreen: 'KeyV', FlipVideo: 'None', RotateVideo: 'Shift+KeyR'}};
    const {keybinds} = migrateKeybinds(mergedOver(stored), stored);
    expect(keybinds.WindowedFullscreen).toBe('KeyV');
    expect(keybinds.FlipVideo).toBe('None');
    expect(keybinds.RotateVideo).toBe('Shift+KeyR');
  });

  it('does nothing to options that carry the current version, whatever they hold', () => {
    // A user who set WindowedFullscreen back to plain W after the update, on purpose.
    const stored = {keybindsVersion: KEYBINDS_VERSION, keybinds: {...DefaultKeybinds, WindowedFullscreen: 'KeyW'}};
    const options = migrateKeybinds(mergedOver(stored), stored);
    expect(options.keybinds.WindowedFullscreen).toBe('KeyW');
    expect(options.keybinds.SpeedPreset3_5).toBe('KeyW');
  });

  it('is idempotent', () => {
    const stored = {keybinds: {...legacy, ResetPlaybackRate: 'KeyY'}};
    const once = migrateKeybinds(mergedOver(stored), stored);
    const savedAgain = structuredClone(once);
    const twice = migrateKeybinds(mergedOver(savedAgain), savedAgain);
    expect(twice).toEqual(once);
  });

  it('only stamps options that were never saved', () => {
    const options = migrateKeybinds(mergedOver({}), null);
    expect(options.keybinds).toEqual(DefaultKeybinds);
    expect(options.keybindsVersion).toBe(KEYBINDS_VERSION);
  });

  it('never lowers a version a newer build saved', () => {
    const stored = {keybindsVersion: KEYBINDS_VERSION + 1, keybinds: {...legacy}};
    const options = migrateKeybinds({...mergedOver(stored), keybindsVersion: KEYBINDS_VERSION + 1}, stored);
    expect(options.keybindsVersion).toBe(KEYBINDS_VERSION + 1);
    expect(options.keybinds.WindowedFullscreen).toBe('KeyW');
  });

  it('treats a version that is not a whole number as none', () => {
    for (const keybindsVersion of ['2', 2.5, null, NaN, {}]) {
      const stored = {keybindsVersion, keybinds: {...legacy}};
      const options = migrateKeybinds(mergedOver(stored), stored);
      expect(options.keybinds.WindowedFullscreen).toBe('Shift+KeyW');
    }
  });

  it('copes with saved keybinds that are missing or not an object', () => {
    for (const keybinds of [undefined, null, 'KeyW', 5, [], true]) {
      const stored = {keybinds};
      const options = migrateKeybinds({keybinds: {...DefaultKeybinds}, keybindsVersion: KEYBINDS_VERSION}, stored);
      expect(options.keybinds).toEqual(DefaultKeybinds);
    }
  });

  it('does not depend on unknown actions or on an inherited property', () => {
    const stored = JSON.parse('{"keybinds": {"NoSuchAction": "KeyQ", "__proto__": {"WindowedFullscreen": "KeyW"}}}');
    const options = migrateKeybinds(mergedOver({}), stored);
    expect(options.keybinds.WindowedFullscreen).toBe('Shift+KeyW');
    expect(options.keybinds).not.toHaveProperty('NoSuchAction');
    expect({}.WindowedFullscreen).toBeUndefined();
  });

  it('logs what it left unbound, and only that', () => {
    const stored = {keybinds: {...legacy, ResetPlaybackRate: 'KeyY'}};
    migrateKeybinds(mergedOver(stored), stored);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][0]).toContain('SpeedPreset5');
  });

  describe('to version 3', () => {
    // What a browser held at version 2: Z undo, X screenshot, the frame step on Shift+arrows
    // and the 10 s seeks (an action that is gone now) on `,`/`.`.
    const v2Binds = () => {
      const keybinds = {
        ...DefaultKeybinds,
        ...MOVED_IN_VERSION_4,
        UndoSeek: 'KeyZ',
        Screenshot: 'KeyX',
        SeekForwardFrame: 'Shift+ArrowRight',
        SeekBackwardFrame: 'Shift+ArrowLeft',
        SeekForwardLarge: 'Period',
        SeekBackwardLarge: 'Comma',
      };
      for (const action of ADDED_IN_VERSION_3) delete keybinds[action];
      return keybinds;
    };
    const v2 = (keybinds = {}, extra = {}) => ({keybindsVersion: 2, seekStepSize: OLD_SEEK_STEP_SIZE, keybinds: {...v2Binds(), ...keybinds}, ...extra});
    const load = (stored) => migrateKeybinds({...mergedOver(stored), seekStepSize: stored.seekStepSize ?? DEFAULT_SEEK_STEP_SIZE}, stored);

    it('moves undo and screenshot off Z and X and gives Z/X and J/K the fixed seeks', () => {
      const options = load(v2());
      expect(options.keybinds).toEqual(DefaultKeybinds);
      expect(options.keybindsVersion).toBe(KEYBINDS_VERSION);
      for (const action of Object.keys(MOVED_IN_VERSION_3)) {
        expect(options.keybinds[action]).toBe(DefaultKeybinds[action]);
      }
      expect(findKeybindConflicts(options.keybinds)).toEqual([]);
      expect(info).not.toHaveBeenCalled();
    });

    it('moves the arrow step from the old default of 2 to 5, and only from that', () => {
      expect(load(v2()).seekStepSize).toBe(5);
      expect(load(v2({}, {seekStepSize: 3})).seekStepSize).toBe(3);
      expect(load(v2({}, {seekStepSize: 1})).seekStepSize).toBe(1);
      // A 2 chosen after the update is a choice.
      const current = {keybindsVersion: 3, seekStepSize: 2, keybinds: {...DefaultKeybinds}};
      expect(load(current).seekStepSize).toBe(2);
    });

    it('keeps undo where the user put it, and then Z is free for the 60 s seek', () => {
      const {keybinds} = load(v2({UndoSeek: 'KeyU'}));
      expect(keybinds.UndoSeek).toBe('KeyU');
      expect(keybinds.SeekBackward60s).toBe('KeyZ');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
    });

    it('leaves a fixed seek unbound when the user already has its key', () => {
      const {keybinds} = load(v2({PlayPause: 'KeyK', Mute: 'KeyJ'}));
      expect(keybinds.PlayPause).toBe('KeyK');
      expect(keybinds.Mute).toBe('KeyJ');
      expect(keybinds.SeekForward10s).toBe('None');
      expect(keybinds.SeekBackward10s).toBe('None');
      expect(keybinds.SeekForward60s).toBe('KeyX');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
    });

    it('leaves the screenshot unbound when Shift+S is taken, which still frees X', () => {
      const {keybinds} = load(v2({Mute: 'Shift+KeyS'}));
      expect(keybinds.Screenshot).toBe('None');
      expect(keybinds.SeekForward60s).toBe('KeyX');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
    });

    it('unbinds undo when the user already has Shift+Backspace, like any moved action', () => {
      const {keybinds} = load(v2({Mute: 'Shift+Backspace'}));
      expect(keybinds.UndoSeek).toBe('None');
      expect(keybinds.SeekBackward60s).toBe('KeyZ');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
    });

    it('puts the frame step on `,`/`.`, which the dropped 10 s seeks held', () => {
      const {keybinds} = load(v2());
      expect(keybinds.SeekForwardFrame).toBe('Period');
      expect(keybinds.SeekBackwardFrame).toBe('Comma');
      expect(keybinds).not.toHaveProperty('SeekForwardLarge');
      // Frame step moved by the user: left where it is.
      const own = load(v2({SeekForwardFrame: 'KeyU'})).keybinds;
      expect(own.SeekForwardFrame).toBe('KeyU');
      expect(own.SeekBackwardFrame).toBe('Comma');
    });

    it('takes options saved before any version through both steps', () => {
      const stored = {seekStepSize: 2, keybinds: {...v2Binds(), ...legacy}};
      const options = load(stored);
      expect(options.keybinds).toEqual(DefaultKeybinds);
      expect(options.seekStepSize).toBe(5);
    });

    it('does not run the version 2 step again on version 2 options', () => {
      // WindowedFullscreen on plain W, chosen after version 2: not moved again.
      const {keybinds} = load(v2({WindowedFullscreen: 'KeyW'}));
      expect(keybinds.WindowedFullscreen).toBe('KeyW');
    });
  });

  describe('to version 4', () => {
    // What a browser held at version 3: the speed steps on Shift+Up/Down, Save video on D.
    const v3 = (keybinds = {}) => ({keybindsVersion: 3, keybinds: {...DefaultKeybinds, ...MOVED_IN_VERSION_4, ...keybinds}});
    const load = (stored) => migrateKeybinds(mergedOver(stored), stored);

    it('puts the speed steps on S and D, as in mpv, and Save video on Shift+D', () => {
      const options = load(v3());
      expect(options.keybinds).toEqual(DefaultKeybinds);
      expect(options.keybinds.IncreasePlaybackRate).toBe('KeyD');
      expect(options.keybinds.DecreasePlaybackRate).toBe('KeyS');
      expect(options.keybinds.SaveVideo).toBe('Shift+KeyD');
      expect(options.keybindsVersion).toBe(KEYBINDS_VERSION);
      expect(findKeybindConflicts(options.keybinds)).toEqual([]);
      expect(info).not.toHaveBeenCalled();
      // D is the speed-up alone; Shift+D (and with Ctrl too) saves.
      expect(actionsForKey('KeyD', options.keybinds)).toEqual(['IncreasePlaybackRate']);
      expect(actionsForKey('Shift+KeyD', options.keybinds)).toEqual(['SaveVideo']);
      expect(actionsForKey('Control+Shift+KeyD', options.keybinds)).toEqual(['SaveVideo']);
    });

    it('keeps keys the user chose, and moves the rest', () => {
      const {keybinds} = load(v3({IncreasePlaybackRate: 'KeyU', SaveVideo: 'Alt+KeyD'}));
      expect(keybinds.IncreasePlaybackRate).toBe('KeyU');
      expect(keybinds.SaveVideo).toBe('Alt+KeyD');
      expect(keybinds.DecreasePlaybackRate).toBe('KeyS');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
    });

    it('leaves the slow-down unbound when the user has S for something else', () => {
      const {keybinds} = load(v3({Mute: 'KeyS'}));
      expect(keybinds.Mute).toBe('KeyS');
      expect(keybinds.DecreasePlaybackRate).toBe('None');
      expect(keybinds.IncreasePlaybackRate).toBe('KeyD');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
    });

    it('leaves Save video unbound when Shift+D is taken, which still frees D', () => {
      const {keybinds} = load(v3({Mute: 'Shift+KeyD'}));
      expect(keybinds.SaveVideo).toBe('None');
      expect(keybinds.IncreasePlaybackRate).toBe('KeyD');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
    });

    it('leaves Save video unbound when another action has Shift+D with Ctrl, which it would fire too', () => {
      // Save video ignores extra modifiers: on Shift+D it answered Ctrl+Shift+D as well.
      const {keybinds} = load(v3({Mute: 'Control+Shift+KeyD'}));
      expect(keybinds.Mute).toBe('Control+Shift+KeyD');
      expect(keybinds.SaveVideo).toBe('None');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
    });
  });

  describe('version 5: numpad keys by what they do', () => {
    // A binding recorded on a numpad key with NumLock off was saved under its position
    // (Numpad4); the same press is named ArrowLeft now.
    it('keeps a binding on a numpad key, under the key\'s new name, modifiers too', () => {
      const stored = {keybindsVersion: 4, keybinds: {
        ...DefaultKeybinds,
        Mute: 'Numpad5',
        Screenshot: 'Control+NumpadEnter',
        ZoomReset: 'NumpadDecimal',
      }};
      const {keybinds} = migrateKeybinds(mergedOver(stored), stored);
      expect(keybinds.Mute).toBe('Clear');
      expect(keybinds.Screenshot).toBe('Control+Enter');
      expect(keybinds.ZoomReset).toBe('Delete');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
    });

    it('leaves it unbound when another action has the main key', () => {
      // The numpad's arrow on its own action, the main arrow on SeekBackward (its default).
      const stored = {keybindsVersion: 4, keybinds: {...DefaultKeybinds, UndoSeek: 'Numpad4'}};
      const {keybinds} = migrateKeybinds(mergedOver(stored), stored);
      expect(keybinds.SeekBackward).toBe('ArrowLeft');
      expect(keybinds.UndoSeek).toBe('None');
      expect(info).toHaveBeenCalledWith('Keybind UndoSeek left unbound: ArrowLeft is already taken');
    });

    it('renames nothing for options saved by this version', () => {
      const stored = {keybindsVersion: 5, keybinds: {...DefaultKeybinds, Mute: 'Numpad5'}};
      expect(migrateKeybinds(mergedOver(stored), stored).keybinds.Mute).toBe('Numpad5');
    });
  });

  describe('version 6: the subtitle sync tool on T, as in mpv', () => {
    const v5 = (keybinds = {}) => {
      const saved = {...DefaultKeybinds, ...keybinds};
      delete saved.SubtitleSyncTool;
      return {keybindsVersion: 5, keybinds: saved};
    };
    const load = (stored) => migrateKeybinds(mergedOver(stored), stored);

    it('gives T to a user who has it free', () => {
      const options = load(v5());
      expect(ADDED_IN_VERSION_6).toEqual(['SubtitleSyncTool']);
      expect(options.keybinds.SubtitleSyncTool).toBe('KeyT');
      expect(options.keybinds).toEqual(DefaultKeybinds);
      expect(options.keybindsVersion).toBe(KEYBINDS_VERSION);
      expect(info).not.toHaveBeenCalled();
    });

    it('leaves it unbound when the user has T for something else', () => {
      const {keybinds} = load(v5({Mute: 'KeyT'}));
      expect(keybinds.Mute).toBe('KeyT');
      expect(keybinds.SubtitleSyncTool).toBe('None');
      expect(findKeybindConflicts(keybinds)).toEqual([]);
      expect(info).toHaveBeenCalledWith('Keybind SubtitleSyncTool left unbound: KeyT is already taken');
    });

    it('keeps a choice saved by this version, unbound included', () => {
      const stored = {keybindsVersion: 6, keybinds: {...DefaultKeybinds, SubtitleSyncTool: 'None'}};
      expect(load(stored).keybinds.SubtitleSyncTool).toBe('None');
    });
  });

  it('passes through anything that is not options', () => {
    expect(migrateKeybinds(null, null)).toBeNull();
    expect(migrateKeybinds(undefined, {})).toBeUndefined();
    expect(migrateKeybinds({}, {}).keybindsVersion).toBe(KEYBINDS_VERSION);
  });
});
