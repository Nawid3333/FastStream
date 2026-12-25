import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {loadPage} from './helpers/fakeDom.mjs';

// The options page script (options.mjs), run on a stand-in of options/index.html with the
// real OptionsStore and storage stubbed. It runs as the web build does (no `chrome`).
// - A change made before the saved options were read saved the defaults over them.
// - The page redrew itself after its own saves: the keybind box a key was just pressed
//   in was rebuilt (focus lost), and a number field was rewritten after each key. In the
//   web build the save also came back as a message the page posts to itself (it has no
//   opener or parent), and was reloaded from storage.
// - A key press with no key code was saved as the binding ''.
// - The eight menus had no accessible name on the <select> itself.
// - The web build's "Welcome Page" link was a 404.

vi.mock('../../chrome/player/utils/SearchUtils.mjs', () => ({
  initsearch: vi.fn(),
  resetSearch: vi.fn(),
  searchWithQuery: vi.fn(),
}));
vi.mock('../../chrome/player/utils/UpdateChecker.mjs', () => ({UpdateChecker: {}}));

const doc = loadPage('chrome/player/options/index.html');
// The web build's OptionsStore hears other pages' saves as window messages, and posts its
// own to its opener or parent, or else to itself: as a browser does, a post is delivered
// as a later task, from the window that posted it.
const win = {
  opener: null,
  location: {origin: 'https://player.example'},
  listeners: {},
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  },
  postMessage(data) {
    setTimeout(() => {
      for (const fn of this.listeners.message || []) fn({origin: this.location.origin, source: this, data});
    }, 0);
  },
};
win.parent = win;
vi.stubGlobal('document', doc);
vi.stubGlobal('window', win);
vi.stubGlobal('parent', win);
vi.stubGlobal('sessionStorage', {removeItem: () => {}});
// A frame, as a later task.
vi.stubGlobal('requestAnimationFrame', (fn) => setTimeout(fn, 0));
vi.stubGlobal('cancelAnimationFrame', (id) => clearTimeout(id));

const {Utils} = await import('../../chrome/player/utils/Utils.mjs');
const {DefaultKeybinds} = await import('../../chrome/player/options/defaults/DefaultKeybinds.mjs');
const {DefaultOptions} = await import('../../chrome/player/options/defaults/DefaultOptions.mjs');
const {KEYBINDS_VERSION} = await import('../../chrome/player/options/KeybindUtils.mjs');

// What the user saved earlier: their own key for PlayPause, a list, a seek step.
const saved = {
  keybindsVersion: KEYBINDS_VERSION,
  keybinds: {...DefaultKeybinds, PlayPause: 'KeyP'},
  autoEnableURLs: ['https://mine.example'],
  seekStepSize: 7,
  videoZoom: 1,
};
// Storage answers the first read only when the test says so; later reads at once, with
// what was written since.
const storage = {options: JSON.stringify(saved)};
let deliverSaved;
let delivered = false;
const storageRead = new Promise((resolve) => {
  deliverSaved = () => {
    delivered = true;
    resolve(storage.options);
  };
});
vi.spyOn(Utils, 'getConfig').mockImplementation((key) => {
  if (key !== 'options') return Promise.resolve(storage[key] ?? null);
  return delivered ? Promise.resolve(storage.options) : storageRead;
});
const writes = [];
vi.spyOn(Utils, 'setConfig').mockImplementation(async (key, value) => {
  storage[key] = value;
  writes.push({key, value: JSON.parse(value)});
});
const optionWrites = () => writes.filter((write) => write.key === 'options');

// Lets the store's saves, posts and notifications run: a few rounds of tasks.
const settle = async () => {
  for (let round = 0; round < 3; round++) await new Promise((resolve) => setTimeout(resolve, 0));
};

await import('../../chrome/player/options/options.mjs');

const byId = (id) => doc.getElementById(id);
const keybindRow = (action) => byId('keybindslist').children.find((row) => row.dataset.keybind === action);
const keybindBox = (action) => keybindRow(action).querySelector('.keybind-input');

describe('the options page before the saved options are read', () => {
  it('saves nothing, so the defaults cannot overwrite what was saved', async () => {
    const mp4 = byId('playmp4urls');
    mp4.checked = true;
    mp4.fire('change');
    await settle();
    expect(optionWrites()).toEqual([]);
  });
});

describe('the options page once the saved options are read', () => {
  beforeAll(async () => {
    deliverSaved();
    await settle();
    expect(doc.documentElement.dataset.optionsLoaded).toBe('true');
  });

  afterEach(async () => {
    await settle();
    writes.length = 0;
  });

  it('shows what was saved, and saves a change on top of it', async () => {
    // Shown as the key is pressed; the name it is saved under in data-key.
    expect(keybindBox('PlayPause').textContent).toBe('P');
    expect(keybindBox('PlayPause').dataset.key).toBe('KeyP');
    expect(byId('autoEnableURLs').value).toBe('https://mine.example');

    const mp4 = byId('playmp4urls');
    mp4.checked = true;
    mp4.fire('change');
    await settle();
    const [{value}] = optionWrites();
    expect(value.playMP4URLs).toBe(true);
    expect(value.keybinds.PlayPause).toBe('KeyP');
    expect(value.autoEnableURLs).toEqual(['https://mine.example']);
    expect(value.seekStepSize).toBe(7);
  });

  it('keeps the keybind box a key was pressed in, and its focus', async () => {
    const rows = [...byId('keybindslist').children];
    const box = keybindBox('Mute');
    box.focus();
    box.fire('click');
    box.fire('keydown', {key: 'u', code: 'KeyU'});
    await settle();

    expect(optionWrites().at(-1).value.keybinds.Mute).toBe('KeyU');
    expect(box.isConnected).toBe(true);
    expect(doc.activeElement).toBe(box);
    expect(box.textContent).toBe('U');
    expect(box.dataset.key).toBe('KeyU');
    expect(byId('keybindslist').children).toEqual(rows);
  });

  it('leaves a number field alone while it is typed in, and shows its unit after', async () => {
    const zoom = doc.querySelectorAll('.video-option').find((option) => option.dataset.option === 'videoZoom');
    const number = zoom.querySelector('input.number');
    number.focus();
    number.value = '15';
    number.fire('input');
    await settle();
    expect(optionWrites().at(-1).value.videoZoom).toBe(0.15);
    expect(number.value).toBe('15');

    number.fire('change');
    await settle();
    expect(number.value).toBe('15%');
  });

  it('saves a dragged slider once a frame, and at once when it is let go', async () => {
    // Every value the slider passed was a storage write and a
    // reload of the options in every player.
    const zoom = doc.querySelectorAll('.video-option').find((option) => option.dataset.option === 'videoZoom');
    const range = zoom.querySelector('input.range');
    for (const value of [101, 102, 103, 104, 105]) {
      range.value = String(value);
      range.fire('input', {type: 'input'});
    }
    await settle();
    expect(optionWrites().map((write) => write.value.videoZoom)).toEqual([1.05]);
    range.value = '106';
    range.fire('change', {type: 'change'});
    await settle();
    expect(optionWrites().map((write) => write.value.videoZoom)).toEqual([1.05, 1.06]);
  });

  it('still shows a change saved elsewhere', async () => {
    const elsewhere = JSON.parse(storage.options);
    elsewhere.keybinds.PlayPause = 'KeyL';
    storage.options = JSON.stringify(elsewhere);
    // Another page's post, from another window.
    for (const fn of win.listeners.message) fn({origin: win.location.origin, source: {}, data: {type: 'options'}});
    await settle();
    expect(keybindBox('PlayPause').dataset.key).toBe('KeyL');
    // And shown as pressed, not as saved.
    expect(keybindBox('PlayPause').textContent).toBe('L');
    expect(optionWrites()).toEqual([]);
  });

  it('ignores a key press with no key code instead of binding the action to it', async () => {
    const box = keybindBox('SaveVideo');
    const before = box.textContent;
    box.focus();
    box.fire('keydown', {key: 'Enter', code: 'Enter'});
    const prompt = box.textContent;
    expect(prompt).not.toBe(before);
    const event = box.fire('keydown', {key: 'Unidentified', code: ''});
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(optionWrites()).toEqual([]);
    expect(box.textContent).toBe(prompt);

    // The space bar still binds, by its key.
    box.fire('keydown', {key: ' ', code: ''});
    await settle();
    expect(optionWrites().at(-1).value.keybinds.SaveVideo).toBe('Space');
  });

  // The box is a button: Enter and Space pressed it and were bound, and Escape erased the binding.
  it('records a key only once the box is pressed; Escape cancels and Backspace clears', async () => {
    const box = keybindBox('Mute');
    const shown = box.textContent;
    box.focus();
    expect(box.fire('keydown', {key: 'q', code: 'KeyQ'}).defaultPrevented).toBe(false);
    box.fire('keydown', {key: 'Enter', code: 'Enter'});
    box.fire('keydown', {key: 'Escape', code: 'Escape'});
    await settle();
    expect(optionWrites()).toEqual([]);
    expect(box.textContent).toBe(shown);

    box.fire('keydown', {key: ' ', code: 'Space'});
    box.fire('keydown', {key: 'Shift', code: 'ShiftLeft', shiftKey: true});
    box.fire('keydown', {key: 'Backspace', code: 'Backspace', shiftKey: true});
    await settle();
    expect(optionWrites().at(-1).value.keybinds.Mute).toBe('Shift+Backspace');

    box.fire('keydown', {key: 'Backspace', code: 'Backspace'});
    await settle();
    expect(optionWrites().at(-1).value.keybinds.Mute).toBe('None');
    expect(doc.activeElement).toBe(box);

    // While it records: a held Enter is not the new key, and Backspace clears.
    box.fire('keydown', {key: 'Enter', code: 'Enter'});
    box.fire('keydown', {key: 'Enter', code: 'Enter', repeat: true});
    box.fire('keydown', {key: 'k', code: 'KeyK'});
    await settle();
    expect(optionWrites().at(-1).value.keybinds.Mute).toBe('KeyK');
    box.fire('keydown', {key: 'Enter', code: 'Enter'});
    box.fire('keydown', {key: 'Backspace', code: 'Backspace'});
    await settle();
    expect(optionWrites().at(-1).value.keybinds.Mute).toBe('None');
  });
});

describe('the options page\'s controls', () => {
  it('names each menu on the <select> itself', () => {
    const selects = doc.querySelectorAll('select');
    // The six options.mjs builds (quality, two clicks, visibility, aspect ratio, miniplayer
    // position), the six pickers of downloading and storage (ahead, largest size, behind, speed, RAM,
    // keep after a reload), and the unit of a custom RAM amount.
    expect(selects.length).toBe(13);
    for (const select of selects) {
      // A menu options.mjs builds takes its name from its wrapper; a unit picker written in
      // the page carries its own, which i18n.mjs applies.
      const named = select.dataset.i18nLabel ? select : select.parentNode;
      expect(named.dataset.i18nLabel, select.id || named.id).toBeTruthy();
      if (named === select) continue;
      // In Node the page has no translations, so a message is its key.
      expect(select.getAttribute('aria-label'), named.id).toBe(named.dataset.i18nLabel);
    }
  });

  it('gives every field a label', () => {
    const fields = doc.querySelectorAll('input, textarea').filter((field) => field.getAttribute('type') !== 'file');
    expect(fields.length).toBeGreaterThanOrEqual(25);
    const unlabelled = fields.filter((field) => !field.dataset.i18nLabel && !field.getAttribute('aria-label'));
    expect(unlabelled.map((field) => field.id || field.className)).toEqual([]);
  });

  it('has one MPV mode checkbox, and leaves autoplay to the player\'s switch but keeps its countdown', () => {
    const checkboxes = doc.querySelectorAll('input').filter((field) => field.getAttribute('type') === 'checkbox');
    const labelled = (key) => checkboxes.filter((field) => field.dataset.i18nLabel === key).map((field) => field.id);
    expect(labelled('options_mpv_toggle')).toEqual(['mpvModeSectionToggle']);
    expect(labelled('options_general_autoplaynext')).toEqual([]);
    expect(byId('autoplaycountdown')).not.toBe(null);
  });

  it('hides the Welcome Page link in the web build, which has no welcome page', () => {
    expect(byId('welcomeitem').style.display).toBe('none');
    expect(byId('welcomeitem').querySelector('#welcome')).not.toBe(null);
  });

  it('hides the cloud buttons in the web build, which has no storage.sync', () => {
    expect(byId('cloudsettings').hidden).toBe(true);
  });

  it('hides the OpenSubtitles sign-in in the web build, which has no extension storage', () => {
    expect(byId('osaccount').hidden).toBe(true);
  });
});

describe('importing a settings file', () => {
  beforeAll(async () => {
    deliverSaved();
    await settle();
  });

  afterEach(async () => {
    await settle();
    writes.length = 0;
  });

  // Picks the file in the picker the Import button opens.
  const importFile = async (settings) => {
    const createElement = doc.createElement.bind(doc);
    let picker = null;
    const spy = vi.spyOn(doc, 'createElement').mockImplementation((tag) => {
      const element = createElement(tag);
      if (tag === 'input') picker = element;
      return element;
    });
    byId('import').fire('click');
    spy.mockRestore();
    picker.fire('change', {target: {files: [{text: async () => JSON.stringify(settings)}]}});
    await settle();
  };

  it('shows and saves a file with a broken binding in it, the binding\'s default in its place', async () => {
    // "Space\n" made keyDisplayName throw: the page stopped half drawn (the lists, the video
    // options, the search never filled), and the import had saved it, so every later visit
    // broke the same way until "Reset keybinds".
    await importFile({
      keybindsVersion: KEYBINDS_VERSION,
      keybinds: {...DefaultKeybinds, PlayPause: 'Space\n', Mute: 'M'.repeat(10 * 1024), Fullscreen: 'KeyG'},
      autoEnableURLs: ['https://imported.example'],
    });
    expect(byId('autoEnableURLs').value).toBe('https://imported.example');
    expect(keybindBox('PlayPause').dataset.key).toBe(DefaultKeybinds.PlayPause);
    expect(keybindBox('Fullscreen').dataset.key).toBe('KeyG');
    const {keybinds} = optionWrites().at(-1).value;
    expect(keybinds.PlayPause).toBe(DefaultKeybinds.PlayPause);
    expect(keybinds.Mute).toBe(DefaultKeybinds.Mute);
    expect(keybinds.Fullscreen).toBe('KeyG');
  });

  it('puts the download and storage values on their steps, whatever version the file names', async () => {
    // Imports run the migration always: a hand-edited file could bring back "0 ahead", which stopped the video.
    await importFile({
      storageVersion: 1,
      sizesVersion: 1,
      downloadAll: false,
      bufferAhead: 0,
      maxSpeed: 0,
      maxVideoSize: 3e9,
      ramBudget: 20e9,
      bufferToDisk: true,
      bufferBehind: 7,
    });
    expect(optionWrites().at(-1).value).toMatchObject({
      bufferAhead: 30,
      maxSpeed: 250000,
      maxVideoSize: 2e9,
      ramBudget: 4e9,
      bufferToDisk: true,
      bufferBehind: 20,
    });
    // An amount picked with "RAM, then disk" comes back as it was.
    await importFile({storageVersion: 1, ramBudget: 2e9, bufferToDisk: true});
    expect(optionWrites().at(-1).value).toMatchObject({ramBudget: 2e9, bufferToDisk: true});
    expect(byId('rambudget').value).toBe('2000000000');
  });

  it('holds the numbers to what their fields take, and a menu to its choices', async () => {
    // A seek step of -5 seeked forward on the left arrow, a mini player of 50 was 50 times
    // the player, and a value no menu has showed as a blank menu.
    await importFile({
      seekStepSize: -5,
      miniSize: 50,
      replaceDelay: 999999,
      maximumDownloaders: 2.5,
      autoplayCountdown: 99,
      singleClickAction: 'nosuchaction',
      miniPos: 'middle',
      doubleClickAction: 'pip',
    });
    const saved = optionWrites().at(-1).value;
    expect(saved.seekStepSize).toBe(0.1);
    expect(saved.miniSize).toBe(1);
    expect(saved.replaceDelay).toBe(60000);
    expect(saved.maximumDownloaders).toBe(2);
    expect(saved.autoplayCountdown).toBe(30);
    expect(byId('seekstepsize').value).toBe(0.1);
    expect(byId('minisize').value).toBe(100);
    expect(saved.singleClickAction).toBe(DefaultOptions.singleClickAction);
    expect(saved.miniPos).toBe(DefaultOptions.miniPos);
    // A choice the menu has stays.
    expect(saved.doubleClickAction).toBe('pip');
  });

  it('takes a file with a colour theme of an older version, and keeps none of it', async () => {
    for (const colorTheme of ['arctic', 'oled', 7]) {
      await importFile({colorTheme, seekStepSize: 3});
      const saved = optionWrites().at(-1).value;
      expect(saved.seekStepSize).toBe(3);
      expect(saved).not.toHaveProperty('colorTheme');
    }
  });

  it('keeps every number and choice that is within them as it is', async () => {
    const settings = {
      seekStepSize: 0.15,
      miniSize: 0.333,
      replaceDelay: 0,
      maximumDownloaders: 6,
      autoplayCountdown: 0,
      singleClickAction: 'nothing',
      miniPos: 'topleft',
      visChangeAction: 'playpause',
      // The player takes any ratio and any height, beyond the menus' (VideoTransformUtils, LevelManager).
      videoAspectRatio: '2:1',
      defaultQuality: '360p',
    };
    await importFile(settings);
    expect(optionWrites().at(-1).value).toMatchObject(settings);
  });
});

// "Reset this section" and the shortcuts' "Reset to Defaults" put back every value in one click: an undo beside the
// button takes it back, until the next change.
describe('a reset', () => {
  it('can be undone, and the focus goes to the undo and back', async () => {
    const mp4 = byId('playmp4urls');
    mp4.checked = !DefaultOptions.playMP4URLs;
    mp4.fire('change');
    await settle();
    const reset = mp4.closest('section').querySelector('.section-reset');
    expect(reset.hidden).toBe(false);

    reset.click();
    await settle();
    expect(optionWrites().at(-1).value.playMP4URLs).toBe(DefaultOptions.playMP4URLs);
    const undo = reset.nextElementSibling;
    expect(undo.classList.contains('reset-undo')).toBe(true);
    expect(undo.hidden).toBe(false);
    expect(doc.activeElement).toBe(undo);

    undo.click();
    await settle();
    expect(optionWrites().at(-1).value.playMP4URLs).toBe(!DefaultOptions.playMP4URLs);
    expect(mp4.checked).toBe(!DefaultOptions.playMP4URLs);
    expect(undo.hidden).toBe(true);
    expect(doc.activeElement).toBe(reset);
  });

  it('is withdrawn by the next change', async () => {
    const mp4 = byId('playmp4urls');
    const reset = mp4.closest('section').querySelector('.section-reset');
    reset.click();
    await settle();
    const undo = reset.nextElementSibling;
    expect(undo.hidden).toBe(false);

    mp4.checked = !mp4.checked;
    mp4.fire('change');
    await settle();
    expect(undo.hidden).toBe(true);
  });

  it('of the shortcuts can be undone, the seek step with them', async () => {
    const box = keybindBox('Mute');
    box.focus();
    box.fire('click');
    box.fire('keydown', {key: 'u', code: 'KeyU'});
    await settle();
    const resetAll = byId('resetdefault');
    resetAll.click();
    await settle();
    expect(optionWrites().at(-1).value.keybinds.Mute).toBe('KeyM');

    resetAll.nextElementSibling.click();
    await settle();
    expect(optionWrites().at(-1).value.keybinds.Mute).toBe('KeyU');
    expect(keybindBox('Mute').dataset.key).toBe('KeyU');
  });
});
