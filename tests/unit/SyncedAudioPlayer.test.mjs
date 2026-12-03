import {beforeEach, describe, expect, it, vi} from 'vitest';

// A positive video delay has SyncedAudioPlayer build two audio-only players and swap
// between them to keep the sound the delay ahead; a negative one, with Web Audio, puts a
// delay node in the sound's path. It only affects people who set a delay, and each of
// these left the delay off, or the next video muted, for the rest of the session.

// Resyncs wait for PLAYING events and half-second pauses: answered at once here.
vi.mock('../../chrome/player/utils/Utils.mjs', () => ({
  Utils: {
    timeoutableEvent: vi.fn(async () => true),
    asyncTimeout: vi.fn(async () => {}),
  },
}));

const {SyncedAudioPlayer} = await import('../../chrome/player/players/SyncedAudioPlayer.mjs');
const {Utils} = await import('../../chrome/player/utils/Utils.mjs');
const {DefaultPlayerEvents} = await import('../../chrome/player/enums/DefaultPlayerEvents.mjs');

const SOURCE = {mode: 'hls', url: 'https://example.test/stream.m3u8'};

/**
 * An audio-only player as the player loader makes one.
 * @return {Object}
 */
function audioPlayer() {
  const video = {currentTime: 0, paused: true, readyState: 4};
  const player = {
    volume: 1,
    playbackRate: 1,
    destroyed: false,
    setup: vi.fn(async () => {}),
    setSource: vi.fn(async () => {}),
    getVideo: () => video,
    on: vi.fn(),
    play: vi.fn(async () => {
      video.paused = false;
    }),
    pause: vi.fn(async () => {
      video.paused = true;
    }),
    destroy: vi.fn(() => {
      player.destroyed = true;
    }),
    set currentTime(value) {
      video.currentTime = value;
    },
  };
  return player;
}

/**
 * The client, with its main player playing.
 * @param {Object} [overrides] - What its player loader does.
 * @return {Object}
 */
function makeClient(overrides = {}) {
  const video = {currentTime: 10, paused: false, readyState: 4};
  return {
    player: {getSource: () => SOURCE, getVideo: () => video, volume: 1},
    currentVideo: video,
    state: {playing: true},
    playerLoader: {createPlayer: vi.fn(async () => audioPlayer()), ...overrides},
    interfaceController: {addVideo: vi.fn()},
    getCurrentVideoLevelID: () => null,
    getCurrentAudioLevelID: () => null,
    failedToLoad: vi.fn(),
  };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('SyncedAudioPlayer', () => {
  it('builds the audio players again after a build that failed half way', async () => {
    // The flag was set before the build, and stayed: every later change of the delay
    // skipped the build, and the one player built made the resync throw.
    let calls = 0;
    const client = makeClient({createPlayer: vi.fn(async () => {
      calls++;
      if (calls === 2) throw new Error('the second one fails');
      return audioPlayer();
    })});
    const synced = new SyncedAudioPlayer(client);
    await synced.setVideoDelay(300);
    expect(synced.audioPlayers).toEqual([]);
    expect(synced.madePlayers).toBe(false);

    await synced.setVideoDelay(400);
    expect(client.playerLoader.createPlayer).toHaveBeenCalledTimes(4);
    expect(synced.audioPlayers).toHaveLength(2);
  });

  it('destroys a player whose source failed, which the cleanup of those built did not reach', async () => {
    // Not in audioPlayers yet: its element and audio source stayed after the failed build.
    const made = [];
    const client = makeClient({createPlayer: vi.fn(async () => {
      const player = audioPlayer();
      if (made.length === 1) {
        player.setSource = vi.fn(async () => {
          throw new Error('manifest failed to load');
        });
      }
      made.push(player);
      return player;
    })});
    const synced = new SyncedAudioPlayer(client);
    await synced.setVideoDelay(300);
    expect(synced.audioPlayers).toEqual([]);
    expect(made.map((player) => player.destroyed)).toEqual([true, true]);
  });

  it('keeps resyncing after one resync threw', async () => {
    // resyncing stayed set, and the drift was never corrected again that session.
    const synced = new SyncedAudioPlayer(makeClient());
    const internal = vi.spyOn(synced, 'silentResyncInternal').mockRejectedValueOnce(new Error('sync failed'));
    await synced.resync();
    internal.mockResolvedValue(true);
    await synced.resync();
    expect(internal).toHaveBeenCalledTimes(2);
  });

  it('does not resync with one player', async () => {
    const synced = new SyncedAudioPlayer(makeClient());
    synced.videoDelay = 300;
    synced.audioPlayers = [audioPlayer()];
    await expect(synced.silentResyncInternal()).resolves.toBe(false);
  });

  it('drops a player that finishes building after it was destroyed', async () => {
    // It went on building after the video changed: the player was added to the page and
    // kept downloading, and its errors showed on the new video.
    let finishSetup;
    const late = audioPlayer();
    late.setup = vi.fn(() => new Promise((resolve) => {
      finishSetup = resolve;
    }));
    const client = makeClient({createPlayer: vi.fn(async () => late)});
    const synced = new SyncedAudioPlayer(client);
    const building = synced.makePlayers(SOURCE);
    await vi.waitFor(() => expect(late.setup).toHaveBeenCalled());
    synced.destroy();
    finishSetup();
    await building;
    expect(late.destroyed).toBe(true);
    expect(synced.audioPlayers).toEqual([]);
    expect(client.interfaceController.addVideo).not.toHaveBeenCalled();
  });

  it('does not mute the next video with a resync that ends after it was destroyed', async () => {
    let finishPlay;
    const next = audioPlayer();
    next.play = vi.fn(() => new Promise((resolve) => {
      finishPlay = resolve;
    }));
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    synced.videoDelay = 300;
    synced.audioPlayers = [audioPlayer(), next];
    const resyncing = synced.resync();
    await vi.waitFor(() => expect(next.play).toHaveBeenCalled());
    synced.destroy();
    finishPlay();
    await resyncing;
    expect(client.player.volume).toBe(1);
  });

  it('does not mute the next video with a resync destroyed while it synced the time', async () => {
    let answer;
    Utils.timeoutableEvent.mockImplementationOnce(() => new Promise((resolve) => {
      answer = resolve;
    }));
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    synced.videoDelay = 300;
    synced.audioPlayers = [audioPlayer(), audioPlayer()];
    const resyncing = synced.resync();
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    synced.destroy();
    answer(true);
    await resyncing;
    expect(client.player.volume).toBe(1);
  });

  it('leaves the sound paused when the user paused while it resynced', async () => {
    // The next player, played muted for the swap, took over still playing: the sound went on
    // over the paused picture until the next resync.
    let answer;
    Utils.timeoutableEvent.mockImplementationOnce(() => new Promise((resolve) => {
      answer = resolve;
    }));
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    synced.videoDelay = 300;
    const [current, next] = [audioPlayer(), audioPlayer()];
    synced.audioPlayers = [current, next];
    const resyncing = synced.resync();
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    client.state.playing = false;
    client.currentVideo.paused = true;
    await synced.pause();
    answer(true);
    await resyncing;
    expect(current.getVideo().paused).toBe(true);
    expect(next.getVideo().paused).toBe(true);
  });

  it('does not mute the video with a resync whose players were dropped meanwhile', async () => {
    // A separate player failed during the resync (dropPlayers: the video's own sound back);
    // the swap went on and muted the video, with no separate sound left.
    let answer;
    Utils.timeoutableEvent.mockImplementationOnce(() => new Promise((resolve) => {
      answer = resolve;
    }));
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    synced.videoDelay = 300;
    synced.audioPlayers = [audioPlayer(), audioPlayer()];
    const resyncing = synced.resync();
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    synced.dropPlayers();
    answer(true);
    await resyncing;
    expect(client.player.volume).toBe(1);
  });

  it('pauses the muted player again when the resync could not sync it', async () => {
    // Played for the swap, it went on decoding in silence until the next resync.
    const synced = new SyncedAudioPlayer(makeClient());
    synced.videoDelay = 300;
    const next = audioPlayer();
    synced.audioPlayers = [audioPlayer(), next];
    Utils.timeoutableEvent.mockResolvedValueOnce(false);
    await expect(synced.silentResyncInternal()).resolves.toBe(false);
    expect(next.play).toHaveBeenCalled();
    expect(next.getVideo().paused).toBe(true);
  });

  it('pauses the muted player again when the resync left it further off', async () => {
    const synced = new SyncedAudioPlayer(makeClient());
    synced.videoDelay = 300;
    const current = audioPlayer();
    current.getVideo().currentTime = 10.2;
    const next = audioPlayer();
    // Its seeks do not take: 10.3 s off, where the current one is 0.1 s off.
    Object.defineProperty(next.getVideo(), 'currentTime', {get: () => 0, set: () => {}});
    synced.audioPlayers = [current, next];
    await expect(synced.silentResyncInternal()).resolves.toBe(false);
    expect(next.play).toHaveBeenCalled();
    expect(next.getVideo().paused).toBe(true);
    expect(current.volume).toBe(1);
  });

  it('gives the kept players a speed changed while the delay was off', async () => {
    const synced = new SyncedAudioPlayer(makeClient());
    vi.spyOn(synced, 'resync').mockImplementation(async () => {});
    await synced.setVideoDelay(300);
    const players = synced.audioPlayers.slice();
    expect(players).toHaveLength(2);
    await synced.setVideoDelay(0);
    synced.setPlaybackRate(2);
    await synced.setVideoDelay(300);
    expect(synced.audioPlayers).toEqual(players);
    expect(players.map((player) => player.playbackRate)).toEqual([2, 2]);
  });

  it('gives a large drift more than three resyncs', async () => {
    // Tested from the smallest error up, anything over 0.05 s took the first branch.
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    synced.videoDelay = 300;
    synced.audioPlayers = [audioPlayer(), audioPlayer()];
    // 0.5 s off: the audio should be at 10.3 s.
    synced.audioPlayers[0].getVideo().currentTime = 9.8;
    const resync = vi.spyOn(synced, 'resync').mockImplementation(async () => {});
    for (let i = 0; i < 12; i++) {
      await synced.watcherLoop();
    }
    expect(resync).toHaveBeenCalledTimes(10);
  });

  /**
   * Sends an event to a player as its own emitter would.
   * @param {Object} player - From audioPlayer().
   * @param {string} event
   * @param {*} [arg]
   */
  function emitTo(player, event, arg) {
    player.on.mock.calls.filter(([name]) => name === event).forEach(([, handler]) => handler(arg));
  }

  it('lets the video play on with its own sound when a separate audio player fails', async () => {
    // A hidden audio player's error (a segment its own loader gave up on) failed the whole
    // player: the error banner over a video that went on playing, and no fallback stream.
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    await synced.setVideoDelay(300);
    const players = synced.audioPlayers.slice();
    expect(players).toHaveLength(2);
    // The resync gave the sound to a separate player.
    client.player.volume = 0;

    emitTo(players[1], 'error', 'Segment failed to load');

    expect(client.failedToLoad).not.toHaveBeenCalled();
    expect(players.every((player) => player.destroyed)).toBe(true);
    expect(synced.audioPlayers).toEqual([]);
    expect(synced.madePlayers).toBe(false);
    expect(client.player.volume).toBe(1);
    // Nothing goes to the players that are gone.
    await synced.play();
    synced.setCurrentTime(20);
    expect(players[0].play).not.toHaveBeenCalled();
  });

  it('lets the video play on with its own sound when a separate audio player is handed to Firefox', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    await synced.setVideoDelay(300);
    const players = synced.audioPlayers.slice();
    client.player.volume = 0;

    emitTo(players[0], 'playdirectly', 'The server ignores Range');

    expect(players.every((player) => player.destroyed)).toBe(true);
    expect(synced.audioPlayers).toEqual([]);
    expect(client.player.volume).toBe(1);
  });

  it('leaves no unhandled rejection when the separate audio refuses to play', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const synced = new SyncedAudioPlayer(makeClient());
    await synced.setVideoDelay(300);
    vi.spyOn(synced, 'resync').mockResolvedValue(undefined);
    // Not a vi.fn: a mock's own record of the result handles the rejection.
    let refusals = 0;
    synced.audioPlayers[synced.currentAudioPlayer].play = () => {
      refusals++;
      return Promise.reject(new DOMException('play() can only be initiated by a user gesture', 'NotAllowedError'));
    };
    const rejections = [];
    const onRejection = (reason) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      await synced.play();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(refusals).toBe(1);
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('does not keep the other player when one fails while it is being built', async () => {
    let finishSetup;
    const first = audioPlayer();
    const second = audioPlayer();
    second.setup = vi.fn(() => new Promise((resolve) => {
      finishSetup = resolve;
    }));
    const made = [first, second];
    const client = makeClient({createPlayer: vi.fn(async () => made.shift())});
    const synced = new SyncedAudioPlayer(client);
    const building = synced.setVideoDelay(300);
    await vi.waitFor(() => expect(second.setup).toHaveBeenCalled());

    emitTo(first, 'error', 'Manifest failed to load');
    finishSetup();
    await building;

    expect(first.destroyed).toBe(true);
    expect(second.destroyed).toBe(true);
    expect(synced.audioPlayers).toEqual([]);
    expect(client.failedToLoad).not.toHaveBeenCalled();
  });

  it('delays the sound by a negative delay of more than a second in full', async () => {
    // The delay node was made for at most 1 s: -1500 ms played at -1000.
    const client = makeClient();
    const nodes = [];
    const context = {
      createDelay: vi.fn((max) => {
        const node = {max, delayTime: {value: 0}};
        nodes.push(node);
        return node;
      }),
    };
    const source = {connect: vi.fn(), disconnect: vi.fn()};
    const output = {connectFrom: vi.fn(), disconnectFrom: vi.fn()};
    const synced = new SyncedAudioPlayer(client);
    await synced.setup(context, source, output);

    await synced.setVideoDelay(-500);
    expect(nodes.at(-1).delayTime.value).toBe(0.5);
    await synced.setVideoDelay(-1500);
    expect(nodes.at(-1).max).toBeGreaterThanOrEqual(1.5);
    expect(nodes.at(-1).delayTime.value).toBe(1.5);
    // Back to no delay: the node leaves the sound's path.
    await synced.setVideoDelay(0);
    expect(synced.audioDelayNode).toBe(null);
    expect(output.connectFrom).toHaveBeenLastCalledWith(source);
  });

  it('takes a dropped player\'s sound out of the output', async () => {
    // Its source stayed wired into the output, two more with every drop and rebuild, until
    // the video changed.
    const client = makeClient();
    const context = {createMediaElementSource: vi.fn(() => ({}))};
    const output = {connectFrom: vi.fn(), disconnectFrom: vi.fn()};
    const synced = new SyncedAudioPlayer(client);
    await synced.setup(context, {connect: vi.fn(), disconnect: vi.fn()}, output);

    await synced.setVideoDelay(500);
    const sources = synced.audioPlayers.map((player) => player.audioSource);
    expect(sources).toHaveLength(2);
    synced.dropPlayers();

    for (const source of sources) {
      expect(output.disconnectFrom).toHaveBeenCalledWith(source);
    }
  });

  it('takes the sound of a player finished after a drop out of the output', async () => {
    const client = makeClient({
      createPlayer: vi.fn(async () => {
        const player = audioPlayer();
        // Called once synced exists (setVideoDelay below).
        player.setSource = vi.fn(async () => synced.dropPlayers());
        return player;
      }),
    });
    const context = {createMediaElementSource: vi.fn(() => ({}))};
    const output = {connectFrom: vi.fn(), disconnectFrom: vi.fn()};
    const synced = new SyncedAudioPlayer(client);
    await synced.setup(context, {connect: vi.fn(), disconnect: vi.fn()}, output);

    await synced.setVideoDelay(500);

    const source = context.createMediaElementSource.mock.results[0].value;
    expect(output.disconnectFrom).toHaveBeenCalledWith(source);
  });

  it('takes the sound of a player whose source failed out of the output', async () => {
    const client = makeClient({
      createPlayer: vi.fn(async () => {
        const player = audioPlayer();
        player.setSource = vi.fn(async () => {
          throw new Error('Manifest failed to load');
        });
        return player;
      }),
    });
    const context = {createMediaElementSource: vi.fn(() => ({}))};
    const output = {connectFrom: vi.fn(), disconnectFrom: vi.fn()};
    const synced = new SyncedAudioPlayer(client);
    await synced.setup(context, {connect: vi.fn(), disconnect: vi.fn()}, output);

    await synced.setVideoDelay(500);

    const source = context.createMediaElementSource.mock.results[0].value;
    expect(output.disconnectFrom).toHaveBeenCalledWith(source);
  });
});

describe('SyncedAudioPlayer with a sound added from a file', () => {
  const ADDED = {mode: 'direct', url: 'blob:moz-extension://sound'};

  /**
   * @param {Object} player
   * @param {string} event
   * @return {Function}
   */
  const handlerOf = (player, event) => player.on.mock.calls.find(([name]) => name === event)?.[1];

  it('plays it in players of its own, the video\'s sound silent, without the video\'s levels', async () => {
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    await synced.setSound(ADDED, 0);
    expect(client.playerLoader.createPlayer).toHaveBeenCalledTimes(2);
    expect(client.playerLoader.createPlayer).toHaveBeenCalledWith('direct', client, {isAudioOnly: true});
    synced.audioPlayers.forEach((player) => {
      expect(player.setSource).toHaveBeenCalledWith(ADDED);
      expect(handlerOf(player, DefaultPlayerEvents.MANIFEST_PARSED)).toBeUndefined();
    });
    expect(client.player.volume).toBe(0);
    // A quality switch of the video leaves it alone.
    synced.audioPlayers[0].setCurrentAudioLevelID = vi.fn();
    synced.setLevel('720p', 'en');
    expect(synced.audioPlayers[0].setCurrentAudioLevelID).not.toHaveBeenCalled();
  });

  it('gives the video its own sound back when the added one fails, and says so', async () => {
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    const failed = vi.fn();
    synced.on('soundFailed', failed);
    await synced.setSound(ADDED, 0);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    handlerOf(synced.audioPlayers[0], DefaultPlayerEvents.ERROR)('decode error');
    expect(failed).toHaveBeenCalledWith('decode error');
    expect(synced.audioPlayers).toEqual([]);
    expect(client.player.volume).toBe(1);
  });

  it('drops the added sound\'s players for the video\'s own sound', async () => {
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    await synced.setSound(ADDED, 0);
    const players = [...synced.audioPlayers];
    await synced.setSound(null, 0);
    expect(players.every((player) => player.destroyed)).toBe(true);
    expect(synced.shouldUseSeparateAudioPlayers()).toBe(false);
    expect(client.player.volume).toBe(1);
  });

  it('waits at its start while it is shifted later than the video is, then plays', async () => {
    const client = makeClient();
    client.currentVideo.currentTime = 1;
    const synced = new SyncedAudioPlayer(client);
    // 3 s later: due when the video is at 3 s.
    await synced.setSound(ADDED, -3000);
    // The resync the build started.
    await vi.waitFor(() => expect(synced.resyncing).toBe(false));
    const [first, second] = synced.audioPlayers;
    expect(first.getVideo().paused && second.getVideo().paused).toBe(true);
    expect(first.getVideo().currentTime).toBe(0);
    const resync = vi.spyOn(synced, 'resync');
    synced.watcherLoop();
    expect(resync).not.toHaveBeenCalled();

    client.currentVideo.currentTime = 4;
    synced.watcherLoop();
    expect(resync).toHaveBeenCalled();
    await vi.waitFor(() => expect(synced.resyncing).toBe(false));
    const playing = synced.audioPlayers[synced.currentAudioPlayer].getVideo();
    expect(playing.paused).toBe(false);
    expect(playing.currentTime).toBeCloseTo(1, 5);
  });

  it('does not start before it is due when the video is sought there or played', async () => {
    const client = makeClient();
    client.currentVideo.currentTime = 5;
    const synced = new SyncedAudioPlayer(client);
    await synced.setSound(ADDED, -3000);
    await vi.waitFor(() => expect(synced.resyncing).toBe(false));
    synced.setCurrentTime(1);
    synced.audioPlayers.forEach((player) => {
      expect(player.getVideo().paused).toBe(true);
      expect(player.getVideo().currentTime).toBe(0);
    });
    client.currentVideo.currentTime = 1;
    const plays = synced.audioPlayers.map((player) => player.play.mock.calls.length);
    await synced.play();
    await vi.waitFor(() => expect(synced.resyncing).toBe(false));
    expect(synced.audioPlayers.map((player) => player.play.mock.calls.length)).toEqual(plays);
    expect(synced.audioPlayers.every((player) => player.getVideo().paused)).toBe(true);
  });

  it('keeps the video\'s own sound silent while the next added sound is built, and at a volume change', async () => {
    let finish;
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    await synced.setSound(ADDED, 0);
    client.playerLoader.createPlayer = vi.fn(() => new Promise((resolve) => {
      finish = () => resolve(audioPlayer());
    }));
    const building = synced.setSound({mode: 'direct', url: 'blob:moz-extension://other'}, 0);
    expect(client.player.volume).toBe(0);
    expect(synced.setVolume(0.5)).toBe(true);
    expect(client.player.volume).toBe(0);
    finish();
    await vi.waitFor(() => expect(client.playerLoader.createPlayer).toHaveBeenCalledTimes(2));
    finish();
    await building;
    expect(synced.audioPlayers).toHaveLength(2);
  });

  it('holds its sound while the video waits for data, and goes on with it', async () => {
    const client = makeClient();
    const synced = new SyncedAudioPlayer(client);
    await synced.setSound(ADDED, 0);
    const current = synced.audioPlayers[synced.currentAudioPlayer];
    synced.stalled();
    expect(current.pause).toHaveBeenCalled();
    const resync = vi.spyOn(synced, 'resync');
    synced.watcherLoop();
    expect(resync).not.toHaveBeenCalled();
    await synced.unstalled();
    expect(current.play).toHaveBeenCalled();
    expect(resync).toHaveBeenCalled();
  });
});
