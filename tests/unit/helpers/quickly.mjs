import {expect} from 'vitest';

const TRIES = 3;

/**
 * @param {NodeJS.CpuUsage} start
 * @return {number} The milliseconds of CPU time since then.
 */
function cpuSince(start) {
  const {user, system} = process.cpuUsage(start);
  return (user + system) / 1000;
}

/**
 * @param {() => void} run
 * @return {number} The milliseconds of CPU time it takes, the least of three runs.
 */
export function cpuTime(run) {
  return Math.min(...Array.from({length: TRIES}, () => {
    const start = process.cpuUsage();
    run();
    return cpuSince(start);
  }));
}

/**
 * Expects work to cost less CPU time than a limit, for input made to be slow. Not time on the clock: a pause of the
 * machine, or what else it runs, would count. A try over the limit gets two more, as a virtual machine's own pause can
 * be billed as CPU time.
 * @template T
 * @param {number} limitMs
 * @param {() => T} run
 * @param {string} [what] - Named when it fails.
 * @return {T} What the run gave.
 */
export function quickly(limitMs, run, what) {
  for (let left = TRIES - 1; ; left--) {
    const start = process.cpuUsage();
    const result = run();
    const spent = cpuSince(start);
    if (spent >= limitMs && left > 0) continue;
    expect(spent, what).toBeLessThan(limitMs);
    return result;
  }
}

/**
 * The same for work that ends later.
 * @template T
 * @param {number} limitMs
 * @param {() => Promise<T>} run
 * @param {string} [what]
 * @return {Promise<T>}
 */
export async function quicklyAsync(limitMs, run, what) {
  for (let left = TRIES - 1; ; left--) {
    const start = process.cpuUsage();
    const result = await run();
    const spent = cpuSince(start);
    if (spent >= limitMs && left > 0) continue;
    expect(spent, what).toBeLessThan(limitMs);
    return result;
  }
}
