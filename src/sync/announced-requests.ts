/**
 * Names of requests kept until a run ends them; the least recently named one is dropped beyond. Every read of the pending
 * requests forgets those that are over, so only a database that does not answer lets them grow.
 */
export const ANNOUNCED_MAX = 100_000;

/** The time in the name of a request, in microseconds since 1970. */
const timeOf = (name: string): number => Number(name.slice(name.lastIndexOf(':') + 1));

/**
 * The requests of wallet-api that notifications named to a job whose interval is only the safety net. It tells which of
 * the requests a run ended came without their notification. The name of a request ends with its time as
 * `microsecondsOf` writes it, after the last colon where it has an ID before it (`<id>:<time>`).
 */
export class AnnouncedRequests {
  /** The least recently named first. */
  private readonly names = new Set<string>();
  /** The time a request must be later than to be judged; until the listener connects none is. */
  private judgedAfter = Infinity;

  constructor(private readonly max = ANNOUNCED_MAX) {}

  /**
   * The listener connected, and this was the time of the database once it listened (`DatabaseListener.onListening`):
   * nobody may have heard of a request made until then, and every later one sends its notification to this connection.
   */
  listening(at: string): void {
    this.judgedAfter = Number(at);
  }

  /** A notification named this request. */
  announce(name: string): void {
    // Named again it moves to the end, which keeps the order of the last use.
    this.names.delete(name);
    this.names.add(name);
    if (this.names.size > this.max) {
      const [oldest] = this.names;
      this.names.delete(oldest);
      // What is forgotten cannot be judged any more, nor can an older request.
      this.judgedAfter = Math.max(this.judgedAfter, timeOf(oldest));
    }
  }

  /** The pending requests that `read` answers. Forgets those that are over, or that a later one replaced. */
  async pending<T extends { key: string }>(read: () => Promise<T[]>): Promise<T[]> {
    const known = [...this.names];
    const pending = await read();
    const keys = new Set(pending.map(({ key }) => key));
    known.filter((name) => !keys.has(name)).forEach((name) => this.names.delete(name));
    return pending;
  }

  /** How many of these ended requests no notification named although the listener would have heard it. */
  takeMissed(ended: readonly string[]): number {
    return ended.filter((name) => !this.names.delete(name) && timeOf(name) > this.judgedAfter).length;
  }
}
