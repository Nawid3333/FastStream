import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// SaveManager.saveVideo: the blob: URL a finished save hands the download, and the stream a
// streamed save writes to, when the save does not get that far. The player, the dialogs and
// the page around it are stand-ins; Utils.revokeWhenDownloaded is the real one.

vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({
  DOMElements: {saveNotifBanner: {style: {}}, download: {classList: {toggle: vi.fn()}}, mpv: {}, mpvContentBanner: {style: {}}},
}));
vi.mock('../../chrome/player/utils/AlertPolyfill.mjs', () => ({
  AlertPolyfill: {
    prompt: async (message, suggested) => suggested,
    alert: async () => {},
    // Yes to saving what was downloaded so far, no to an archive after a failure.
    confirm: async (message) => message === 'player_savevideo_partial_confirm',
  },
}));
vi.mock('../../chrome/player/modules/vtt.mjs', () => ({WebVTT: {}}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({Localize: {getMessage: (key) => key}}));
vi.mock('../../chrome/player/modules/StreamSaver.mjs', () => ({
  streamSaver: {createWriteStream: vi.fn()},
}));
vi.mock('../../chrome/player/utils/Utils.mjs', async (importOriginal) => {
  const {Utils} = await importOriginal();
  Utils.downloadURL = vi.fn(async () => 7);
  return {Utils};
});

const {SaveManager} = await import('../../chrome/player/ui/SaveManager.mjs');
const {streamSaver} = await import('../../chrome/player/modules/StreamSaver.mjs');
const {AlertPolyfill} = await import('../../chrome/player/utils/AlertPolyfill.mjs');

/**
 * A client whose player saves what the test says.
 * @param {Object} player canSave() and saveVideo() of the player
 * @return {Object}
 */
function makeClient(player) {
  return {
    player,
    mediaInfo: {name: 'clip'},
    interfaceController: {setStatusMessage() {}},
  };
}

let created;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  created = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    created.push(`blob:save-${created.length + 1}`);
    return created.at(-1);
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SaveManager: the URL of a finished save', () => {
  // Saved from what was downloaded so far (alt-click): not complete, so every save makes a
  // file of its own.
  const partialPlayer = {
    canSave: () => ({canSave: true, isComplete: false, canStream: false}),
    saveVideo: async () => ({blob: new Blob(['video'])}),
  };

  it('revokes a URL a later save replaces, once its download is over', async () => {
    // A sweep 10 s after each save revoked the URL only if it had been replaced by then;
    // a save made later replaced it for good and nothing revoked it.
    const manager = new SaveManager(makeClient(partialPlayer));
    await manager.saveVideo({altKey: true});
    await vi.advanceTimersByTimeAsync(20000);
    await manager.saveVideo({altKey: true});
    expect(created).toEqual(['blob:save-1', 'blob:save-2']);

    // revokeWhenDownloaded keeps a URL a minute when it cannot follow the download.
    await vi.advanceTimersByTimeAsync(60000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:save-1');
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:save-2');
  });

  it('keeps the current URL until the source changes, then revokes it once its download is over', async () => {
    const manager = new SaveManager(makeClient(partialPlayer));
    await manager.saveVideo({altKey: true});
    await vi.advanceTimersByTimeAsync(120000);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    manager.reset();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:save-1');
  });

  it('lets go of the file\'s blob store only once the URL is dropped and its download is over', async () => {
    // A merged save's file reads from the converter's blob store (an OPFS session). The
    // converter closed it two minutes after the save; a closed session is deleted by the
    // next player or save that starts, so a longer download, or the same complete file
    // saved again (its URL is reused), lost it.
    const release = vi.fn();
    const player = {
      canSave: () => ({canSave: true, isComplete: true, canStream: false}),
      saveVideo: async () => ({blob: new Blob(['video']), release}),
    };
    const manager = new SaveManager(makeClient(player));
    await manager.saveVideo({});
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await manager.saveVideo({});
    expect(release).not.toHaveBeenCalled();

    manager.reset();
    await vi.advanceTimersByTimeAsync(59000);
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:save-1');
    expect(release).toHaveBeenCalledTimes(1);
    // Waited a minute without knowing: its files on disk stay for the next prune.
    expect(release).toHaveBeenCalledWith(false);
  });

  it('reuses the URL of a complete save', async () => {
    const player = {
      canSave: () => ({canSave: true, isComplete: true, canStream: false}),
      saveVideo: vi.fn(async () => ({blob: new Blob(['video'])})),
    };
    const manager = new SaveManager(makeClient(player));
    await manager.saveVideo({});
    await manager.saveVideo({});

    expect(player.saveVideo).toHaveBeenCalledTimes(1);
    expect(created).toEqual(['blob:save-1']);
    await vi.advanceTimersByTimeAsync(120000);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('lets go of a URL two downloads read from only once both are over', async () => {
    // A complete video saved again downloads the same URL again. Only the newest download
    // was followed: its end revoked the URL and closed the blob store under the first one,
    // still running (paused in the downloads panel).
    const states = new Map([[1, 'in_progress'], [2, 'in_progress']]);
    const listeners = [];
    vi.stubGlobal('chrome', {downloads: {
      onChanged: {addListener: (fn) => listeners.push(fn), removeListener: () => {}},
      search: async ({id}) => [{id, state: states.get(id)}],
    }});
    const end = (id) => {
      states.set(id, 'complete');
      listeners.slice().forEach((fn) => fn({id, state: {current: 'complete'}}));
    };
    const {Utils} = await import('../../chrome/player/utils/Utils.mjs');
    Utils.downloadURL.mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    const release = vi.fn();
    const player = {
      canSave: () => ({canSave: true, isComplete: true, canStream: false}),
      saveVideo: async () => ({blob: new Blob(['video']), release}),
    };
    const manager = new SaveManager(makeClient(player));
    await manager.saveVideo({});
    await manager.saveVideo({});
    expect(created).toEqual(['blob:save-1']);
    manager.reset();

    end(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    end(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:save-1');
    expect(release).toHaveBeenCalledTimes(1);
    // Firefox said both are over: its files on disk go too.
    expect(release).toHaveBeenCalledWith(true);
    vi.unstubAllGlobals();
  });

  // Saved again after another quality or audio track was picked, it was the previous one's
  // file under the new name.
  it('makes the file again once the quality has changed', async () => {
    let level = '1080p';
    const player = {
      canSave: () => ({canSave: true, isComplete: true, canStream: false}),
      saveVideo: vi.fn(async () => ({blob: new Blob([level])})),
      getCurrentVideoLevelID: () => level,
      getCurrentAudioLevelID: () => 'en',
    };
    const manager = new SaveManager(makeClient(player));
    await manager.saveVideo({});
    level = '720p';
    await manager.saveVideo({});
    expect(player.saveVideo).toHaveBeenCalledTimes(2);
  });

  // A second click while the first still asked for the file name started a second save.
  it('starts one save for two clicks while the name is asked', async () => {
    let answer;
    vi.spyOn(AlertPolyfill, 'prompt').mockImplementation(() => new Promise((resolve) => {
      answer = resolve;
    }));
    const player = {
      canSave: () => ({canSave: true, isComplete: true, canStream: true}),
      saveVideo: vi.fn(async () => ({blob: null})),
    };
    streamSaver.createWriteStream.mockReturnValue({abort: async () => {}});
    const manager = new SaveManager(makeClient(player));
    const first = manager.saveVideo({});
    await vi.advanceTimersByTimeAsync(0);
    await manager.saveVideo({});
    answer('clip');
    await first;
    expect(player.saveVideo).toHaveBeenCalledTimes(1);
  });

  it('keeps the file a finished save names while a second click comes', async () => {
    // The name is asked once the file is made: a second save then revoked the first's file.
    let answer;
    vi.spyOn(AlertPolyfill, 'prompt').mockImplementation(() => new Promise((resolve) => {
      answer = resolve;
    }));
    const player = {
      canSave: () => ({canSave: true, isComplete: false, canStream: false}),
      saveVideo: vi.fn(async () => ({blob: new Blob(['x'])})),
    };
    const manager = new SaveManager(makeClient(player));
    const first = manager.saveVideo({});
    await vi.advanceTimersByTimeAsync(0);
    await manager.saveVideo({});
    answer('clip');
    await first;
    expect(player.saveVideo).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('saves nothing for an answer that comes after the next video did', async () => {
    const first = {canSave: () => ({canSave: true, isComplete: false, canStream: false}), saveVideo: vi.fn()};
    const client = makeClient(first);
    vi.spyOn(AlertPolyfill, 'confirm').mockImplementation(async () => {
      client.player = {canSave: first.canSave, saveVideo: vi.fn()};
      return true;
    });
    await new SaveManager(client).saveVideo({altKey: true});
    expect(first.saveVideo).not.toHaveBeenCalled();
    expect(client.player.saveVideo).not.toHaveBeenCalled();
  });
});

describe('SaveManager: a streamed save that fails', () => {
  it('ends the stream when the player failed before writing to it', async () => {
    // A direct download whose server answered 404 throws before it takes a writer.
    const stream = {abort: vi.fn(async () => {})};
    streamSaver.createWriteStream.mockReturnValue(stream);
    const player = {
      canSave: () => ({canSave: true, isComplete: true, canStream: true, extension: 'webm'}),
      saveVideo: async () => {
        throw new Error('Bad status code: 404');
      },
    };
    const manager = new SaveManager(makeClient(player));
    await manager.saveVideo({});

    expect(stream.abort).toHaveBeenCalledTimes(1);
    expect(manager.makingDownload).toBe(false);
  });

  it('offers the archive with a button that names it', async () => {
    streamSaver.createWriteStream.mockReturnValue({abort: vi.fn(async () => {})});
    const confirm = vi.spyOn(AlertPolyfill, 'confirm');
    const player = {
      canSave: () => ({canSave: true, isComplete: true, canStream: true}),
      saveVideo: async () => {
        throw new Error('Bad status code: 404');
      },
    };
    await new SaveManager(makeClient(player)).saveVideo({});
    expect(confirm).toHaveBeenCalledWith('player_savevideo_failed_ask_archive', 'error', 'player_savevideo_archive_button');
  });
});

describe('SaveManager: a file whose length is not known yet', () => {
  it('saves what is loaded, after asking, rather than a whole file it does not have', async () => {
    streamSaver.createWriteStream.mockReturnValue({abort: vi.fn(async () => {})});
    const confirm = vi.spyOn(AlertPolyfill, 'confirm');
    const saveVideo = vi.fn(async () => ({extension: 'mp4', blob: null}));
    const player = {
      canSave: () => ({canSave: true, isComplete: false, canStream: true, onlyLoaded: true}),
      saveVideo,
    };
    await new SaveManager(makeClient(player)).saveVideo({});
    expect(confirm).toHaveBeenCalledWith('player_savevideo_partial_confirm', 'warning', 'player_savevideo_partial_confirm_button');
    expect(saveVideo.mock.calls[0][0].partialSave).toBe(true);
  });
});

// An older helper still plays the stream and lacks only newer features: no warning for it.
describe('SaveManager.openInMpv', () => {
  afterEach(() => {
    delete globalThis.chrome;
  });

  it('says "sent" for a stream that went to an outdated helper too, and pauses the page', async () => {
    for (const answer of [{ok: true}, {ok: true, hostOutdated: true}]) {
      const statuses = [];
      const client = {
        ...makeClient({}),
        source: {url: 'https://cdn.test/a.m3u8', headers: {}},
        currentTime: 0,
        options: {mpvPausePage: true},
        pause: vi.fn(async () => {}),
        interfaceController: {
          setStatusMessage: (key, message, type) => statuses.push({message, type}),
          subtitlesManager: {activeTracks: []},
        },
      };
      globalThis.chrome = {runtime: {lastError: undefined, sendMessage: (message, callback) => callback(answer)}};
      await new SaveManager(client).openInMpv();
      expect(statuses.at(-1)).toEqual({message: 'player_mpv_sent', type: 'info'});
      expect(client.pause).toHaveBeenCalledTimes(1);
    }
  });

  it('pauses the player while mpv asks, as the page is paused', async () => {
    for (const mpvPausePage of [true, false]) {
      const client = {...makeClient({}), options: {mpvPausePage}, pause: vi.fn(async () => {})};
      new SaveManager(client).whileMpvAsks();
      expect(client.pause).toHaveBeenCalledTimes(mpvPausePage ? 1 : 0);
    }
  });

  it('says "not sent" with no error when it was declined in mpv, and starts nothing again', async () => {
    const statuses = [];
    const client = {
      ...makeClient({}),
      source: {url: 'https://cdn.test/a.m3u8', headers: {}},
      currentTime: 0,
      options: {mpvPausePage: true},
      pause: vi.fn(async () => {}),
      interfaceController: {
        setStatusMessage: (key, message, type) => statuses.push({message, type}),
        subtitlesManager: {activeTracks: []},
      },
    };
    globalThis.chrome = {runtime: {
      lastError: undefined,
      sendMessage: (message, callback) => callback({ok: false, declined: true}),
    }};
    await new SaveManager(client).openInMpv();
    expect(statuses.at(-1)).toEqual({message: 'player_mpv_declined', type: 'info'});
    expect(client.pause).not.toHaveBeenCalled();
  });

  it('sends the stream once for a second click while the first is on its way', async () => {
    const callbacks = [];
    globalThis.chrome = {runtime: {lastError: undefined, sendMessage: (message, callback) => callbacks.push(callback)}};
    const client = {
      ...makeClient({}),
      source: {url: 'https://cdn.test/a.m3u8', headers: {}},
      currentTime: 0,
      options: {},
      interfaceController: {setStatusMessage() {}, subtitlesManager: {activeTracks: []}},
    };
    const manager = new SaveManager(client);
    await manager.openInMpv();
    await manager.openInMpv();
    expect(callbacks).toHaveLength(1);
    callbacks[0]({ok: true});
    await manager.openInMpv();
    expect(callbacks).toHaveLength(2);
  });

  it('leaves the button to the newer press when the one before it is answered late', async () => {
    vi.useFakeTimers();
    try {
      const callbacks = [];
      const statuses = [];
      globalThis.chrome = {runtime: {lastError: undefined, sendMessage: (message, callback) => callbacks.push(callback)}};
      const client = {
        ...makeClient({}),
        source: {url: 'https://cdn.test/a.m3u8', headers: {}},
        currentTime: 0,
        options: {},
        interfaceController: {setStatusMessage: (key, message) => statuses.push(message), subtitlesManager: {activeTracks: []}},
      };
      const manager = new SaveManager(client);
      await manager.openInMpv();
      vi.advanceTimersByTime(30000);
      await manager.openInMpv();
      expect(callbacks).toHaveLength(2);
      // The background asks about the newer one in its place, or answers the first one only now.
      for (const answer of [{ok: false, dropped: true}, {ok: false, declined: true}, {ok: false, error: 'busy'}, {ok: true}]) {
        callbacks[0](answer);
        expect(statuses.at(-1)).toBe('player_mpv_sending');
      }
      await manager.openInMpv();
      expect(callbacks).toHaveLength(2);
      callbacks[1]({ok: true});
      expect(statuses.at(-1)).toBe('player_mpv_sent');
      await manager.openInMpv();
      expect(callbacks).toHaveLength(3);
      // Another tab's player sent the same video again: this one has no newer request, and waits for nothing.
      callbacks[2]({ok: false, dropped: true});
      expect(statuses.at(-1)).toBe(null);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends again after a send that threw, or got no answer for a while', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let sent = 0;
      let throws = true;
      globalThis.chrome = {runtime: {lastError: undefined, sendMessage: () => {
        sent++;
        if (throws) throw new Error('Extension context invalidated.');
      }}};
      const statuses = [];
      const client = {
        ...makeClient({}),
        source: {url: 'https://cdn.test/a.m3u8', headers: {}},
        currentTime: 0,
        options: {},
        interfaceController: {setStatusMessage: (key, message) => statuses.push(message), subtitlesManager: {activeTracks: []}},
      };
      const manager = new SaveManager(client);
      await manager.openInMpv();
      expect(statuses.at(-1)).toBe('player_mpv_fail');
      throws = false;
      await manager.openInMpv();
      expect(sent).toBe(2);
      await manager.openInMpv();
      expect(sent).toBe(2);
      // Not within the waits before a send and mpv's 2 + 17 s question to a window that plays.
      vi.advanceTimersByTime(29999);
      await manager.openInMpv();
      expect(sent).toBe(2);
      vi.advanceTimersByTime(1);
      await manager.openInMpv();
      expect(sent).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SaveManager.saveVideo: the answer to its download', () => {
  // "Save complete" is shown before the file is handed to Firefox; cancelling Firefox's
  // Save As left it standing, as if the video had been saved.
  /**
   * Saves a complete video whose download is answered with the given value.
   * @param {*} answer - What Utils.downloadURL resolves with.
   * @return {Promise<Array<*>>} The last status message set.
   */
  async function saveAnswered(answer) {
    const {Utils} = await import('../../chrome/player/utils/Utils.mjs');
    Utils.downloadURL.mockResolvedValueOnce(answer);
    const messages = [];
    const client = makeClient({
      canSave: () => ({canSave: true, isComplete: true, canStream: false}),
      saveVideo: async () => ({blob: new Blob(['video'])}),
    });
    client.interfaceController.setStatusMessage = (...args) => messages.push(args);
    await new SaveManager(client).saveVideo({});
    return messages.at(-1);
  }

  it('says the save was cancelled when the user cancels Firefox\'s Save As', async () => {
    expect(await saveAnswered(false)).toEqual(['save-video', 'player_savevideo_cancelled', 'info', 2000]);
  });

  it('says it failed when Firefox refuses the download, and leaves "complete" when it starts', async () => {
    const {DOMElements} = await import('../../chrome/player/ui/DOMElements.mjs');
    expect(await saveAnswered(null)).toEqual(['save-video', 'player_savevideo_fail', 'error', 4000]);
    // The button stays red, with its "!", until the next save.
    expect(DOMElements.download.classList.toggle).toHaveBeenLastCalledWith('failed', true);
    expect(await saveAnswered(7)).toEqual(['save-video', 'player_savevideo_complete', 'info', 2000]);
    expect(DOMElements.download.classList.toggle).toHaveBeenLastCalledWith('failed', false);
  });

  it('leaves the next video\'s button alone when Firefox\'s refusal comes after it', async () => {
    const {DOMElements} = await import('../../chrome/player/ui/DOMElements.mjs');
    const {Utils} = await import('../../chrome/player/utils/Utils.mjs');
    const client = makeClient({
      canSave: () => ({canSave: true, isComplete: true, canStream: false}),
      saveVideo: async () => ({blob: new Blob(['video'])}),
    });
    const manager = new SaveManager(client);
    Utils.downloadURL.mockImplementationOnce(async () => {
      client.player = {};
      manager.reset();
      return null;
    });
    await manager.saveVideo({});
    expect(DOMElements.download.classList.toggle).toHaveBeenLastCalledWith('failed', false);
  });
});

describe('SaveManager.saveScreenshot', () => {
  // Firefox can ask where to save; the user cancelling it was taken as a refused download:
  // "screenshot failed".
  /**
   * Takes a screenshot whose download is answered with the given value.
   * @param {*} answer - What Utils.downloadURL resolves with.
   * @return {Promise<Array<Array<*>>>} The status messages set.
   */
  async function screenshotAnswered(answer) {
    const {Utils} = await import('../../chrome/player/utils/Utils.mjs');
    Utils.downloadURL.mockResolvedValueOnce(answer);
    vi.stubGlobal('document', {createElement: () => ({
      getContext: () => ({drawImage() {}}),
      toDataURL: () => 'data:image/png;base64,',
    })});
    const messages = [];
    const client = makeClient({getVideo: () => ({videoWidth: 640, videoHeight: 360, readyState: 4})});
    client.interfaceController.setStatusMessage = (...args) => messages.push(args);
    try {
      await new SaveManager(client).saveScreenshot();
    } finally {
      vi.unstubAllGlobals();
    }
    return messages;
  }

  it('takes back its "saving" when the user cancels Firefox\'s Save As, and says nothing failed', async () => {
    expect(await screenshotAnswered(false)).toEqual([
      ['save-screenshot', 'player_screenshot_saving', 'info', undefined],
      ['save-screenshot', null, 'info', undefined],
    ]);
  });

  it('says it failed when Firefox refuses the download, and saved when it starts', async () => {
    expect((await screenshotAnswered(null)).at(-1)).toEqual(['save-screenshot', 'player_screenshot_fail', 'error', 2000]);
    expect((await screenshotAnswered(7)).at(-1)).toEqual(['save-screenshot', 'player_screenshot_saved', 'info', 1000]);
  });
});

describe('SaveManager.hasPicture', () => {
  // A size from the metadata alone: drawImage draws nothing before a frame is decoded, and the
  // screenshot was an empty file that said "saved".
  it('needs a decoded frame, not only the size', () => {
    expect(SaveManager.hasPicture({videoWidth: 640, videoHeight: 360, readyState: 2})).toBe(true);
    expect(SaveManager.hasPicture({videoWidth: 640, videoHeight: 360, readyState: 1})).toBe(false);
    expect(SaveManager.hasPicture({videoWidth: 0, videoHeight: 0, readyState: 4})).toBe(false);
    expect(SaveManager.hasPicture(null)).toBe(false);
  });
});

describe('SaveManager.cycleMpvContentType', () => {
  it('cycles Auto -> Anime -> Movie -> Native -> Auto, with the badge and tooltip of each', async () => {
    const {DOMElements} = await import('../../chrome/player/ui/DOMElements.mjs');
    const manager = new SaveManager(makeClient({}));
    const seen = [];
    for (let i = 0; i < 4; i++) {
      manager.cycleMpvContentType();
      seen.push([
        manager.mpvContentType,
        DOMElements.mpvContentBanner.textContent,
        DOMElements.mpvContentBanner.style.display,
        DOMElements.mpv.title,
      ]);
    }
    expect(seen).toEqual([
      ['anime', 'A', '', 'player_mpv_content_anime'],
      ['movie', 'M', '', 'player_mpv_content_movie'],
      ['native', 'N', '', 'player_mpv_content_native'],
      [null, '', 'none', 'player_mpv_content_unset'],
    ]);
  });
});

describe('SaveManager.saveAudioTrack', () => {
  let Utils;
  beforeEach(async () => {
    ({Utils} = await import('../../chrome/player/utils/Utils.mjs'));
    Utils.downloadURL.mockClear();
  });

  /**
   * A player whose audio save ends as `save` says, with an English and a German track.
   * @param {Object} [overrides]
   * @return {Object}
   */
  const audioPlayer = (overrides = {}) => ({
    getCurrentAudioLevelID: () => '1:0',
    getAudioLevels: () => new Map([
      ['1:0', {id: '1:0', language: 'en', label: 'English'}],
      ['1:1', {id: '1:1', language: 'de', label: 'Deutsch'}],
    ]),
    canSaveAudio: () => ({canSave: true, isComplete: true}),
    saveAudioTrack: vi.fn(async () => ({blob: new Blob(['sound']), extension: 'm4a', release: vi.fn()})),
    ...overrides,
  });
  const statusesOf = (client) => {
    const statuses = [];
    client.interfaceController.setStatusMessage = (key, message, type, expiry) => statuses.push([message, type, expiry]);
    return statuses;
  };

  it('saves the track as <name>.audio.<language>.m4a, and lets go of the file once it is downloaded', async () => {
    const player = audioPlayer();
    const client = makeClient(player);
    const statuses = statusesOf(client);
    const manager = new SaveManager(client);
    await manager.saveAudioTrack('1:1');

    expect(player.saveAudioTrack).toHaveBeenCalledWith('1:1', expect.objectContaining({
      onProgress: expect.any(Function),
      registerCancel: expect.any(Function),
    }));
    expect(Utils.downloadURL).toHaveBeenCalledWith('blob:save-1', 'clip.audio.de.m4a');
    expect(statuses.map(([message]) => message)).toEqual(['player_savevideo_start', 'player_savevideo_complete']);
    // Not kept for the video's save button.
    expect(manager.downloadURL).toBe(null);
    expect(manager.makingDownload).toBe(false);
    const {release} = await player.saveAudioTrack.mock.results[0].value;
    await vi.advanceTimersByTimeAsync(60000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:save-1');
    expect(release).toHaveBeenCalledWith(false);
  });

  it('cancels a step that registers after the cancel came (a playlist still fetched)', async () => {
    let finish;
    const stepCancel = vi.fn();
    const player = audioPlayer({saveAudioTrack: vi.fn((levelId, options) => new Promise((resolve) => {
      finish = () => {
        options.registerCancel(stepCancel);
        resolve({blob: new Blob(['sound']), extension: 'm4a', release: vi.fn()});
      };
    }))});
    const manager = new SaveManager(makeClient(player));
    const saving = manager.saveAudioTrack('1:1');
    await vi.waitFor(() => expect(player.saveAudioTrack).toHaveBeenCalled());
    manager.downloadCancel();
    finish();
    await saving;
    expect(stepCancel).toHaveBeenCalled();
    // A cancelled save's file is not offered.
    expect(Utils.downloadURL).not.toHaveBeenCalled();
    const {release} = await player.saveAudioTrack.mock.results[0].value;
    expect(release).toHaveBeenCalledWith(true);
  });

  it('does not offer the file of a save the next video came during', async () => {
    let finish;
    const player = audioPlayer({saveAudioTrack: vi.fn(() => new Promise((resolve) => {
      finish = () => resolve({blob: new Blob(['sound']), extension: 'm4a', release: vi.fn()});
    }))});
    const client = makeClient(player);
    const manager = new SaveManager(client);
    const saving = manager.saveAudioTrack('1:1');
    await vi.waitFor(() => expect(player.saveAudioTrack).toHaveBeenCalled());
    client.player = audioPlayer();
    finish();
    await saving;
    expect(Utils.downloadURL).not.toHaveBeenCalled();
    expect(manager.makingDownload).toBe(false);
  });

  it('names the sound that plays after its level, and a video without audio levels after nothing', async () => {
    await new SaveManager(makeClient(audioPlayer())).saveAudioTrack(null);
    expect(Utils.downloadURL).toHaveBeenLastCalledWith(expect.any(String), 'clip.audio.en.m4a');
    await new SaveManager(makeClient(audioPlayer({getCurrentAudioLevelID: () => null, getAudioLevels: () => null})))
        .saveAudioTrack(null);
    expect(Utils.downloadURL).toHaveBeenLastCalledWith(expect.any(String), 'clip.audio.m4a');
  });

  it('names a track Firefox cannot play from the levels a save may take', async () => {
    const player = audioPlayer({
      getSavableAudioLevels: () => new Map([['1:2', {id: '1:2', language: '', label: 'Dolby Atmos'}]]),
    });
    const manager = new SaveManager(makeClient(player));
    expect([...manager.savableAudioLevels().keys()]).toEqual(['1:2']);
    await manager.saveAudioTrack('1:2');
    expect(Utils.downloadURL).toHaveBeenLastCalledWith(expect.any(String), 'clip.audio.Dolby_Atmos.m4a');
    expect(new SaveManager(makeClient(audioPlayer({getAudioLevels: () => null}))).savableAudioLevels().size).toBe(0);
    expect(new SaveManager(makeClient(null)).savableAudioLevels().size).toBe(0);
  });

  it('says why a track cannot be saved, and saves nothing', async () => {
    const alert = vi.spyOn(AlertPolyfill, 'alert');
    for (const [check, message] of [
      [{canSave: false, isComplete: false}, 'player_saveaudio_unsupported'],
      [{canSave: false, isComplete: false, live: true}, 'player_saveaudio_live'],
    ]) {
      const player = audioPlayer({canSaveAudio: () => check});
      await new SaveManager(makeClient(player)).saveAudioTrack('1:1');
      expect(alert).toHaveBeenLastCalledWith(message, 'error');
      expect(player.saveAudioTrack).not.toHaveBeenCalled();
    }
    await new SaveManager(makeClient(null)).saveAudioTrack('1:1');
    expect(alert).toHaveBeenLastCalledWith('player_nosource_alert', 'error');
  });

  it('shows a failure in the status line rather than throwing, and saves again after it', async () => {
    const player = audioPlayer({saveAudioTrack: vi.fn(async () => {
      throw new Error('The audio track\'s playlist could not be loaded');
    })});
    const client = makeClient(player);
    const statuses = statusesOf(client);
    const manager = new SaveManager(client);
    await expect(manager.saveAudioTrack('1:1')).resolves.toBe(undefined);
    expect(statuses.at(-1)).toEqual(['player_saveaudio_fail', 'error', 4000]);
    expect(Utils.downloadURL).not.toHaveBeenCalled();

    player.saveAudioTrack = audioPlayer().saveAudioTrack;
    await manager.saveAudioTrack('1:1');
    expect(Utils.downloadURL).toHaveBeenCalledTimes(1);
  });

  it('marks the button when Firefox refuses the download, as a video\'s save does, until the next save', async () => {
    const {DOMElements} = await import('../../chrome/player/ui/DOMElements.mjs');
    const manager = new SaveManager(makeClient(audioPlayer()));
    Utils.downloadURL.mockResolvedValueOnce(null);
    await manager.saveAudioTrack('1:1');
    expect(DOMElements.download.classList.toggle).toHaveBeenLastCalledWith('failed', true);
    await manager.saveAudioTrack('1:1');
    expect(DOMElements.download.classList.toggle).toHaveBeenLastCalledWith('failed', false);
  });

  it('cancels when asked again for the track it saves, and refuses another meanwhile', async () => {
    const alert = vi.spyOn(AlertPolyfill, 'alert');
    const cancel = vi.fn();
    let fail;
    const player = audioPlayer({saveAudioTrack: vi.fn((levelId, options) => new Promise((resolve, reject) => {
      options.registerCancel(cancel);
      fail = reject;
    }))});
    const client = makeClient(player);
    const statuses = statusesOf(client);
    const manager = new SaveManager(client);
    const saving = manager.saveAudioTrack('1:1');
    await vi.advanceTimersByTimeAsync(0);

    await manager.saveAudioTrack('1:0');
    expect(alert).toHaveBeenLastCalledWith('player_savevideo_inprogress_alert', 'error');
    expect(cancel).not.toHaveBeenCalled();

    await manager.saveAudioTrack('1:1');
    expect(cancel).toHaveBeenCalledTimes(1);
    fail(new Error('Cancelled'));
    await saving;
    expect(statuses.at(-1)).toEqual(['player_savevideo_cancelled', 'info', 2000]);
    expect(player.saveAudioTrack).toHaveBeenCalledTimes(1);
    expect(manager.makingDownload).toBe(false);
  });

  it('lets go of the file at once when no name is given', async () => {
    vi.spyOn(AlertPolyfill, 'prompt').mockResolvedValue(undefined);
    const player = audioPlayer();
    await new SaveManager(makeClient(player)).saveAudioTrack('1:1');
    const {release} = await player.saveAudioTrack.mock.results[0].value;
    expect(release).toHaveBeenCalledWith(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:save-1');
    expect(Utils.downloadURL).not.toHaveBeenCalled();
  });
});
