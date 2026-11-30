import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../common/wallet-error';
import { SafeFetchService } from '../outbound/safe-fetch.service';
import {
  PERIOD_DAYS,
  PERIOD_TTL_MS,
  PRICE_HISTORY_MAX_BYTES,
  PriceHistoryCurrency,
  PriceHistoryPeriod,
  PricePoint,
  downsample,
  fillHistoryTemplate,
  parseCurrency,
  parseMarketChart,
  parsePeriod,
} from './price-history';
import { resolvePriceSource } from './price-source';

export type PriceSeries = {
  /** The whole parsed series, oldest first, not downsampled. */
  points: PricePoint[];
  /** Epoch milliseconds at which the cached series expires. */
  expiresAt: number;
};

export type PriceHistoryResult = {
  /** At most `MAX_HISTORY_POINTS` points, oldest first. */
  points: PricePoint[];
  /** Seconds the answer may still be cached (the remaining lifetime of the cached series). */
  maxAgeSeconds: number;
};

/**
 * BTC price history per (currency, period) from `WALLET_PRICE_HISTORY_URL`. Each series is cached in this process for
 * its period's TTL; concurrent requests for a series that is not cached share one source request. A failed request
 * is not cached.
 */
@Injectable()
export class PriceHistoryService {
  private readonly cache = new Map<string, PriceSeries>();
  private readonly inflight = new Map<string, Promise<PriceSeries>>();

  constructor(
    private readonly config: ConfigService,
    private readonly safeFetch: SafeFetchService,
  ) {}

  /** The public route: validates the query, then answers the downsampled series. */
  async history(rawCurrency: unknown, rawPeriod: unknown): Promise<PriceHistoryResult> {
    const currency = parseCurrency(rawCurrency);
    const period = parsePeriod(rawPeriod);
    const series = await this.series(currency, period);
    return {
      points: downsample(series.points),
      maxAgeSeconds: Math.max(0, Math.ceil((series.expiresAt - Date.now()) / 1000)),
    };
  }

  /**
   * The whole cached series. Answers 503 `PriceSourceNotConfigured` while the source is unset or not allow-listed
   * (checked before the cache, so a configuration change takes effect at once), and 502 `OutboundRequestFailed` when
   * the source fails or answers something malformed.
   */
  async series(currency: PriceHistoryCurrency, period: PriceHistoryPeriod): Promise<PriceSeries> {
    const source = this.source(currency, period);
    const key = `${currency}:${period}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached;
    }
    const running = this.inflight.get(key);
    if (running) {
      return running;
    }
    const request = this.load(source.url, source.hosts, period).then((series) => {
      this.cache.set(key, series);
      return series;
    });
    this.inflight.set(key, request);
    try {
      return await request;
    } finally {
      this.inflight.delete(key);
    }
  }

  /**
   * Throws 503 `PriceSourceNotConfigured` while the history source for (currency, period) is unset or not
   * allow-listed. Lets a caller refuse before it starts other outbound requests.
   */
  assertConfigured(currency: PriceHistoryCurrency, period: PriceHistoryPeriod): void {
    this.source(currency, period);
  }

  private source(currency: PriceHistoryCurrency, period: PriceHistoryPeriod) {
    return resolvePriceSource(
      fillHistoryTemplate(this.config.get<string>('WALLET_PRICE_HISTORY_URL'), currency, PERIOD_DAYS[period]),
      this.config.get<string>('WALLET_PRICE_HOSTS'),
    );
  }

  private async load(url: URL, hosts: ReadonlySet<string>, period: PriceHistoryPeriod): Promise<PriceSeries> {
    let body: unknown;
    try {
      body = await this.safeFetch.fetchJson(url.toString(), {
        allowedContentTypes: ['application/json'],
        allowedHosts: hosts,
        maxBytes: PRICE_HISTORY_MAX_BYTES,
      });
    } catch {
      // A refused redirect or an unresolvable host is a failure of the configured source, not of the client request.
      throw walletError(502, 'OutboundRequestFailed');
    }
    const points = parseMarketChart(body);
    return { points, expiresAt: Date.now() + PERIOD_TTL_MS[period] };
  }
}
