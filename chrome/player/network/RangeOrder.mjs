// @ts-check
// Ranges of one file asked for at the same time that come one after the other: whoever answers them (a page's service
// worker) loads the file in pieces bigger than ours. Side by side ours lie in one of its pieces and share its one
// connection. Kept apart each has its own, which helps only where the server limits each connection: tried, and measured.

/** Ranges on their way at once lie this far apart then. */
export const APART_BYTES = 6e6;
/** So many neighbours one after the other, and three times as many as together (a piece ends between some), tell it. */
const TELLING = 4;
const REMEMBERED = 12;
/** A wait, an overlap or a body shorter than this tells nothing. */
const SLACK_MS = 30;
/** So many ranges kept apart tell whether each comes as fast as one alone did: at least this share of it. */
const TRIED = 4;
const AS_FAST = 0.7;

/** @typedef {{start: number, end: number, asked: number, first: number, last: number}} RangeAnswer - Bytes, `end` exclusive; times of performance.now: asked for, its first and last byte. */

/** @param {number[]} numbers */
const median = (numbers) => numbers.sort((a, b) => a - b)[numbers.length >> 1] ?? 0;
/** @param {RangeAnswer} answer - Its rate, in bytes a second. */
const rateOf = ({start, end, first, last}) => (end - start) * 1000 / Math.max(1, last - first);

export class RangeOrder {
  constructor() {
    /** @type {'watching'|'pieces'|'trying'|'apart'|'together'} */
    this.state = 'watching';
    /** @type {RangeAnswer[]} */
    this.answers = [];
    // Neighbours that came one after the other, and with an overlap.
    this.inTurn = 0;
    this.overlapped = 0;
    /** What one connection brings, in bytes a second. */
    this.alone = 0;
    this.triedAt = 0;
    /** @type {number[]} */
    this.rates = [];
  }

  /**
   * @param {RangeAnswer} answer
   * @return {boolean} Whether it shows now that ranges are better kept apart.
   */
  note(answer) {
    if (this.state === 'watching') this.watch(answer);
    if (this.state !== 'trying' || answer.asked < this.triedAt || answer.last - answer.first <= SLACK_MS) return false;
    this.rates.push(rateOf(answer));
    if (this.rates.length < TRIED) return false;
    this.state = median(this.rates) >= AS_FAST * this.alone ? 'apart' : 'together';
    return this.state === 'apart';
  }

  /** @param {RangeAnswer} answer */
  watch(answer) {
    for (const other of this.answers) {
      if (other.end === answer.start) this.compare(other, answer);
      else if (other.start === answer.end) this.compare(answer, other);
    }
    this.answers.push(answer);
    if (this.answers.length > REMEMBERED) this.answers.shift();
    if (this.inTurn < TELLING || this.inTurn < 3 * this.overlapped) return;
    this.state = 'pieces';
    this.alone = median(this.answers.filter(({first, last}) => last - first > SLACK_MS).map(rateOf));
  }

  /**
   * @param {RangeAnswer} a
   * @param {RangeAnswer} b - The one after it in the file.
   */
  compare(a, b) {
    const [first, second] = a.first <= b.first ? [a, b] : [b, a];
    if (Math.min(a.last, b.last) - second.first > SLACK_MS) this.overlapped++;
    // The second was asked for already, and got nothing until the first was in.
    else if (first.last - Math.max(first.first, second.asked) > SLACK_MS) this.inTurn++;
  }

  /**
   * How far apart ranges on their way at once should lie, in bytes; 0: side by side.
   * @param {boolean} short - The player is short of video. Trying costs the next seconds a part of the line then.
   * @param {number} need - What the video plays, in bytes a second.
   * @return {number}
   */
  distance(short, need) {
    if (this.state === 'pieces' && (!short || this.alone < need)) {
      this.state = 'trying';
      this.triedAt = performance.now();
    }
    return this.state === 'trying' || this.state === 'apart' ? APART_BYTES : 0;
  }
}
