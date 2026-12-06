import {describe, expect, it, vi} from 'vitest';

// hls.js's AbrController ran its abandon-rules check every 100 ms while each fragment loaded, a check FastStream
// turns off (no quality drop mid-fragment): the timer still woke the player 7.6 times a second while playing HLS.

vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {}}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({Localize: {getMessage: (key) => key}}));

globalThis.self ??= globalThis;
const {AbrController, Hls} = await import('../../chrome/player/modules/hls.mjs');
const {FastStreamAbrController} = await import('../../chrome/player/players/hls/HLSPlayer.mjs');

/**
 * @param {Function} Controller
 * @return {Object} An hls.js controller of that class, on a stand-in hls that only relays events.
 */
function controllerOf(Controller) {
  const listeners = new Map();
  const hls = {
    config: new Hls().config,
    logger: console,
    on: (event, listener, context) => listeners.set(event, listener.bind(context)),
    off: () => {},
  };
  const controller = new Controller(hls);
  controller.trigger = (event, data) => listeners.get(event)?.(event, data);
  return controller;
}

describe('FastStreamAbrController', () => {
  const frag = {type: 'main', sn: 3, bitrateTest: false};

  it('keeps the fragment loading, as hls.js does, and starts no timer for it', () => {
    vi.useFakeTimers();
    try {
      const own = controllerOf(FastStreamAbrController);
      own.trigger(Hls.Events.FRAG_LOADING, {frag, part: undefined});
      expect(own.fragCurrent).toBe(frag);
      expect(own.partCurrent).toBeNull();
      expect(own.timer).toBe(-1);
      expect(vi.getTimerCount()).toBe(0);

      // hls.js's own: the timer this leaves out.
      const theirs = controllerOf(AbrController);
      theirs.trigger(Hls.Events.FRAG_LOADING, {frag, part: undefined});
      expect(theirs.fragCurrent).toBe(frag);
      expect(vi.getTimerCount()).toBe(1);
      theirs.clearTimer();
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes no fragment hls.js leaves out of its estimate, nor a bitrate test\'s', () => {
    const own = controllerOf(FastStreamAbrController);
    own.trigger(Hls.Events.FRAG_LOADING, {frag: {type: 'audio', sn: 1}});
    own.trigger(Hls.Events.FRAG_LOADING, {frag: {type: 'main', sn: 'initSegment'}});
    own.trigger(Hls.Events.FRAG_LOADING, {frag: {type: 'main', sn: 2, bitrateTest: true}});
    expect(own.fragCurrent).toBeNull();
  });
});
