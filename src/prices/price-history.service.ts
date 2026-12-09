import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { PriceFreshness, priceFreshness } from './price-freshness';
import {
  PriceHistoryCurrency,
  PriceHistoryPeriod,
  PricePoint,
  downsample,
  parseCurrency,
  parsePeriod,
} from './price-history';
import { PERIOD_FRESH_MS } from './price-periods';
import { PriceStore } from './price.store';

export type PriceSeries = {
  /** The whole stored series, oldest first, not downsampled. */
  points: PricePoint[];
  /** Write time of the newest point of the series; a point filled from the source counts at its own time. */
  syncedAt: Date;
};

export type PriceHistoryResult = {
  /** At most `MAX_HISTORY_POINTS` points, oldest first. */
  points: PricePoint[];
  freshness: PriceFreshness;
};

/**
 * BTC price history per (currency, period) from `price_point`, which the sync service keeps (docs/sync-migration-plan.md,
 * step 4). This service reaches nothing outside the database.
 */
@Injectable()
export class PriceHistoryService {
  constructor(private readonly store: PriceStore) {}

  /** The public route: validates the query, then answers the downsampled series with its freshness. */
  async history(rawCurrency: unknown, rawPeriod: unknown, now: number = Date.now()): Promise<PriceHistoryResult> {
    const currency = parseCurrency(rawCurrency);
    const period = parsePeriod(rawPeriod);
    const series = await this.series(currency, period);
    return {
      points: downsample(series.points),
      freshness: priceFreshness(series.syncedAt, PERIOD_FRESH_MS[period], now),
    };
  }

  /** The whole stored series. Answers 503 `PricesNotSynced` while the sync service has not written it yet. */
  async series(currency: PriceHistoryCurrency, period: PriceHistoryPeriod): Promise<PriceSeries> {
    const stored = await this.store.series(currency, period);
    if (!stored) {
      throw walletError(503, 'PricesNotSynced');
    }
    return stored;
  }
}
