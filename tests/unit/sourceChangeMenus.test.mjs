import {beforeEach, describe, expect, it, vi} from 'vitest';
import {FakeDocument} from './helpers/fakeDom.mjs';

// A track drag ends on any mouseup (the subtitles menu stops it), and menus open at a source change
// show the new source's rows.

const doc = new FakeDocument('<html><body></body></html>');
vi.stubGlobal('document', doc);
vi.stubGlobal('window', {});

const el = () => doc.body.appendChild(doc.createElement('div'));
const dom = {
  playerContainer: el(),
  languageButton: el(),
  languageBanner: el(),
  languageMenu: el(),
  audioTracksBtn: el(),
  audioTracksBanner: el(),
  audioSourceList: el(),
  videoSource: el(),
  videoSourceBanner: el(),
  videoSourceList: el(),
};
globalThis.__sourceChangeMenusDom = dom;

vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: globalThis.__sourceChangeMenusDom}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({Localize: {getMessage: (key) => key}}));
vi.mock('../../chrome/player/utils/AlertPolyfill.mjs', () => ({AlertPolyfill: {}}));
vi.mock('../../chrome/player/modules/vtt.mjs', () => ({WebVTT: {}}));

const {SubtitleSyncer} = await import('../../chrome/player/ui/subtitles/SubtitleSyncer.mjs');
const {LanguageChanger} = await import('../../chrome/player/ui/menus/LanguageChanger.mjs');
const {AudioQualityChanger} = await import('../../chrome/player/ui/menus/AudioQualityChanger.mjs');
const {VideoQualityChanger} = await import('../../chrome/player/ui/menus/VideoQualityChanger.mjs');

beforeEach(() => {
  for (const target of [dom.playerContainer, doc]) {
    for (const type of Object.keys(target.listeners)) target.listeners[type].length = 0;
  }
});

describe('the subtitle syncer\'s track drag', () => {
  it('stops at a move with no button held, for a mouseup it never heard', () => {
    const syncer = new SubtitleSyncer({
      player: {getVideo: () => ({duration: 100})},
      interfaceController: {subtitlesManager: {renderSubtitles() {}}},
    });
    syncer.trackToSync = {shift: vi.fn()};
    syncer.showShift = () => {};
    syncer.redrawTrack = () => {};
    syncer.ui.timelineTrack.clientWidth = 100;
    syncer.ui.timelineTrack.fire('mousedown', {button: 0, clientX: 10});
    dom.playerContainer.fire('mousemove', {buttons: 1, clientX: 20});
    expect(syncer.trackToSync.shift).toHaveBeenCalledTimes(1);
    // Let go over the subtitles menu: the player heard no mouseup.
    dom.playerContainer.fire('mousemove', {buttons: 0, clientX: 30});
    dom.playerContainer.fire('mousemove', {buttons: 0, clientX: 40});
    expect(syncer.trackToSync.shift).toHaveBeenCalledTimes(1);
  });
});

/**
 * A player whose source has one video and one audio level.
 * @return {Object}
 */
function singleLevelClient() {
  const video = {id: 'v', language: 'en', bitrate: 1};
  const audio = {id: 'a', language: 'en', bitrate: 1, label: 'English'};
  return {
    getVideoLevels: () => new Map([['v', video]]),
    getAudioLevels: () => new Map([['a', audio]]),
    getCurrentAudioLevelID: () => 'a',
    getLevelManager: () => ({
      getCurrentVideoLevelID: () => 'v',
      getCurrentAudioLevelID: () => 'a',
      filterAudioLevelsByLanguage: (levels) => levels,
    }),
  };
}

describe('the language and audio menus, open when the source changes', () => {
  it('close the language menu, with its old rows, for a source with one language', () => {
    const menu = new LanguageChanger();
    dom.languageMenu.appendChild(doc.createElement('div'));
    menu.openUI();
    menu.updateLanguageTracks(singleLevelClient());
    expect(menu.isOpen()).toBe(false);
    expect(dom.languageMenu.children.length).toBe(0);
  });

  it('close the audio menu for a source with one track', () => {
    const menu = new AudioQualityChanger();
    menu.openUI();
    menu.updateQualityLevels(singleLevelClient());
    expect(menu.isOpen()).toBe(false);
  });
});

describe('the quality menu, open when the source changes', () => {
  it('closes, with its old rows, for a source with no qualities to pick', () => {
    const menu = new VideoQualityChanger();
    dom.videoSourceList.appendChild(doc.createElement('div'));
    menu.openUI();
    menu.updateQualityLevels({getMenuVideoLevels: () => new Map()});
    expect(menu.isOpen()).toBe(false);
    expect(dom.videoSourceList.children.length).toBe(0);
  });
});

describe('the language menu\'s rows', () => {
  it('name a track without a language "Unknown" to a screen reader, as on screen', () => {
    const client = singleLevelClient();
    const english = {id: 'a', language: 'en', bitrate: 1, label: 'English'};
    const unnamed = {id: 'b', bitrate: 1, label: 'Track 2'};
    client.getAudioLevels = () => new Map([['a', english], ['b', unnamed]]);
    const menu = new LanguageChanger();
    menu.updateLanguageTracks(client);
    const labels = [];
    const walk = (node) => {
      if (node.getAttribute?.('aria-label')) labels.push(node.getAttribute('aria-label'));
      for (const child of node.children || []) walk(child);
    };
    walk(dom.languageMenu);
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.join(' | ')).not.toContain('undefined');
  });
});

describe('the sound menu\'s added sounds', () => {
  // The tools' icons (WebUtils.createSVGIcon).
  doc.createElementNS ??= (namespace, tag) => Object.assign(doc.createElement(tag), {setAttributeNS() {}});
  /**
   * A loaded video with one track of its own, and sounds added from files.
   * @param {Array<Object>} sounds
   * @param {?string} [activeId]
   * @return {Object}
   */
  function clientWithSounds(sounds, activeId = null) {
    const client = singleLevelClient();
    client.player = {};
    client.addedSounds = {
      sounds,
      activeId,
      preparingId: null,
      active: () => sounds.find((sound) => sound.id === activeId) || null,
      activate: vi.fn(async () => true),
      remove: vi.fn(),
    };
    return client;
  }

  const sound = (id, playable = true) => ({
    id,
    playable,
    reason: playable ? null : 'player_audio_added_unplayable',
    codec: playable ? 'aac' : 'eac3',
    name: null,
    language: 'de',
    file: {name: `${id}.mkv`},
  });
  const rows = () => dom.audioSourceList.children;
  const text = (row) => row.children[0]?.textContent ?? row.textContent;

  it('shows the button for a video with one track, to add a sound to it', () => {
    const menu = new AudioQualityChanger();
    menu.updateQualityLevels(clientWithSounds([]));
    expect(dom.audioTracksBtn.classList.contains('hidden')).toBe(false);
    expect(rows().map(text)).toEqual(['English -  @0 kbps player_quality_current', 'player_audio_add_file']);
    const add = vi.fn();
    menu.on('addSoundFile', add);
    rows()[1].fire('click', {stopPropagation() {}});
    expect(add).toHaveBeenCalled();
  });

  it('lists the added sounds, plays one picked, and says why one cannot play', () => {
    const menu = new AudioQualityChanger();
    const client = clientWithSounds([sound('one'), sound('dolby', false)]);
    menu.updateQualityLevels(client);
    expect(rows().map(text)).toEqual([
      'English -  @0 kbps player_quality_current',
      'player_audio_added_header',
      'one.mkv - de (aac)',
      'dolby.mkv - de (Dolby Digital Plus (E-AC-3))',
      'player_audio_add_file',
    ]);
    rows()[2].fire('click', {stopPropagation() {}});
    expect(client.addedSounds.activate).toHaveBeenCalledWith('one');
    const refused = vi.fn();
    menu.on('soundRefused', refused);
    rows()[3].fire('click', {stopPropagation() {}});
    expect(refused).toHaveBeenCalledWith(client.addedSounds.sounds[1], 'Dolby Digital Plus (E-AC-3)');
    expect(client.addedSounds.activate).toHaveBeenCalledTimes(1);
  });

  it('marks the added sound playing, and brings the video\'s own back from its row', () => {
    const menu = new AudioQualityChanger();
    const client = clientWithSounds([sound('one')], 'one');
    menu.updateQualityLevels(client);
    expect(rows()[0].classList.contains('source_active')).toBe(false);
    expect(rows()[2].classList.contains('source_active')).toBe(true);
    const sync = vi.fn();
    menu.on('syncSound', sync);
    rows()[2].children.find((child) => child.classList.contains('audio_sync_tool')).fire('click', {stopPropagation() {}});
    expect(sync).toHaveBeenCalledWith('one');
    rows()[0].fire('click', {stopPropagation() {}});
    expect(client.addedSounds.activate).toHaveBeenCalledWith(null);
  });
});

describe('the sound menu\'s downloads', () => {
  doc.createElementNS ??= (namespace, tag) => Object.assign(doc.createElement(tag), {setAttributeNS() {}});

  it('saves a track of the video\'s own, and lists one Firefox cannot play only to save it', () => {
    const client = singleLevelClient();
    const english = client.getAudioLevels().get('a');
    const dolby = {id: 'b', language: 'en', bitrate: 1, label: 'English 5.1', audioCodec: 'ec-3'};
    client.player = {canSaveAudio: () => ({canSave: true})};
    client.addedSounds = {sounds: [], activeId: null, preparingId: null, active: () => null};
    client.interfaceController = {saveManager: {savableAudioLevels: () => new Map([['a', english], ['b', dolby]])}};
    const menu = new AudioQualityChanger();
    menu.updateQualityLevels(client);
    const rows = dom.audioSourceList.children;
    expect(rows.map((row) => row.children[0]?.textContent ?? row.textContent)).toEqual([
      'English -  @0 kbps player_quality_current',
      'English 5.1 - Dolby Digital Plus (E-AC-3)',
      'player_audio_add_file',
    ]);
    const saved = vi.fn();
    menu.on('saveTrack', saved);
    const download = (row) => row.children.find((child) => child.classList.contains('audio_download_tool'));
    download(rows[0]).fire('click', {stopPropagation() {}});
    download(rows[1]).fire('click', {stopPropagation() {}});
    expect(saved.mock.calls).toEqual([['a'], ['b']]);
    const refused = vi.fn();
    menu.on('trackRefused', refused);
    rows[1].fire('click', {stopPropagation() {}});
    expect(refused).toHaveBeenCalledWith('Dolby Digital Plus (E-AC-3)');
  });
});
