/**
 * Counts events per key in a sliding window in the memory of one process. `take` records an event and answers false
 * once the key already has `limit` events in the last `windowMs`; a refused event is not recorded. At most `maxKeys`
 * keys are kept; beyond that the least recently used key is dropped.
 */
export class SlidingWindowLimiter {
  private readonly events = new Map<string, number[]>();

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    readonly maxKeys: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1 || !(windowMs > 0) || !Number.isSafeInteger(maxKeys) || maxKeys < 1) {
      throw new Error('SlidingWindowLimiter needs a positive limit, window, and key count');
    }
  }

  get size(): number {
    return this.events.size;
  }

  take(key: string): boolean {
    const now = this.now();
    const since = now - this.windowMs;
    const recent = (this.events.get(key) ?? []).filter((time) => time > since);
    // Re-inserting moves the key to the end of the Map, which keeps it in least-recently-used order.
    this.events.delete(key);
    if (recent.length >= this.limit) {
      this.events.set(key, recent);
      return false;
    }
    recent.push(now);
    this.events.set(key, recent);
    this.evict();
    return true;
  }

  /**
   * Milliseconds until `take` for the key can succeed again: 0 while the key has fewer than `limit` events in the
   * window, else the time until its oldest counted event leaves the window.
   */
  retryAfterMs(key: string): number {
    const since = this.now() - this.windowMs;
    const recent = (this.events.get(key) ?? []).filter((time) => time > since);
    if (recent.length < this.limit) {
      return 0;
    }
    return recent[recent.length - this.limit] - since;
  }

  /** Drops the least recently used keys (the front of the Map) until at most `maxKeys` remain. */
  private evict(): void {
    for (const key of this.events.keys()) {
      if (this.events.size <= this.maxKeys) {
        break;
      }
      this.events.delete(key);
    }
  }
}
