import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { priceFreshness } from './price-freshness';
import { QUOTE_FRESH_MS } from './price-periods';
import { PriceStore } from './price.store';

export type PricesResponse = {
  /** Price of 1 BTC per currency (`chf`, `eur`, `usd`), as far as the sync service has it. */
  bitcoin: Record<string, number>;
  /** The oldest of the currencies' source times (each at most the time of its sync), ISO 8601. */
  sourceTime: string;
  /** The last successful sync of the oldest of these prices (also one that brought no newer price), ISO 8601. */
  syncedAt: string;
  ageSeconds: number;
  stale: boolean;
};

/**
 * `GET /v1/wallet/prices` from `price_quote` only. The sync service keeps the rows; this service reaches nothing
 * outside the database (docs/architecture-rule.md).
 */
@Injectable()
export class PricesService {
  constructor(private readonly store: PriceStore) {}

  /**
   * Answers 503 `PricesNotSynced` while the sync service has not written a price yet. A simulated price counts as none:
   * the answer names a rate, and a client could turn a fiat amount into real bitcoin with it.
   */
  async prices(now: number = Date.now()): Promise<PricesResponse> {
    const quotes = (await this.store.quotes()).filter((quote) => !quote.simulated);
    if (quotes.length === 0) {
      throw walletError(503, 'PricesNotSynced');
    }
    const bitcoin: Record<string, number> = {};
    for (const quote of quotes) {
      bitcoin[quote.currency] = quote.price;
    }
    const oldest = (pick: (quote: (typeof quotes)[number]) => Date) =>
      new Date(Math.min(...quotes.map((quote) => pick(quote).getTime())));
    const freshness = priceFreshness(
      oldest((quote) => quote.syncedAt),
      QUOTE_FRESH_MS,
      now,
    );
    return {
      bitcoin,
      sourceTime: oldest((quote) => quote.sourceTime).toISOString(),
      syncedAt: freshness.syncedAt,
      ageSeconds: freshness.ageSeconds,
      stale: freshness.stale,
    };
  }
}
