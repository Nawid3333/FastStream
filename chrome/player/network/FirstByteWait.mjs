// @ts-check
// How long a host's answer may take to begin before its connection counts as dead: many times what its last answers took.

/** Answers of a host before anything is concluded from them, and how many count. */
const TELLING = 3;
const REMEMBERED = 8;
const TIMES = 8;
const LEAST_MS = 5000;

export class FirstByteWait {
  constructor() {
    /** @type {Map<string, number[]>} */
    this.took = new Map();
  }

  /**
   * @param {string} host
   * @param {number} ms - From the request to the body's first byte.
   */
  note(host, ms) {
    const took = this.took.get(host) ?? [];
    took.push(ms);
    if (took.length > REMEMBERED) took.shift();
    this.took.set(host, took);
  }

  /**
   * @param {string} host
   * @param {number} most - In ms: the wait where nothing is known, and the longest.
   * @return {number}
   */
  of(host, most) {
    const took = this.took.get(host) ?? [];
    return took.length < TELLING ? most : Math.min(most, Math.max(LEAST_MS, Math.ceil(TIMES * Math.max(...took))));
  }
}
