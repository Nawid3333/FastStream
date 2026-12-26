import {describe, expect, it} from 'vitest';
import {DownloadStatus} from '../../chrome/player/enums/DownloadStatus.mjs';
import {handOffOrder} from '../../chrome/player/network/HandOffOrder.mjs';

const DONE = DownloadStatus.DOWNLOAD_COMPLETE;
const fragment = (id, sn, start, end, status = DONE) => ({sn, start, end, status, getContext: () => ({id})});
const order = (store, time, playing = []) => handOffOrder(store, time, playing, (context) => context.id);

describe('handOffOrder', () => {
  it('puts the init segments first, then from the playhead on, nearest first, then behind it, nearest first', () => {
    const store = {
      '0:0': [fragment('v0', 0, 0, 10), fragment('v1', 1, 10, 20), fragment('v2', 2, 20, 30), fragment('v3', 3, 30, 40)],
      '1:0': [fragment('a0', 0, 0, 10), fragment('a2', 2, 20, 30)],
      '2:0': [],
    };
    // Where the client keeps them, HLS's under hls.js's own name for it; the last one is not downloaded.
    store['0:0'][-1] = fragment('v-init', 'initSegment', 0, 0);
    store['1:0'][-1] = fragment('a-init', -1, 0, 0);
    store['2:0'][-1] = fragment('other-init', 'initSegment', 0, 0, DownloadStatus.WAITING);
    expect(order(store, 25, ['0:0', '1:0'])).toEqual(['v-init', 'a-init', 'v2', 'v3', 'v1', 'v0', 'a2', 'a0']);
  });

  it('puts the levels playing before a level left (another quality), whatever their distance', () => {
    const store = {
      'hd': [fragment('hd2', 2, 20, 30), fragment('hd3', 3, 30, 40)],
      'sd': [fragment('sd1', 1, 10, 20), fragment('sd5', 5, 50, 60)],
    };
    expect(order(store, 20, ['sd', null])).toEqual(['sd5', 'sd1', 'hd2', 'hd3']);
    // Level ids may be numbers.
    expect(order({'1': [fragment('x', 0, 0, 10)], '2': [fragment('y', 0, 0, 10)]}, 0, [2])).toEqual(['y', 'x']);
  });

  it('leaves out what is not downloaded, and holes', () => {
    const store = {'0:0': [fragment('v0', 0, 0, 10), null, fragment('v2', 2, 20, 30, DownloadStatus.DOWNLOAD_INITIATED)]};
    expect(order(store, 0)).toEqual(['v0']);
  });

  it('is empty for no fragments', () => {
    expect(order({}, 5)).toEqual([]);
    expect(order(undefined, 5)).toEqual([]);
  });
});
