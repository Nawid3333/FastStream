import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {APART_BYTES, RangeOrder} from '../../chrome/player/network/RangeOrder.mjs';

const MB = 1e6;

/** Range `i` of 1 MB: asked for, its first and its last byte, in ms. */
const range = (i, asked, first, last) => ({start: i * MB, end: (i + 1) * MB, asked, first, last});

/** Neighbours asked for two at a time, each coming only once the one before it is in: 1 MB in `ms`. */
function inTurn(order, count, ms = 500) {
  let told = false;
  for (let i = 0; i < count; i++) told = order.note(range(i, Math.max(0, (i - 1) * ms), i * ms, (i + 1) * ms)) || told;
  return told;
}

/** Ranges asked for during the trial, each 1 MB in `ms`. */
const tried = (order, count, ms) => Array.from({length: count}, (_, i) => order.note(range(20 + i * 6, 1000, 1100, 1100 + ms)));

describe('RangeOrder', () => {
  beforeEach(() => {
    vi.spyOn(performance, 'now').mockReturnValue(1000);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps ranges side by side with a server that answers neighbours at the same time', () => {
    const order = new RangeOrder();
    for (let i = 0; i < 12; i++) expect(order.note(range(i, 0, 100 + i, 900 + i))).toBe(false);
    expect(order.state).toBe('watching');
    expect(order.distance(false, 0)).toBe(0);
  });

  it('tells nothing by ranges asked for one after the other, or far apart', () => {
    const order = new RangeOrder();
    // Each asked for once the one before it was in.
    for (let i = 0; i < 12; i++) order.note(range(i, i * 500, i * 500 + 50, (i + 1) * 500));
    // Not neighbours: that they came in turn may have any cause.
    for (let i = 0; i < 12; i++) order.note(range(30 + i * 3, 0, i * 500, (i + 1) * 500));
    expect(order.state).toBe('watching');
  });

  it('sees neighbours coming in turn, and a few overlaps at the ends of the pieces do not hide it', () => {
    const order = new RangeOrder();
    inTurn(order, 5);
    expect(order.state).toBe('pieces');

    const mixed = new RangeOrder();
    mixed.note(range(0, 0, 0, 500));
    mixed.note(range(1, 0, 100, 600));
    for (let i = 2; i < 5; i++) mixed.note(range(i, 0, 100 + (i - 1) * 500, 100 + i * 500));
    expect(mixed.state).toBe('watching');
    mixed.note(range(5, 0, 2100, 2600));
    expect(mixed.state).toBe('pieces');
  });

  it('tries them apart, and keeps them so when each is as fast as one was alone', () => {
    const order = new RangeOrder();
    inTurn(order, 5);
    expect(order.distance(false, 0)).toBe(APART_BYTES);
    expect(order.state).toBe('trying');
    expect(tried(order, 4, 600)).toEqual([false, false, false, true]);
    expect(order.state).toBe('apart');
    expect(order.distance(true, 0)).toBe(APART_BYTES);
  });

  it('goes back to side by side for good when they share one line', () => {
    const order = new RangeOrder();
    inTurn(order, 5);
    order.distance(false, 0);
    expect(tried(order, 4, 2000)).toEqual([false, false, false, false]);
    expect(order.state).toBe('together');
    expect(order.distance(false, 0)).toBe(0);
    expect(inTurn(order, 12)).toBe(false);
    expect(order.state).toBe('together');
  });

  it('judges the trial only by ranges asked for in it', () => {
    const order = new RangeOrder();
    inTurn(order, 5);
    order.distance(false, 0);
    for (let i = 0; i < 6; i++) order.note(range(5 + i, 900, 1000, 3000));
    expect(order.state).toBe('trying');
    expect(tried(order, 4, 500).pop()).toBe(true);
  });

  it('short of video, tries only when one connection brings less than the video plays', () => {
    const order = new RangeOrder();
    // 2 MB/s.
    inTurn(order, 5);
    expect(order.distance(true, 1.5 * MB)).toBe(0);
    expect(order.state).toBe('pieces');
    expect(order.distance(true, 3 * MB)).toBe(APART_BYTES);
  });
});
