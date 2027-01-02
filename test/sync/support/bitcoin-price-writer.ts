import { PRICE_ASSET, PriceCurrency, PricePeriod } from '../../../src/prices/price-periods';
import type { Quote, SeriesPoint } from '../../../src/sync/prices/price-parsers';
import { PriceWriter, TransactionalDb } from '../../../src/sync/prices/price-writer';

/** The price writer of the sync service for the prices of Bitcoin alone; `prices` is the writer itself. */
export class BitcoinPriceWriter {
  readonly prices: PriceWriter;

  constructor(db: TransactionalDb, simulated?: boolean) {
    this.prices = new PriceWriter(db, simulated);
  }

  saveQuotes(quotes: readonly Quote[], sourceTime: Date): Promise<Date | null> {
    return this.prices.saveQuotes([{ asset: PRICE_ASSET, quotes, sourceTime }]);
  }

  series(currency: PriceCurrency, period: PricePeriod): Promise<SeriesPoint[]> {
    return this.prices.series(PRICE_ASSET, currency, period);
  }

  addPoints(currency: PriceCurrency, period: PricePeriod, points: readonly SeriesPoint[], step: number): Promise<void> {
    return this.prices.addPoints(PRICE_ASSET, currency, period, points, step);
  }

  prune(currency: PriceCurrency, period: PricePeriod, from: number, within: number): Promise<void> {
    return this.prices.prune(PRICE_ASSET, currency, period, from, within);
  }
}
