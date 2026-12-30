import {describe, expect, it} from 'vitest';
import {quickly, quicklyAsync} from './helpers/quickly.mjs';

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const work = (ms) => {
  const start = process.cpuUsage();
  while (process.cpuUsage(start).user < ms * 1000);
};

describe('quickly', () => {
  it('lets a pause pass, however long, and gives what the run gave', async () => {
    expect(quickly(100, () => pause(300) && 'done')).toBe('done');
    expect(await quicklyAsync(100, async () => pause(300) && 'done')).toBe('done');
  });

  it('fails work over the limit, after three tries', async () => {
    let tries = 0;
    const slow = () => {
      tries++;
      work(120);
    };
    expect(() => quickly(50, slow, 'the input')).toThrow(/the input/);
    expect(tries).toBe(3);
    await expect(quicklyAsync(50, async () => slow())).rejects.toThrow(/less than/);
    expect(tries).toBe(6);
  });

  it('passes work that was over the limit once, and gives what the second try gave', async () => {
    let tries = 0;
    const once = () => {
      work(tries++ === 0 ? 120 : 0);
      return tries;
    };
    expect(quickly(50, once)).toBe(2);
    tries = 0;
    expect(await quicklyAsync(50, async () => once())).toBe(2);
  });
});
