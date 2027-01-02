import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import type { AssetPriceChangeDto, AssetPriceDto, AssetPriceHistoryDto, AssetPriceReason } from './asset-price.dto';
import { priceFreshness } from './price-freshness';
import {
  PERIOD_SECONDS,
  PriceHistoryPeriod,
  PricePoint,
  downsample,
  parseCurrency,
  parsePeriod,
} from './price-history';
import {
  CONTRACT_QUOTE_FRESH_MS,
  PERIOD_FRESH_MS,
  PriceCurrency,
  QUOTE_FRESH_MS,
  SOURCE_FRESH_MS,
  SOURCE_OUTDATED_MS,
  isPrice,
} from './price-periods';
import { ContractQuoteRow, PriceQuoteRow, PriceSourceRow, PriceStore } from './price.store';

/** The keys the registry and `price_source` can hold; anything else is no asset and is not looked up. */
const ASSET_KEY = /^(test:)?[A-Za-z0-9][A-Za-z0-9.]{0,15}$/;

/** A history that starts at most this share of its period late covers the whole period: points are some steps apart. */
const WHOLE_PERIOD_TOLERANCE = 1 / 50;

/**
 * The price and the price history of every asset of the registry or listed in `price_source` (docs/asset-prices.md),
 * from the database only. A price that is not known is null with its reason, never 0.
 */
@Injectable()
export class AssetPriceService {
  constructor(private readonly store: PriceStore) {}

  /**
   * The current price of one unit of `asset` in every currency. Every code that needs a current price of an asset reads
   * it here. The current price of a real asset is `unknown` while only a simulated one is stored: an amount could be
   * computed with it. With `only`, the answer is that of this one currency: its state, reason and times, the other two
   * null. Answers 404 `AssetNotFound` for an asset that is not listed. The prices and the answer of the
   * contract they are derived from are read as one state of the database (`PriceStore.current`): the answer never
   * shows the prices of one answer of the contract beside another.
   *
   * With `testCoins` the price is asked for coins of a chain without value, such as an EVM chain that is simulated
   * (docs/evm-foundation.md, section 11): the answer is that of a test coin, so it has `testValue` true and answers a
   * simulated price as well. Only a caller that values nothing but such coins sets it.
   */
  async current(
    asset: string,
    now: number = Date.now(),
    only?: PriceCurrency,
    testCoins = false,
  ): Promise<AssetPriceDto> {
    const rows = ASSET_KEY.test(asset) ? await this.store.current(asset) : null;
    if (!rows) {
      throw walletError(404, 'AssetNotFound');
    }
    const quotes = rows.quotes.filter((row) => only === undefined || row.currency === only);
    const listed = testCoins ? { ...rows.listed, testValue: true } : rows.listed;
    return priceAnswer(asset, listed, quotes, rows.contract, now);
  }

  /**
   * The stored history of `asset`, downsampled, and its change from the first to the last stored point. A simulated
   * history is answered and marked: a chart computes no amount. `simulated` is set as soon as one stored point is, or the
   * current price in `currency`: a simulator that knows no mark for points still marks its current prices. Unless every
   * point has the mark, such a series may also hold real ones and has no change, because its two ends then say nothing
   * about each other.
   * The history is stale by the write time of its newest point, and by the source time under the limit of `current`: the
   * sync service writes the last price of a coin again and again, also when the source has no newer one.
   */
  async history(
    asset: string,
    rawCurrency: unknown,
    rawPeriod: unknown,
    now: number = Date.now(),
  ): Promise<AssetPriceHistoryDto> {
    const currency = parseCurrency(rawCurrency);
    const period = parsePeriod(rawPeriod);
    // The points and the current price they are judged with are of one state of the database.
    const { listed, series, quote } = await this.store.snapshot(async (store) => {
      const found = await this.listed(asset, store);
      const points = found.priceAsset === null ? null : await store.series(currency, period, found.priceAsset);
      const quotes = found.priceAsset === null || points === null ? [] : await store.quotes(found.priceAsset);
      return { listed: found, series: points, quote: quotes.find((row) => row.currency === currency) };
    });
    const { priceAsset, source, testValue } = listed;
    const base = { asset, currency, period, source, testValue };
    if (priceAsset === null || series === null) {
      const reason = priceAsset === null ? 'no_source' : 'not_synced';
      return { ...base, state: 'unknown', reason, points: [], change: null, simulated: false };
    }
    const newest = series.points[series.points.length - 1].time;
    const { simulated, hasChange, sourceTime } = historyBasis({ ...series, newest }, quote);
    const stale =
      priceFreshness(series.syncedAt, PERIOD_FRESH_MS[period], now).stale ||
      priceFreshness(sourceTime, SOURCE_FRESH_MS, now).stale;
    return {
      ...base,
      state: stale ? 'stale' : 'known',
      reason: null,
      points: downsample(series.points),
      change: hasChange ? changeOf(series.points, period, Math.floor(now / 1000)) : null,
      simulated,
    };
  }

  /** How `asset` is listed for prices, or 404 `AssetNotFound`. */
  async listed(asset: string, store: Pick<PriceStore, 'source'> = this.store): Promise<PriceSourceRow> {
    const listed = ASSET_KEY.test(asset) ? await store.source(asset) : null;
    if (!listed) {
      throw walletError(404, 'AssetNotFound');
    }
    return listed;
  }
}

/** The answer of the price route at `now` from the stored rows; `src/prices/asset-states.ts` asks it for two times. */
export function priceAnswer(
  asset: string,
  listed: PriceSourceRow,
  rows: readonly PriceQuoteRow[],
  contract: ContractQuoteRow | null,
  now: number,
): AssetPriceDto {
  const { source, testValue } = listed;
  // The answer of the contract that may be shown, and whether it says that the contract has no price now.
  const shown = contractShown(listed, contract, now);
  const contractPrice = shown?.price ? { price: shown.price, asset: shown.asset } : null;
  const hasNoPrice = shown !== null && shown.price === null;
  // A stored value that is no price (`isPrice`) is treated as not stored: it is never answered, as a number or as null
  // beside `known`.
  const stored = rows.filter((row) => isPrice(row.price));
  const allowed = stored.filter((row) => testValue || !row.simulated);
  // Beside a contract without a price no price derived from it is known, whatever is still stored.
  const usable = hasNoPrice ? [] : allowed.filter((row) => now - row.sourceTime.getTime() <= SOURCE_OUTDATED_MS);
  const priceIn = (currency: PriceCurrency) => usable.find((row) => row.currency === currency)?.price ?? null;
  // The times of the prices, or of those too old to be answered.
  const timed = usable.length > 0 ? usable : allowed;
  const syncedAt = oldest(timed.map((row) => row.syncedAt));
  const sourceTime = oldest(timed.map((row) => row.sourceTime));

  const fresh =
    syncedAt !== null &&
    sourceTime !== null &&
    !priceFreshness(syncedAt, syncLimitOf(source), now).stale &&
    !priceFreshness(sourceTime, SOURCE_FRESH_MS, now).stale;
  const contractState = hasNoPrice ? 'none' : contractPrice !== null ? 'known' : null;
  const reason = usable.length > 0 ? null : unknownReason(listed, stored, allowed, contractState);
  return {
    asset,
    state: reason !== null ? 'unknown' : fresh ? 'known' : 'stale',
    reason,
    source,
    chf: priceIn('chf'),
    eur: priceIn('eur'),
    usd: priceIn('usd'),
    contractPrice,
    sourceTime: sourceTime?.toISOString() ?? null,
    syncedAt: syncedAt?.toISOString() ?? null,
    simulated: (usable.length > 0 ? usable : stored).some((row) => row.simulated),
    testValue,
  };
}

/** Age of the last sync up to which a price of `source` counts as current. */
export const syncLimitOf = (source: PriceSourceRow['source']): number =>
  source === 'contract' ? CONTRACT_QUOTE_FRESH_MS : QUOTE_FRESH_MS;

/**
 * The answer of the contract in its quote asset, under the same rules as the prices in fiat; its `price` is null for a
 * contract that was read and has no price. Null where no answer may be shown: none is stored, it is simulated for a
 * real asset, or it is a day old.
 */
function contractShown(
  { quoteAsset, testValue }: PriceSourceRow,
  contract: ContractQuoteRow | null,
  now: number,
): { price: string | null; asset: string } | null {
  if (
    contract === null ||
    quoteAsset === null ||
    (contract.simulated && !testValue) ||
    now - contract.sourceTime.getTime() > SOURCE_OUTDATED_MS
  ) {
    return null;
  }
  return { price: contract.price, asset: quoteAsset };
}

/**
 * What the answer of a history rests on besides its points: whether it is simulated, whether its change can be told,
 * and the source time it is judged by. `newest` is the time of the newest point in Unix seconds, `quote` the current
 * price in the currency of the series.
 */
export function historyBasis(
  series: { newest: number; simulated?: 'all' | 'some' },
  quote: PriceQuoteRow | undefined,
): { simulated: boolean; hasChange: boolean; sourceTime: Date } {
  const simulated = series.simulated !== undefined || quote?.simulated === true;
  return {
    simulated,
    hasChange: !simulated || series.simulated === 'all',
    // A real current price says nothing about simulated points.
    sourceTime: quote && quote.simulated === simulated ? quote.sourceTime : new Date(series.newest * 1000),
  };
}

const oldest = (times: readonly Date[]): Date | null =>
  times.length > 0 ? new Date(Math.min(...times.map((time) => time.getTime()))) : null;

/**
 * Why no price can be answered: `rows` are the stored ones, `allowed` those that are not a withheld simulated price,
 * `contract` what the answer of the contract says: a price (`known`), that it has none (`none`), or nothing.
 */
function unknownReason(
  listed: PriceSourceRow,
  rows: readonly PriceQuoteRow[],
  allowed: readonly PriceQuoteRow[],
  contract: 'known' | 'none' | null,
): AssetPriceReason {
  if (listed.source === null) {
    return 'no_source';
  }
  if (contract === 'none') {
    return 'no_price';
  }
  if (contract === 'known') {
    return 'quote_unknown';
  }
  if (rows.length === 0) {
    return 'not_synced';
  }
  return allowed.length === 0 ? 'simulated' : 'outdated';
}

/** The change over a stored series (oldest first); null with fewer than two points. */
export function changeOf(
  points: readonly PricePoint[],
  period: PriceHistoryPeriod,
  nowSeconds: number,
): AssetPriceChangeDto | null {
  if (points.length < 2) {
    return null;
  }
  const first = points[0];
  const last = points[points.length - 1];
  // Without the digits only the binary subtraction adds.
  const absolute = Number((last.price - first.price).toPrecision(12));
  const percent = Math.round((last.price / first.price - 1) * 10_000) / 100;
  // Two finite prices can be so far apart that their ratio is none: then no change is told, rather than a null in it.
  if (!isPrice(first.price) || !isPrice(last.price) || !Number.isFinite(absolute) || !Number.isFinite(percent)) {
    return null;
  }
  return {
    absolute,
    percent,
    from: first.time,
    to: last.time,
    wholePeriod: nowSeconds >= wholePeriodFrom(first.time, period),
  };
}

/** From which second on a history that starts at `first` covers its whole period; `all` always does. */
export function wholePeriodFrom(first: number, period: PriceHistoryPeriod): number {
  const length = PERIOD_SECONDS[period];
  return length === null ? 0 : Math.ceil(first + length * (1 - WHOLE_PERIOD_TOLERANCE));
}
