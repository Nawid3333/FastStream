// @ts-check
// The speed test adds one connection after the other and measures each round. Whether the server limits each connection
// is told by all steps together: one alone is within the noise (the sixth connection brings a fifth more at best).

/** At least this share of what the added connections would bring: a limit per connection. */
const SHARE = 0.6;

export class SpeedSteps {
  constructor() {
    /** The best round so far, in bytes a second, and with how many connections. */
    this.speed = 0;
    this.count = 0;
    // What the connections added since the first round brought, and would with a speed of their own, as factors.
    this.gain = 1;
    this.due = 1;
    /** @type {?number} A round that brought nothing after others did, measured once more. */
    this.flat = null;
    /** How often one connection more was lost before its round was over: a server may refuse it (403). */
    this.lost = 0;
  }

  /**
   * @param {number} speed - Of all connections, in bytes a second.
   * @param {number} count - How many they were.
   * @return {'more'|'again'|'end'} What comes next: one more connection, the same round again, or the verdict.
   */
  round(speed, count) {
    // The first, or one went meanwhile (a failed download), or the round before measured nothing: nothing to compare with.
    if (count <= this.count || !this.speed) {
      if (count <= this.count) this.lost++;
      this.speed = speed;
      this.count = count;
      this.flat = null;
      return this.lost < 2 ? 'more' : 'end';
    }
    if (speed <= this.speed && this.due > 1 && this.flat === null) {
      this.flat = speed;
      return 'again';
    }
    if (this.flat !== null) speed = (speed + this.flat) / 2;
    this.flat = null;
    // No more than they can bring: a line that got faster meanwhile is no proof.
    const due = count / this.count;
    this.gain *= Math.min(speed / this.speed, due);
    this.due *= due;
    if (speed <= this.speed) return 'end';
    this.speed = speed;
    this.count = count;
    return 'more';
  }

  /** @return {boolean|null} Whether each connection has a speed of its own; null with nothing compared. */
  perConnection() {
    return this.due > 1 ? this.gain >= 1 + (this.due - 1) * SHARE : null;
  }
}
