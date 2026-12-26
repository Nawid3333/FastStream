import {describe, expect, it} from 'vitest';

globalThis.MediaSource = {isTypeSupported: () => true};
const {default: HLSPlayer} = await import('../../chrome/player/players/hls/HLSPlayer.mjs');

/** @return {string[]} What the player told hls.js for a pick of the second sound track. */
function picked(readyState) {
  const told = [];
  const player = Object.create(HLSPlayer.prototype);
  player.video = {readyState};
  player.hls = {
    set audioTrack(id) {
      told.push(`audioTrack ${id}`);
    },
    set nextAudioTrack(id) {
      told.push(`nextAudioTrack ${id}`);
    },
  };
  player.setCurrentAudioLevelID('1:1');
  return told;
}

describe('HLSPlayer, another sound track', () => {
  it('lets the last one sound until the new one is in, once the video plays', () => {
    expect(picked(4)).toEqual(['nextAudioTrack 1']);
  });

  it('begins with the one picked before anything is loaded', () => {
    expect(picked(0)).toEqual(['audioTrack 1']);
  });
});
