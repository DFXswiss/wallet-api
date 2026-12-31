/**
 * The progress of the address subscriptions of one blockchain while they are open: from the start of the process until
 * every confirmed address is subscribed, and again after a reconnect that has more to subscribe than one group. While
 * they are open, `/health` judges the address job by the time of the last advance instead of its last success: a run of
 * one stage succeeds although the next ones are still to come, and a run that finds the connection busy succeeds
 * although nothing moves.
 *
 * An advance is a further subscription, or an address read in between. A lost connection loses all its subscriptions,
 * and the next one repeats them. Repeating counts as an advance only when the lost connection came further than every
 * one before it, or when an address was decided meanwhile (refused or put into quarantine, so it no longer stops the
 * others). So a start that loses its connection at the same point again and again does not advance.
 */
export class SubscriptionProgress {
  private open = true;
  private known: number | null = null;
  private last: number;
  /** The connection the subscriptions are counted on, and how many it reached. */
  private connection = 0;
  private reached = 0;
  /** The most subscriptions a connection before this one reached. */
  private furthest = 0;
  private repeatCounts = false;
  private decidedSince = false;
  /** Whether the last further subscription was an advance; the reads after it count alike. */
  private advancing = true;

  constructor(private readonly now: () => number = Date.now) {
    this.last = now();
  }

  /** Unix milliseconds of the last advance (or of the opening) while subscriptions are open; null otherwise. */
  get advancedAt(): number | null {
    return this.open ? this.last : null;
  }

  /** The addresses to subscribe, the subscribed ones included; null before they were read for the first time. */
  get total(): number | null {
    return this.known;
  }

  setTotal(total: number): void {
    this.known = total;
  }

  /** The connection with this number has this many subscriptions now. */
  subscribed(connection: number, count: number): void {
    if (connection !== this.connection) {
      this.repeatCounts = this.decidedSince || this.reached > this.furthest;
      this.furthest = Math.max(this.furthest, this.reached);
      this.connection = connection;
      this.reached = 0;
      this.decidedSince = false;
    }
    if (count > this.reached) {
      this.reached = count;
      this.advancing = this.repeatCounts || count > this.furthest;
      this.advance();
    }
  }

  /** An address was read. */
  read(): void {
    this.advance();
  }

  /** An address was refused or put into quarantine: the subscriptions repeated after it count. */
  decided(): void {
    this.decidedSince = true;
    this.repeatCounts = true;
  }

  /** Subscriptions are left after a group; named before `subscribed` for that group. */
  begin(): void {
    if (!this.open) {
      this.open = true;
      this.last = this.now();
      // What the connections before reached (all of them, when they finished) is no measure for the ones to come.
      this.reached = 0;
      this.furthest = 0;
      this.repeatCounts = true;
      this.advancing = true;
    }
  }

  /** Every confirmed address is subscribed. */
  finish(): void {
    this.open = false;
  }

  private advance(): void {
    if (this.advancing) {
      this.last = this.now();
    }
  }
}
