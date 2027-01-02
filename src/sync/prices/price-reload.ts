import { microsecondsOf } from '../../database/microseconds';
import type { AssetReloadReason, AssetReloadResult } from '../../prices/asset-reload.dto';
import { CONTRACT_QUOTE_FRESH_MS, PRICE_ASSET, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import { AnnouncedRequests } from '../announced-requests';
import type { Queryable } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { ContractPriceStore, deriveContractPrice } from './contract-prices';
import type { ReloadBudget } from './history-budget';
import { CoinNotFoundError } from './http-json';
import { MarketSource, askChart, askQuotes } from './market-source';
import { servesEveryCoin } from './price-config';
import { parseSimplePrice } from './price-parsers';
import { PERIOD_STEP_SECONDS, keepFrom, missingPoints } from './price-series';
import type { PriceSource, PriceWriter } from './price-writer';

export const PRICE_RELOAD_JOB = 'price-reload';
/** The safety net alone: every request starts a run. It reads the database, and the source only for a pending request. */
export const PRICE_RELOAD_INTERVAL_MS = 60_000;
/** What a payload of `ASSET_RELOAD_CHANNEL` begins with that is for this job. */
export const PRICE_RELOAD_PREFIX = 'price:';
/**
 * How long the price proxy answers the same request from its cache. The same thing is not asked again within it: the
 * answer would be the same.
 */
export const SOURCE_CACHE_MS = 60_000;
/** So many series are compared at a time: a source that hangs for one does not hold the others. */
const PARALLEL = 3;

/** A pending request and where the price of its asset comes from, by the keys of the price tables. */
export type PendingReload = {
  /** The time of the request, which names it (migration `1799561500000-AssetReload`). */
  key: string;
  currency: PriceCurrency;
  period: PricePeriod;
  /** Null for an asset without a price. */
  priceAsset: string | null;
  source: 'market' | 'contract' | null;
  /** What the price of a contract is converted with. */
  quoteAsset: string | null;
};

type Outcome = { result: AssetReloadResult; reason: AssetReloadReason | null };

/** An answer with the current prices, when it was read from the source, and whether the quote job read it. */
type ReadQuotes = { body: unknown; readAt: number; polled: boolean };
/** A request for the current prices, when it began, and whether its answer is there. */
type AskedQuotes = { answer: Promise<ReadQuotes>; at: number; answered: boolean };

const KEY = microsecondsOf('r."requested_at"');

/** The requests for the part `price` in `asset_reload`. */
export class PriceReloadStore {
  constructor(private readonly db: Queryable) {}

  pending(): Promise<PendingReload[]> {
    return this.db.query(
      `SELECT ${KEY} AS "key", r."currency", r."period", s."price_asset" AS "priceAsset", s."source",
         q."price_asset" AS "quoteAsset"
       FROM "asset_reload" AS r
       LEFT JOIN "price_source" AS s ON s."asset" = r."asset"
       LEFT JOIN "price_source" AS q ON q."asset" = s."quote_asset"
       WHERE r."part" = 'price' AND r."done_at" IS NULL ORDER BY r."requested_at"`,
    );
  }

  /** Ends these requests and answers those it ended: one that a later request replaced meanwhile goes on. */
  async end(keys: readonly string[], { result, reason }: Outcome): Promise<string[]> {
    const rows: { key: string }[] = await this.db.query(
      `UPDATE "asset_reload" AS r SET "done_at" = now(), "result" = $2, "reason" = $3
       WHERE r."part" = 'price' AND r."done_at" IS NULL AND ${KEY} = ANY($1::text[]) RETURNING ${KEY} AS "key"`,
      [keys, result, reason],
    );
    return rows.map(({ key }) => key);
  }
}

export type PriceReloadDependencies = {
  reloads: Pick<PriceReloadStore, 'pending' | 'end'>;
  /** Null where no price source is configured: every reload then ends as failed with `no_source`. */
  source:
    | (MarketSource & {
        writer: Pick<PriceWriter, 'sources' | 'quoteState' | 'saveQuotes' | 'series' | 'addPoints' | 'dropOtherSource'>;
        budget: ReloadBudget;
        /** The prices of contracts; `writer` marks them as simulated where the chain is. */
        contracts: {
          store: Pick<ContractPriceStore, 'read' | 'save'>;
          writer: Pick<PriceWriter, 'saveQuotes'>;
        };
      })
    | null;
  log: Pick<SyncLogger, 'warn'>;
  /** Prices of the assets but Bitcoin were stored with this sync time. */
  stored?(syncedAt: Date): void;
  /** Whether the service is stopping: what is not begun then waits for the next start. */
  stopping(): boolean;
  now?: () => number;
};

/** Ends a comparison as failed with a reason the user is told. Any other error leaves the request pending. */
class ReloadFailure extends Error {
  constructor(
    readonly reason: AssetReloadReason,
    message: string,
  ) {
    super(message);
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A failure of `work` is one of this reason, unless it says its own. */
async function failingAs<T>(reason: AssetReloadReason, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof ReloadFailure ? error : new ReloadFailure(reason, messageOf(error));
  }
}

/**
 * Compares the price and the history an account asked to reload with their source (docs/asset-prices.md, "Reload"). It
 * runs when wallet-api stored a request (`requested`); its interval and every connect of the listener are the safety net,
 * and a request it ends although no notification named it is logged as missed.
 *
 * Requests for the same series share one comparison. A market price costs at most one request for the current prices of
 * every coin, the same the quote job sends, and one for the history, each at most once within `SOURCE_CACHE_MS` and within
 * the budget. The price of a contract is derived anew from the stored state with the market price just compared. What is
 * new is stored like any other price, so the live event `assets` follows from the tables. A request ends when its
 * comparison is stored; a run that is cut off leaves it pending, and the next one compares again.
 */
export class PriceReloadJob implements SyncJob {
  readonly name = PRICE_RELOAD_JOB;
  readonly intervalMs = PRICE_RELOAD_INTERVAL_MS;
  readonly inHealth = false;
  private readonly now: () => number;
  private readonly announced = new AnnouncedRequests();
  /** The newest answer to the request of the quote job. */
  private polled: { body: unknown; at: number } | null = null;
  /** The last request of this job for the current prices. */
  private quotes: AskedQuotes | null = null;
  /** When the history of each series was last compared. */
  private readonly compared = new Map<string, number>();

  constructor(private readonly deps: PriceReloadDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** The listener connected at this time of the database. */
  listening(at: string): void {
    this.announced.listening(at);
  }

  /** wallet-api stored the request `key`. */
  requested(key: string): void {
    this.announced.announce(key);
  }

  /** The quote job got this answer: it stands in once the budget has no request for the current prices left. */
  answered(body: unknown): void {
    this.polled = { body, at: this.now() };
  }

  async run(): Promise<void> {
    const { reloads, source, stopping } = this.deps;
    const pending = await this.announced.pending(() => reloads.pending());
    if (pending.length === 0) {
      return;
    }
    const groups = new Map<string, PendingReload[]>();
    for (const reload of pending) {
      const series = `${reload.priceAsset}/${reload.currency}/${reload.period}`;
      groups.set(series, [...(groups.get(series) ?? []), reload]);
    }
    const listed = source === null ? [] : await source.writer.sources();
    const sources = listed.filter(({ asset }) => asset === PRICE_ASSET || servesEveryCoin(source.config));
    const queue = [...groups.values()];
    const errors: unknown[] = [];
    const work = async () => {
      while (queue.length > 0 && !stopping()) {
        await this.reload(queue.shift(), sources).catch((error: unknown) => errors.push(error));
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  /** Compares one series and ends its requests. */
  private async reload(group: readonly PendingReload[], sources: readonly PriceSource[]): Promise<void> {
    const { reloads, log } = this.deps;
    const outcome = await this.compare(group[0], sources);
    const ended = await reloads.end(
      group.map(({ key }) => key),
      outcome,
    );
    // Judged last: a notification that arrived while this run was in flight was not missed.
    const missed = this.announced.takeMissed(ended);
    if (missed > 0) {
      log.warn('price reload event missed', { job: this.name, reloads: missed });
    }
  }

  private async compare(
    { priceAsset, source, quoteAsset, currency, period }: PendingReload,
    sources: readonly PriceSource[],
  ): Promise<Outcome> {
    const market = sources.find(({ asset }) => asset === priceAsset);
    const asked = market ?? sources.find(({ asset }) => source === 'contract' && asset === quoteAsset);
    if (!asked) {
      return { result: 'failed', reason: 'no_source' };
    }
    const { writer } = this.deps.source;
    const before = await writer.quoteState(priceAsset);
    let added = 0;
    const steps = [
      () => this.comparePrice(asked, currency, sources),
      market
        ? async () => {
            added = await this.compareHistory(market, currency, period);
          }
        : () => this.deriveContract(priceAsset, currency),
    ];
    // Each is tried whatever became of the other; the first failure is the one the user is told.
    let reason: AssetReloadReason | null = null;
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        if (!(error instanceof ReloadFailure)) {
          throw error;
        }
        reason ??= error.reason;
        const fields = { asset: priceAsset, currency, period, reason: error.reason, error: error.message };
        this.deps.log.warn('reload of an asset failed', fields);
      }
    }
    if (reason !== null) {
      return { result: 'failed', reason };
    }
    const isChanged = added > 0 || (await writer.quoteState(priceAsset)) !== before;
    return { result: isChanged ? 'changed' : 'unchanged', reason: null };
  }

  /** Stores the current price of a market asset as the source answers it now. */
  private async comparePrice(
    { asset, marketId }: PriceSource,
    currency: PriceCurrency,
    sources: readonly PriceSource[],
  ): Promise<void> {
    const { body, readAgoMs } = await this.currentQuotes(sources);
    const parsed = await failingAs('source_failed', async () =>
      parseSimplePrice(body, marketId, asset !== PRICE_ASSET, this.now()),
    );
    if (parsed) {
      const { quotes, sourceTime } = parsed;
      const { writer } = this.deps.source;
      const prices = [{ asset, quotes, sourceTime }];
      // Only an answer of the source renews the sync time, by which the routes judge a price as fresh: an answer that
      // was read earlier is stored with the time it was read.
      const syncedAt = await failingAs('not_stored', () =>
        readAgoMs === null ? writer.saveQuotes(prices) : writer.saveQuotes(prices, undefined, readAgoMs),
      );
      if (asset !== PRICE_ASSET) {
        this.deps.stored?.(syncedAt);
      }
    }
    if (!parsed || parsed.missing.includes(currency)) {
      throw new ReloadFailure('no_price', `the price source has no price of ${asset} in ${currency}`);
    }
  }

  /**
   * The current prices of every coin, not older than `SOURCE_CACHE_MS`. Reloads that run at once share one request.
   * `readAgoMs` is null for the reloads that waited for the answer of that request, and else how long ago the answer
   * was read: by an earlier reload, or by the quote job.
   */
  private async currentQuotes(sources: readonly PriceSource[]): Promise<{ body: unknown; readAgoMs: number | null }> {
    if (this.quotes === null || this.now() - this.quotes.at >= SOURCE_CACHE_MS) {
      const asking: AskedQuotes = { answer: this.askQuotes(sources), at: this.now(), answered: false };
      const answered = () => {
        asking.answered = true;
      };
      asking.answer.then(answered, answered);
      this.quotes = asking;
    }
    const asked = this.quotes;
    // Read before the wait: whoever finds the answer there did not ask the source for it.
    const waited = !asked.answered;
    try {
      const { body, readAt, polled } = await asked.answer;
      return { body, readAgoMs: waited && !polled ? null : Math.max(0, this.now() - readAt) };
    } catch (error) {
      // A reload after a failure asks again.
      if (this.quotes === asked) {
        this.quotes = null;
      }
      throw error;
    }
  }

  private async askQuotes(sources: readonly PriceSource[]): Promise<ReadQuotes> {
    const { source } = this.deps;
    if (await source.budget.quotes()) {
      const body = await failingAs('source_failed', () =>
        askQuotes(
          source,
          sources.map(({ marketId }) => marketId),
        ),
      );
      return { body, readAt: this.now(), polled: false };
    }
    if (this.polled !== null && this.now() - this.polled.at < SOURCE_CACHE_MS) {
      // It has an age already, so the next reload looks for a newer one.
      this.quotes = null;
      return { body: this.polled.body, readAt: this.polled.at, polled: true };
    }
    throw new ReloadFailure('limit', 'the requests for reloads of this day are used up');
  }

  /** Stores the points of the source for the steps that have none, and answers how many there were. */
  private async compareHistory(asked: PriceSource, currency: PriceCurrency, period: PricePeriod): Promise<number> {
    const { source, log } = this.deps;
    const { writer } = source;
    const { asset } = asked;
    const series = `${asset}/${currency}/${period}`;
    const at = this.now();
    if (at - (this.compared.get(series) ?? -Infinity) < SOURCE_CACHE_MS) {
      return 0;
    }
    if (!(await source.budget.history())) {
      throw new ReloadFailure('limit', 'the requests for reloads of this day are used up');
    }
    const { points } = await failingAs('source_failed', () =>
      askChart(source, asked, currency, period, log, this.now).catch((error: unknown) => {
        throw error instanceof CoinNotFoundError ? new ReloadFailure('no_price', error.message) : error;
      }),
    );
    if (points.length === 0) {
      throw new ReloadFailure('no_price', `the price source has no history of ${asset}`);
    }
    const nowSeconds = Math.floor(this.now() / 1000);
    // A point from before the period would be dropped again by the history job, and no reload would end as unchanged.
    const from = keepFrom(period, nowSeconds) ?? 0;
    const answered = points.filter(({ time }) => time > from);
    const step = PERIOD_STEP_SECONDS[period];
    const added = await failingAs('not_stored', async () => {
      await writer.dropOtherSource(asset, currency, period);
      const missing = missingPoints(await writer.series(asset, currency, period), answered, step, nowSeconds);
      await writer.addPoints(asset, currency, period, missing, step);
      return missing.length;
    });
    this.compared.set(series, at);
    return added;
  }

  /** Derives the price of a contract anew from its stored state, which the EVM jobs keep with every block. */
  private async deriveContract(asset: string, currency: PriceCurrency): Promise<void> {
    const { store, writer } = this.deps.source.contracts;
    const contract = await store.read();
    if (contract?.asset !== asset) {
      throw new ReloadFailure('not_synced', `no state of the contract of ${asset} is stored`);
    }
    await failingAs('not_stored', () => deriveContractPrice(store, writer, contract));
    if (this.now() - contract.time.getTime() > CONTRACT_QUOTE_FRESH_MS) {
      throw new ReloadFailure('source_failed', `the stored state of the contract of ${asset} is old`);
    }
    if (!contract.rates.some((rate) => rate.currency === currency)) {
      throw new ReloadFailure('no_price', `no market price to convert ${asset} in ${currency}`);
    }
  }
}
