import fs from 'node:fs';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {FakeDocument} from './helpers/fakeDom.mjs';

// The subtitles button shows how many tracks its menu lists, wherever they came from, and nothing without one. A text
// over the video said so before.

const doc = new FakeDocument('<html><body></body></html>');
vi.stubGlobal('document', doc);
vi.stubGlobal('window', {addEventListener() {}});
const el = () => doc.body.appendChild(doc.createElement('div'));
globalThis.__subtitlesButtonDom = {subtitles: el(), subtitlesBanner: el(), subtitlesMenu: el(), subtitlesList: el()};
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: globalThis.__subtitlesButtonDom}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({Localize: {getMessage: (key) => key, getLanguageMatchLevel: () => 1}}));
vi.mock('../../chrome/player/modules/vtt.mjs', () => ({WebVTT: {}}));
// It imports coloris.mjs, which the build generates: not there when CI runs the unit tests.
vi.mock('../../chrome/player/ui/subtitles/SubtitlesSettingsManager.mjs', () => ({SubtitlesSettingsManager: class {}, SubtitlesSettingsManagerEvents: {}}));
vi.mock('../../chrome/player/ui/subtitles/OpenSubtitlesSearch.mjs', () => ({OpenSubtitlesSearch: class {}, OpenSubtitlesSearchEvents: {}}));
vi.mock('../../chrome/player/ui/subtitles/SubtitleSyncer.mjs', () => ({SubtitleSyncer: class {}}));

const {WebUtils} = await import('../../chrome/player/utils/WebUtils.mjs');
vi.spyOn(WebUtils, 'createSVGIcon').mockImplementation(() => doc.createElement('svg'));
const {SubtitlesManager} = await import('../../chrome/player/ui/subtitles/SubtitlesManager.mjs');
const {SubtitleTrack} = await import('../../chrome/player/SubtitleTrack.mjs');

const dom = globalThis.__subtitlesButtonDom;

/**
 * @param {string} label
 * @param {string} text - Its one cue's: two tracks with the same cues are one (SubtitleTrack.equals).
 * @return {InstanceType<typeof SubtitleTrack>}
 */
function track(label, text) {
  return Object.assign(new SubtitleTrack(label, 'en'), {cues: [{startTime: 0, endTime: 1, text}]});
}

describe('the number on the subtitles button', () => {
  /** @type {InstanceType<typeof SubtitlesManager>} */
  let manager;
  const shown = () => (dom.subtitlesBanner.style.display === 'none' ? null : dom.subtitlesBanner.textContent);

  beforeEach(() => {
    dom.subtitlesList.replaceChildren();
    dom.subtitlesMenu.style.display = 'none';
    dom.subtitlesBanner.style.display = 'none';
    manager = Object.assign(Object.create(SubtitlesManager.prototype), {
      client: {options: {autoEnableBestSubtitles: true}, interfaceController: {showControlBar() {}, queueControlsHide() {}}},
      tracks: [],
      activeTracks: [],
      subtitleTrackListElements: [],
      subtitleDownloadController: new AbortController(),
      openSubtitlesSearch: {dropPendingDownloads() {}},
      settingsManager: {closeUI() {}, getSettings: () => ({defaultLanguage: 'en'})},
      subtitleSyncer: {stop() {}, toggleTrack() {}},
      renderSubtitles() {},
      emit() {},
    });
  });

  it('counts the page\'s tracks and the user\'s own alike, on or off, and the same one once', () => {
    manager.loadTrackAndActivateBest(track('English', 'Hello'), true);
    expect(shown()).toBe('1');
    expect(manager.activeTracks).toHaveLength(1);
    // A file, a link, OpenSubtitles: listed and turned on.
    manager.onSubtitleTrackDownloaded(track('own.srt', 'Own'));
    expect(shown()).toBe('2');
    manager.addTrack(track('own again.srt', 'Own'));
    expect(shown()).toBe('2');
    manager.toggleSubtitles();
    expect(manager.activeTracks).toHaveLength(0);
    expect(shown()).toBe('2');
  });

  it('goes down with a removed track, and away with the last one or a cleared list', () => {
    manager.addTrack(track('One', '1'));
    manager.addTrack(track('Two', '2'));
    manager.removeTrack(manager.tracks[0]);
    expect(shown()).toBe('1');
    manager.removeTrack(manager.tracks[0]);
    expect(shown()).toBeNull();
    manager.addTrack(track('Three', '3'));
    manager.clearTracks();
    expect(shown()).toBeNull();
  });

  it('is in the button\'s label too, the menu open or closed', () => {
    const labels = () => [dom.subtitles.ariaLabel, dom.subtitles.title];
    manager.addTrack(track('One', '1'));
    expect(labels()).toEqual(Array(2).fill('player_subtitlesmenu_open_label (1)'));
    manager.openUI();
    expect(labels()).toEqual(Array(2).fill('player_subtitlesmenu_close_label (1)'));
    manager.addTrack(track('Two', '2'));
    expect(labels()).toEqual(Array(2).fill('player_subtitlesmenu_close_label (2)'));
    manager.clearTracks();
    manager.closeUI();
    expect(labels()).toEqual(Array(2).fill('player_subtitlesmenu_open_label'));
  });

  it('has its place in the page, hidden until a track is listed', () => {
    const html = fs.readFileSync(new URL('../../chrome/player/index.html', import.meta.url), 'utf8');
    const button = new FakeDocument(html).querySelector('.fluid_button_subtitles');
    expect(button.querySelector('.count_banner').style.display).toBe('none');
  });
});
