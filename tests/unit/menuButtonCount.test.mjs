import fs from 'node:fs';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {FakeDocument} from './helpers/fakeDom.mjs';

// The number on the quality, sound and language buttons: how many choices their menus list, from two on. One plays
// already, so it says nothing (subtitles are off until chosen: subtitlesButtonCount.test.mjs).

const doc = new FakeDocument('<html><body></body></html>');
vi.stubGlobal('document', doc);
vi.stubGlobal('window', {addEventListener() {}});
const el = () => doc.body.appendChild(doc.createElement('div'));
globalThis.__menuButtonDom = Object.fromEntries([
  'videoSource',
  'videoSourceBanner',
  'videoSourceList',
  'audioTracksBtn',
  'audioTracksBanner',
  'audioSourceList',
  'languageButton',
  'languageBanner',
  'languageMenu',
].map((name) => [name, el()]));
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: globalThis.__menuButtonDom}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({Localize: {getMessage: (key) => key, getLanguageMatchLevel: () => 1}}));

const {WebUtils} = await import('../../chrome/player/utils/WebUtils.mjs');
vi.spyOn(WebUtils, 'createSVGIcon').mockImplementation(() => doc.createElement('svg'));
const {VideoQualityChanger} = await import('../../chrome/player/ui/menus/VideoQualityChanger.mjs');
const {AudioQualityChanger} = await import('../../chrome/player/ui/menus/AudioQualityChanger.mjs');
const {LanguageChanger} = await import('../../chrome/player/ui/menus/LanguageChanger.mjs');
const dom = globalThis.__menuButtonDom;

const video = (id, height, fields = {}) => ({id, width: height * 16 / 9, height, bitrate: height * 1000, mimeType: 'video/mp4', language: 'und', ...fields});
const audio = (id, language, bitrate = 128000) => ({id, language, bitrate, mimeType: 'audio/mp4', audioCodec: 'mp4a.40.2', label: ''});

/** A client with these levels; the first of each plays. */
function client({videos = [video('v1', 1080)], audios = [], sounds = null}) {
  const byId = (levels) => new Map(levels.map((level) => [level.id, level]));
  const language = audios[0]?.language;
  return {
    player: {},
    videoWidth: 1920,
    videoHeight: 1080,
    addedSounds: sounds ? {sounds, active: () => false, activeId: null} : null,
    getMenuVideoLevels: () => byId(videos),
    getMenuVideoLevelID: () => videos[0]?.id,
    getVideoLevels: () => byId(videos),
    getAudioLevels: () => byId(audios),
    getCurrentAudioLevelID: () => audios[0]?.id,
    getLevelManager: () => ({
      filterVideoLevelsByLanguage: (levels) => levels,
      filterAudioLevelsByLanguage: (levels) => levels.filter((level) => level.language === language),
      getCurrentVideoLevelID: () => videos[0]?.id,
      getCurrentAudioLevelID: () => audios[0]?.id,
      pickVideoLevel: (levels) => levels[0],
    }),
    interfaceController: {saveManager: {savableAudioLevels: () => []}},
  };
}
const shown = (banner) => (dom[banner].style.display === 'none' ? null : dom[banner].textContent);

describe('the number on a menu\'s button', () => {
  let changers;
  beforeEach(() => {
    const make = (Class) => Object.assign(Object.create(Class.prototype), {
      isOpen: () => false,
      closeUI() {},
      emit() {},
      canSaveTrack: () => false,
      renderOutputs() {},
      renderAddedSounds() {},
    });
    changers = {video: make(VideoQualityChanger), audio: make(AudioQualityChanger), language: make(LanguageChanger)};
  });
  const update = (options) => {
    const c = client(options);
    changers.video.updateQualityLevels(c);
    changers.audio.updateQualityLevels(c);
    changers.language.updateLanguageTracks(c);
  };

  it('is the resolutions of the quality menu, versions of one counted once', () => {
    update({videos: [video('a', 1080), video('b', 720), video('c', 2160), video('d', 1080, {bitrate: 9e6})]});
    expect(shown('videoSourceBanner')).toBe('3');
    expect(dom.videoSource.title).toBe('player_qualitymenu_label (3)');
    expect(dom.videoSource.ariaLabel).toBe('player_qualitymenu_label (3)');
  });

  it('is not shown for one resolution, one sound and one language', () => {
    update({audios: [audio('a', 'de')]});
    expect([shown('videoSourceBanner'), shown('audioTracksBanner'), shown('languageBanner')]).toEqual([null, null, null]);
    expect(dom.videoSource.title).toBe('player_qualitymenu_label');
    expect(dom.audioTracksBtn.title).toBe('player_audiotracks_label');
  });

  it('is the languages of the language menu: German and English make 2', () => {
    update({audios: [audio('a', 'de'), audio('b', 'en')]});
    expect(shown('languageBanner')).toBe('2');
    // The sound menu lists the tracks of the language that plays.
    expect(shown('audioTracksBanner')).toBe(null);
  });

  it('is the tracks of the sound menu, with the added sounds Firefox can play', () => {
    update({audios: [audio('a', 'de'), audio('b', 'de', 256000)]});
    expect(shown('audioTracksBanner')).toBe('2');
    update({sounds: [{id: 1, playable: true}, {id: 2, playable: false}]});
    expect(shown('audioTracksBanner')).toBe('2');
    update({sounds: []});
    expect(shown('audioTracksBanner')).toBe(null);
  });

  it('goes with the next video that has no choice', () => {
    update({videos: [video('a', 1080), video('b', 720)], audios: [audio('a', 'de'), audio('b', 'en')]});
    expect([shown('videoSourceBanner'), shown('languageBanner')]).toEqual(['2', '2']);
    update({videos: []});
    expect([shown('videoSourceBanner'), shown('languageBanner')]).toEqual([null, null]);
    expect(dom.languageButton.title).toBe('player_languagemenu_label');
  });

  it('has its place on each of the buttons', () => {
    const html = fs.readFileSync(new URL('../../chrome/player/index.html', import.meta.url), 'utf8');
    expect(html.split('<div class="count_banner" style="display: none;"></div>')).toHaveLength(5);
  });
});
