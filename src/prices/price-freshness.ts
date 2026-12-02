/** How fresh a stored price is, as the endpoints name it. */
export type PriceFreshness = {
  /** When the sync service wrote the price, ISO 8601. */
  syncedAt: string;
  /** Whole seconds since then, never negative. */
  ageSeconds: number;
  /** True once the price is older than its limit; it is still answered, with its age. */
  stale: boolean;
  /** Seconds the answer may still be cached: what is left of the limit, 0 once stale. */
  maxAgeSeconds: number;
};

export function priceFreshness(syncedAt: Date, freshMs: number, now: number = Date.now()): PriceFreshness {
  const ageMs = Math.max(0, now - syncedAt.getTime());
  return {
    syncedAt: syncedAt.toISOString(),
    ageSeconds: Math.floor(ageMs / 1000),
    stale: ageMs > freshMs,
    maxAgeSeconds: Math.max(0, Math.floor((freshMs - ageMs) / 1000)),
  };
}
