import {describe, expect, it} from 'vitest';
import {SpeedSteps} from '../../chrome/player/network/SpeedSteps.mjs';

/**
 * The speed test's rounds from three connections up to six.
 * @param {(count: number, round: number) => number} speed - Of all connections.
 * @return {{verdict: boolean|null, counts: number[]}} The verdict, and with how many each round was measured.
 */
function test(speed) {
  const steps = new SpeedSteps();
  const counts = [];
  let count = 3;
  for (;;) {
    counts.push(count);
    const next = steps.round(speed(count, counts.length - 1), count);
    if (next === 'end' || (next === 'more' && count === 6)) return {verdict: steps.perConnection(), counts};
    if (next === 'more') count++;
  }
}

describe('SpeedSteps', () => {
  it('finds a limit per connection where a step is lost in the noise', () => {
    // The sixth connection adds a fifth at best; each step had to bring half its share, and one short of it was "a shared line".
    const noise = [1, 0.95, 1.05, 0.93];
    expect(test((count, round) => count * noise[round])).toEqual({verdict: true, counts: [3, 4, 5, 6]});
  });

  it('measures a round that brought nothing after others did once more', () => {
    const bad = {verdict: true, counts: [3, 4, 5, 5, 6]};
    expect(test((count, round) => (round === 2 ? 3.9 : count))).toEqual(bad);
    // Nothing again: the end, and one step alone is no proof.
    expect(test((count) => Math.min(count, 4))).toEqual({verdict: false, counts: [3, 4, 5, 5]});
  });

  it('finds a shared line at the first step without a gain', () => {
    expect(test(() => 3)).toEqual({verdict: false, counts: [3, 4]});
    expect(test((count) => 3 + count / 100)).toEqual({verdict: false, counts: [3, 4, 5, 6]});
  });

  it('takes a line that got faster during the test for no proof', () => {
    // Three times as fast from the third round on, spread over two rounds.
    expect(test((count, round) => [3, 3.1, 6, 9, 9][round]).verdict).toBe(false);
    expect(test((count, round) => (round < 1 ? 3 : 9)).verdict).toBe(false);
  });

  it('ends rounds that brought nothing at all, and compares with none of them', () => {
    expect(test(() => 0)).toEqual({verdict: null, counts: [3, 4, 5, 6]});
    // Twice nothing after a gain.
    expect(test((count, round) => (round < 2 ? count : 0))).toEqual({verdict: false, counts: [3, 4, 5, 5]});
    // The first measured nothing: the verdict is the later ones'.
    expect(test((count, round) => (round ? count : 0))).toEqual({verdict: true, counts: [3, 4, 5, 6]});
    const steps = new SpeedSteps();
    steps.round(3, 3);
    steps.round(0, 3);
    steps.round(4, 4);
    steps.round(5, 5);
    expect(steps.perConnection()).toBe(true);
  });

  it('ends once a connection more was lost twice', () => {
    // A server that refuses the fourth with a 403: tried again and again otherwise.
    const steps = new SpeedSteps();
    expect([steps.round(3, 3), steps.round(3, 3), steps.round(3, 3)]).toEqual(['more', 'more', 'end']);
    expect(steps.perConnection()).toBe(null);
  });

  it('starts from the round after a connection went, and says nothing with nothing compared', () => {
    const steps = new SpeedSteps();
    expect(steps.round(3, 3)).toBe('more');
    expect(steps.perConnection()).toBe(null);
    // One failed: three again, a little slower. No verdict from that.
    expect(steps.round(2.8, 3)).toBe('more');
    expect(steps.perConnection()).toBe(null);
    expect(steps.round(4, 4)).toBe('more');
    // Two more at once.
    expect(steps.round(6, 6)).toBe('more');
    expect(steps.perConnection()).toBe(true);
  });
});
