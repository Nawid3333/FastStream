import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// A file whose sound is in no codec Firefox plays (Dolby AC-3/E-AC-3, DTS): MP4Player plays the picture
// without it and says so (DefaultPlayerEvents.AUDIO_UNPLAYABLE); the status line names the codec and mpv.
// Before, it made an audio SourceBuffer of that codec, which threw "Codec not supported".

// The status line's elements are the player page's; none here.
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {}}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({
  Localize: {getMessage: (key, substitutions = []) => [key, ...substitutions].join('|')},
}));

const {default: MP4Player} = await import('../../chrome/player/players/mp4/MP4Player.mjs');
const {DefaultPlayerEvents} = await import('../../chrome/player/enums/DefaultPlayerEvents.mjs');
const {StatusTypes} = await import('../../chrome/player/ui/StatusManager.mjs');
const {EnvUtils} = await import('../../chrome/player/utils/EnvUtils.mjs');
const {codecName, showUnplayableAudio, unplayableAudioMessage} = await import('../../chrome/player/ui/UnplayableAudio.mjs');
const {UnplayableAudioError} = await import('../../chrome/player/players/AudioCodecSupport.mjs');

const originalMediaSource = globalThis.MediaSource;
const VIDEO = {id: 1, codec: 'hev1.2.4.L150.90', language: 'und'};
const EAC3 = {id: 2, codec: 'ec-3', language: 'eng', bitrate: 960000, name: 'SoundHandler'};
const AC3 = {id: 3, codec: 'ac-3', language: 'deu', bitrate: 640000, name: 'SoundHandler'};
const AAC = {id: 4, codec: 'mp4a.40.2', language: 'eng', bitrate: 128000, name: 'SoundHandler'};

beforeEach(() => {
  // Firefox on Windows: no Dolby decoder.
  globalThis.MediaSource = {isTypeSupported: (type) => !/"(ac-3|ec-3)"/.test(type)};
});

afterEach(() => {
  globalThis.MediaSource = originalMediaSource;
  vi.restoreAllMocks();
});

/**
 * A player that read a file with these tracks: real track handling, the rest stood in for.
 * @param {Array<Object>} videoTracks
 * @param {Array<Object>} audioTracks
 * @return {Object}
 */
function playerOf(videoTracks, audioTracks) {
  const player = Object.create(MP4Player.prototype);
  const traks = [...videoTracks, ...audioTracks].map((track) => ({tkhd: {track_id: track.id, flags: 1}, samples: []}));
  Object.assign(player, {
    isPreview: false,
    isAudioOnly: false,
    pendingSeek: null,
    previewSeek: null,
    fileLength: 0,
    running: true,
    currentVideoTrack: 0,
    currentAudioTrack: 0,
    videoTracks: [],
    audioTracks: [],
    video: {currentTime: 0},
    mp4box: {moov: {traks}},
    client: {getLevelManager: () => ({getCurrentAudioLevelID: () => null, filterAudioLevelsByLanguage: (levels) => levels})},
    mediaSource: {addSourceBuffer: vi.fn(() => Object.assign(new EventTarget(), {updating: false, appendBuffer: vi.fn()}))},
    emit: vi.fn(),
  });
  for (const step of ['estimateTotalSizeFromMetadats', 'setFragmentTimes', 'updateDuration', 'setupHLS', 'load']) {
    player[step] = vi.fn();
  }
  player.onMetadataParsed({videoTracks, audioTracks, isFragmented: false});
  return player;
}

const emitted = (player, event) => player.emit.mock.calls.filter(([name]) => name === event).map(([, value]) => value);

describe('MP4Player with sound Firefox cannot play', () => {
  it('plays the picture without the sound and says which codec it is', () => {
    const player = playerOf([VIDEO], [EAC3]);
    expect(player.currentAudioTrack).toBeNull();
    expect(emitted(player, DefaultPlayerEvents.AUDIO_UNPLAYABLE)).toEqual([['ec-3']]);
    expect(emitted(player, DefaultPlayerEvents.ERROR)).toEqual([]);
    expect(player.load).toHaveBeenCalled();
    player.makeSourceBuffers();
    expect(player.mediaSource.addSourceBuffer.mock.calls.map(([type]) => type))
        .toEqual(['video/mp4; codecs="hev1.2.4.L150.90"']);
    expect(player.getAudioLevels().size).toBe(0);
  });

  it('plays a track it can play when the file has one, and says nothing', () => {
    const player = playerOf([VIDEO], [EAC3, AAC]);
    expect(player.currentAudioTrack).toBe(1);
    expect(emitted(player, DefaultPlayerEvents.AUDIO_UNPLAYABLE)).toEqual([]);
  });

  it('offers every track to save, those it cannot play too: the save copies them as they are', () => {
    const levels = (map) => [...map.values()].map((level) => [level.id, level.audioCodec, level.language]);
    const player = playerOf([VIDEO], [EAC3, AC3, AAC]);
    expect(levels(player.getAudioLevels())).toEqual([['1:2', 'mp4a.40.2', 'eng']]);
    expect(levels(player.getSavableAudioLevels())).toEqual([['1:0', 'ec-3', 'eng'], ['1:1', 'ac-3', 'deu'], ['1:2', 'mp4a.40.2', 'eng']]);
    // Nothing plays: still all of them.
    expect(levels(playerOf([VIDEO], [AC3]).getSavableAudioLevels())).toEqual([['1:0', 'ac-3', 'deu']]);
  });

  it('plays a file without sound as before, and says nothing', () => {
    const player = playerOf([VIDEO], []);
    expect(player.currentAudioTrack).toBe(0);
    expect(emitted(player, DefaultPlayerEvents.AUDIO_UNPLAYABLE)).toEqual([]);
  });

  it('fails a file of such sound alone: nothing in it plays', () => {
    const player = playerOf([], [AC3, EAC3]);
    const [failure] = emitted(player, DefaultPlayerEvents.ERROR);
    expect(failure).toBeInstanceOf(UnplayableAudioError);
    expect(failure.codecs).toEqual(['ac-3', 'ec-3']);
    expect(player.load).not.toHaveBeenCalled();
    expect(player.running).toBe(false);
  });
});

describe('the status line for sound Firefox cannot play', () => {
  it('names the codec as people know it', () => {
    expect(codecName('ec-3')).toBe('Dolby Digital Plus (E-AC-3)');
    expect(codecName('ac-3')).toBe('Dolby Digital (AC-3)');
    expect(codecName('dtsl')).toBe('DTS-HD Master Audio');
    expect(codecName('mp4a.40.2')).toBe('mp4a');
  });

  it('points to mpv: a click opens it there in MPV mode, the setting otherwise, nothing on Android', () => {
    expect(unplayableAudioMessage({isAndroid: false, isExtension: true, mpvMode: true}))
        .toEqual({key: 'player_audio_unplayable_mpv', mpv: true});
    expect(unplayableAudioMessage({isAndroid: false, isExtension: true, mpvMode: false}))
        .toEqual({key: 'player_audio_unplayable_mpv_off', mpv: false});
    expect(unplayableAudioMessage({isAndroid: true, isExtension: true, mpvMode: true}))
        .toEqual({key: 'player_audio_unplayable', mpv: false});
    expect(unplayableAudioMessage({isAndroid: false, isExtension: false, mpvMode: true}))
        .toEqual({key: 'player_audio_unplayable', mpv: false});
  });

  it('shows the warning, and a click on it opens the video in mpv', () => {
    vi.spyOn(EnvUtils, 'isExtension').mockReturnValue(true);
    vi.spyOn(EnvUtils, 'isAndroid').mockReturnValue(false);
    const openInMpv = vi.fn(() => Promise.resolve());
    const setStatusMessage = vi.fn();
    showUnplayableAudio({options: {mpvMode: true}, interfaceController: {setStatusMessage, saveManager: {openInMpv}}},
        ['ec-3', 'ec-3', 'ac-3']);
    const [[key, message, type, expiry, onClick]] = setStatusMessage.mock.calls;
    expect([key, message, type, expiry]).toEqual([
      StatusTypes.AUDIO_UNPLAYABLE,
      'player_audio_unplayable_mpv|Dolby Digital Plus (E-AC-3), Dolby Digital (AC-3)',
      'warning',
      30000,
    ]);
    onClick();
    expect(openInMpv).toHaveBeenCalledOnce();
  });
});
