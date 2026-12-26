// @ts-check
// How many downloads a server takes at once, learned from its refusal of one more (429, 503). A server busy for a moment
// refuses one too, so one more is tried again later.

export class ServerLimit {
  /**
   * @param {number} calmMs - Without a refusal, before one more is tried; it doubles with each refusal.
   * @param {number} maxCalmMs
   */
  constructor(calmMs, maxCalmMs) {
    this.calmMs = calmMs;
    this.maxCalmMs = maxCalmMs;
    /** @type {?number} */
    this.count = null;
    this.refusals = 0;
    // When one more is tried (Date.now() time).
    this.tryAt = 0;
  }

  forget() {
    this.count = null;
    this.refusals = 0;
  }

  /**
   * @param {number} ran - Downloads that ran, the refused one among them.
   * @param {boolean} took - A file came that was asked for beside as many.
   * @return {boolean} Whether it was the one more that is tried now and then.
   */
  refused(ran, took) {
    const again = this.count !== null && ran === this.count + 1;
    // It took that many before, or takes fewer now: it counts something else.
    if (ran < 2 || took || (this.count !== null && ran <= this.count)) {
      this.forget();
      return false;
    }
    this.count = ran - 1;
    this.refusals = again ? this.refusals + 1 : 1;
    this.tryAt = Date.now() + Math.min(this.calmMs * 2 ** this.refusals, this.maxCalmMs);
    return again;
  }

  /**
   * @param {number} beside - A file came that was asked for beside so many, itself included.
   * @return {boolean} Whether that is more than it was thought to take.
   */
  came(beside) {
    const more = this.count !== null && beside > this.count;
    if (more) this.forget();
    return more;
  }

  /**
   * @param {number} downloaders
   * @return {boolean} Whether one more should be tried now.
   */
  due(downloaders) {
    return downloaders === this.count && Date.now() >= this.tryAt;
  }
}
