import {beforeEach, describe, expect, it, vi} from 'vitest';
import {FakeDocument, loadPage} from './helpers/fakeDom.mjs';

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
const {AlertPolyfill} = await import('../../chrome/player/utils/AlertPolyfill.mjs');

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

  describe('with a track of a long list, listed without its text', () => {
    const unread = (readText) => Object.assign(new SubtitleTrack('Suomi', 'fi'), {source: 'https://api.example/7', readText});

    it('reads it when it is switched on, by the menu or the key, and not before', async () => {
      const readText = vi.fn(async () => 'text');
      const one = unread(readText);
      one.loadText = () => one.cues.push({startTime: 0, endTime: 1, text: 'Hei'});
      manager.addTrack(track('English', 'Hello'));
      manager.addTrack(one);
      expect(shown()).toBe('2');
      expect(readText).not.toHaveBeenCalled();
      manager.cycleSubtitles();
      manager.cycleSubtitles();
      expect(manager.activeTracks).toEqual([one]);
      await vi.waitFor(() => expect(one.readText).toBe(null));
      manager.updateTrackList();
      expect(readText).toHaveBeenCalledTimes(1);
      expect(one.cues).toHaveLength(1);
    });

    it('says when it cannot be read, and switches it off', async () => {
      const toast = vi.spyOn(AlertPolyfill, 'toast').mockResolvedValue({});
      const one = unread(async () => {
        throw new Error('Bad status code: 403');
      });
      manager.addTrack(one);
      manager.activateTrack(one);
      await vi.waitFor(() => expect(manager.activeTracks).toEqual([]));
      expect(toast.mock.calls).toEqual([['error', 'player_subtitles_addtrack_error', 'Bad status code: 403']]);
      expect(manager.tracks).toEqual([one]);
    });

    it('takes the text that comes with a later look at the page', () => {
      const one = unread(async () => '');
      manager.addTrack(one);
      // Moved by the user meanwhile.
      one.shift(0.4);
      const read = Object.assign(track('Suomi', 'Hei'), {source: one.source});
      expect(manager.addTrack(read)).toBe(one);
      expect(one.cues).toMatchObject([{startTime: 0.4, endTime: 1.4, text: 'Hei'}]);
      expect(one.shiftTotal).toBe(0.4);
      expect(one.readText).toBe(null);
      expect(shown()).toBe('1');
    });

    it('may be shown by itself once its text came that way', () => {
      const one = Object.assign(unread(async () => ''), {language: 'en'});
      manager.addTrack(one);
      expect(manager.loadTrackAndActivateBest(Object.assign(track('English', 'Hello'), {source: one.source}), true)).toBe(one);
      expect(manager.activeTracks).toEqual([one]);
    });

    it('is saved under its own name, and not synced, when the list changed while it was read', async () => {
      vi.spyOn(AlertPolyfill, 'toast').mockResolvedValue({});
      const asked = vi.spyOn(AlertPolyfill, 'prompt').mockResolvedValue(null);
      const synced = vi.spyOn(manager.subtitleSyncer, 'toggleTrack');
      let answer;
      const one = unread(() => new Promise((resolve) => answer = resolve));
      one.loadText = () => one.cues.push({startTime: 0, endTime: 1, text: 'Hei'});
      manager.addTrack(one);
      const row = dom.subtitlesList.children[0];
      for (const tool of ['.subtitle-download-tool', '.subtitle-resync-tool']) row.querySelector(tool)?.click();
      manager.tracks = [track('English', 'Hello')];
      manager.updateTrackList();
      answer('text');
      await vi.waitFor(() => expect(asked).toHaveBeenCalled());
      expect(asked.mock.calls[0][1]).toContain('Suomi');
      expect(synced).not.toHaveBeenCalled();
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
    const button = loadPage('chrome/player/index.html').querySelector('.fluid_button_subtitles');
    expect(button.querySelector('.count_banner').style.display).toBe('none');
  });
});
