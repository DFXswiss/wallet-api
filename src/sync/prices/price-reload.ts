import { assetReloadKey } from '../../prices/asset-reload-key';
import type { AssetReloadReason, AssetReloadResult } from '../../prices/asset-reload.dto';
import { CONTRACT_QUOTE_FRESH_MS, PRICE_ASSET, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import { AnnouncedRequests } from '../announced-requests';
import type { Queryable } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { ContractPrice, ContractPriceStore, deriveContractPrice, derivedQuotes } from './contract-prices';
import type { ReloadBudget } from './history-budget';
import { CoinNotFoundError } from './http-json';
import {
  FreshAnswer,
  HISTORY_MAX_BYTES,
  MarketSource,
  QUOTE_MAX_BYTES,
  ReadAnswer,
  chartUrl,
  quotesUrl,
  readChart,
  readSource,
} from './market-source';
import { servesEveryCoin } from './price-config';
import { parseSimplePrice } from './price-parsers';
import { PERIOD_STEP_SECONDS, keepFrom, missingPoints } from './price-series';
import type { PriceSource, PriceWriter } from './price-writer';
import { SOURCE_CACHE_MS } from './source-requests';

export const PRICE_RELOAD_JOB = 'price-reload';
/** The safety net alone: every request starts a run. It reads the database, and the source only for a pending request. */
export const PRICE_RELOAD_INTERVAL_MS = 60_000;
/** What a payload of `ASSET_RELOAD_CHANNEL` begins with that is for this job. */
export const PRICE_RELOAD_PREFIX = 'price:';
/**
 * The cache of the price proxy: a reload that falls into it for a URL, whichever job or instance asked for that URL, is
 * not compared and ends as failed with `limit`.
 */
export { SOURCE_CACHE_MS };
/** So often a price of a contract is derived anew when what it was read from changed before it was stored. */
const DERIVE_TRIES = 3;
/** So many series are compared at a time: a source that hangs for one does not hold the others. */
const PARALLEL = 3;

/** A pending request and where the price of its asset comes from, by the keys of the price tables. */
export type PendingReload = {
  /** The name of the request: its ID and its time (`assetReloadKey`). */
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

/**
 * What the reloads of one run share: the one request for the current prices, once a reload of the run sent it. Its
 * answer keeps its read time, so a reload that waited in the queue stores its price for the time the answer was read.
 */
type Run = { quotes: Promise<FreshAnswer> | null };

const KEY = assetReloadKey('r');

const PAUSE_SECONDS = SOURCE_CACHE_MS / 1000;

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

  /**
   * Ends these requests and answers those it ended: one that a later request replaced meanwhile goes on. A request is
   * found by its ID, which no later one has, so the end of a replaced one never ends another that got its time.
   */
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
          store: Pick<ContractPriceStore, 'read' | 'accept' | 'dropQuotes'>;
          writer: Pick<PriceWriter, 'saveGuarded'>;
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
 * Requests for the same series share one comparison, and the reloads of one run share one request for the current prices
 * of every coin, the same the quote job sends. A series costs one more for its history. Each of the two is sent only
 * while no answer of its URL can be in the cache of the price proxy, whichever job or instance of the sync service asked
 * for that URL last (`SourceRequests`), and within the budget. A reload is only ever ended with what the source answered
 * to a request sent for it: where the cache or the budget allows none, it ends as failed with `limit`, and never as
 * unchanged from an answer that was read before. The price of a contract is derived anew from the stored state with the market
 * price just compared. What is new is stored like any other price, so the live event `assets` follows from the tables. A
 * request ends when its comparison is stored; a run that is cut off leaves it pending, and the next one compares again.
 */
export class PriceReloadJob implements SyncJob {
  readonly name = PRICE_RELOAD_JOB;
  readonly intervalMs = PRICE_RELOAD_INTERVAL_MS;
  readonly inHealth = false;
  private readonly now: () => number;
  private readonly announced = new AnnouncedRequests();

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
    const run: Run = { quotes: null };
    const work = async () => {
      while (queue.length > 0 && !stopping()) {
        await this.reload(queue.shift(), sources, run).catch((error: unknown) => errors.push(error));
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  /** Compares one series and ends its requests. */
  private async reload(group: readonly PendingReload[], sources: readonly PriceSource[], run: Run): Promise<void> {
    const { reloads, log } = this.deps;
    const outcome = await this.compare(group[0], sources, run);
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
    run: Run,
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
      () => this.comparePrice(asked, currency, sources, run),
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
    run: Run,
  ): Promise<void> {
    run.quotes ??= this.askQuotes(sources);
    const { body, readAt } = await run.quotes;
    const parsed = await failingAs('source_failed', async () =>
      parseSimplePrice(body, marketId, asset !== PRICE_ASSET, readAt.getTime()),
    );
    if (parsed) {
      const { quotes, sourceTime } = parsed;
      const { writer } = this.deps.source;
      // The answer was read for the requests of this run: its read time is the sync time the routes judge by.
      const syncedAt = await failingAs('not_stored', () => writer.saveQuotes([{ asset, quotes, sourceTime, readAt }]));
      // An answer with a read time is always stored; only a write that stored something is told.
      if (asset !== PRICE_ASSET && syncedAt !== null) {
        this.deps.stored?.(syncedAt);
      }
    }
    if (!parsed || parsed.missing.includes(currency)) {
      throw new ReloadFailure('no_price', `the price source has no price of ${asset} in ${currency}`);
    }
  }

  /**
   * Sends one request for a reload and answers what the source answered, with the time of the database at which it was
   * read. The request is begun in the record all jobs and instances share (`SourceRequests.beginFresh`): while an answer
   * of `url` may be in the cache of the proxy, whoever asked for it, or a request to it is under way, nothing is asked
   * and the failure is `limit`. So is it once the budget `grant` counts is used up. No answer read before stands in. A
   * request that was not sent or that failed leaves no note, so the next reload asks at once.
   *
   * The record only says when to ask. Whether the answer is the source's own says the answer (`CacheStatus`): only a
   * fresh one is compared. A hit is an answer read before, whatever filled the cache meanwhile (a regular job that
   * asked while this one waited, a request whose process stopped, another user of the proxy): the failure is `limit`.
   * A stale copy is the failure of the source: `source_failed`.
   */
  private async ask(url: URL, what: string, grant: () => Promise<boolean>, maxBytes: number): Promise<FreshAnswer> {
    const { requests } = this.deps.source;
    const claim = await requests.beginFresh(url);
    if (claim === null) {
      throw new ReloadFailure('limit', `${what} asked for less than ${PAUSE_SECONDS} s ago`);
    }
    // What ended the request is what is told; a note that cannot be taken back ends by itself (`SOURCE_REQUEST_MS`).
    const release = () => requests.failed(claim).catch(() => undefined);
    let isGranted: boolean;
    try {
      isGranted = await grant();
    } catch (error) {
      await release();
      throw error;
    }
    if (!isGranted) {
      await release();
      throw new ReloadFailure('limit', 'the requests for reloads of this day are used up');
    }
    let answer: ReadAnswer;
    try {
      answer = await readSource(this.deps.source, url, maxBytes);
    } catch (error) {
      await release();
      const reason = error instanceof CoinNotFoundError ? 'no_price' : 'source_failed';
      throw new ReloadFailure(reason, messageOf(error));
    }
    // Not a failure of the source: a record that cannot be written leaves the request pending.
    const readAt = await requests.answered(claim, answer.cache);
    // A fresh answer always has the time it was read at.
    if (answer.cache !== 'fresh' || readAt === null) {
      throw new ReloadFailure('limit', `${what} answered from the cache of the price proxy`);
    }
    return { ...answer, readAt };
  }

  /** Asks the source for the current prices of every coin, for the reloads of one run (`ask`). */
  private askQuotes(sources: readonly PriceSource[]): Promise<FreshAnswer> {
    const { source } = this.deps;
    const marketIds = sources.map(({ marketId }) => marketId);
    const url = quotesUrl(source.config, marketIds);
    return this.ask(url, 'the current prices were', () => source.budget.quotes(), QUOTE_MAX_BYTES);
  }

  /**
   * Stores the points of the source for the steps that have none, and answers how many there were. The history is asked
   * for under the rules of `ask`: that the series had no new point when any job last read it says nothing of the source
   * now.
   */
  private async compareHistory(asked: PriceSource, currency: PriceCurrency, period: PricePeriod): Promise<number> {
    const { source, log } = this.deps;
    const { writer } = source;
    const { asset, marketId } = asked;
    const series = `${asset}/${currency}/${period}`;
    const url = chartUrl(source.config, marketId, currency, period);
    const what = `the history of ${series} was`;
    const { body } = await this.ask(url, what, () => source.budget.history(), HISTORY_MAX_BYTES);
    const { points } = await failingAs('source_failed', async () =>
      readChart(body, asset, currency, period, log, this.now),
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
    return added;
  }

  /**
   * Derives the price of a contract anew from its stored state, which the EVM jobs keep with every block. What it read
   * may be replaced before it stores (`deriveContractPrice`); it then reads and derives again.
   */
  private async deriveContract(asset: string, currency: PriceCurrency): Promise<void> {
    const { store, writer } = this.deps.source.contracts;
    const derive = async (tries: number): Promise<ContractPrice> => {
      const read = await store.read();
      if (read?.asset !== asset) {
        throw new ReloadFailure('not_synced', `no state of the contract of ${asset} is stored`);
      }
      const written = await failingAs('not_stored', () => deriveContractPrice(store, writer, read));
      if (written !== 'replaced') {
        return read;
      }
      if (tries <= 1) {
        throw new ReloadFailure('not_stored', `the state of the contract of ${asset} changed with every read`);
      }
      return derive(tries - 1);
    };
    const contract = await derive(DERIVE_TRIES);
    if (this.now() - contract.time.getTime() > CONTRACT_QUOTE_FRESH_MS) {
      throw new ReloadFailure('source_failed', `the stored state of the contract of ${asset} is old`);
    }
    if (contract.price === null) {
      // The stored prices were taken back with the derivation above.
      const none = 'no equity, no shares or a price of zero';
      throw new ReloadFailure('no_price', `the contract of ${asset} has no price: ${none}`);
    }
    if (!contract.rates.some((entry) => entry.currency === currency)) {
      throw new ReloadFailure('no_price', `no market price to convert ${asset} in ${currency}`);
    }
    // Asked of the derivation itself, for every currency: where one product is no price it stored none at all and took
    // the stored ones back, also that of the currency asked for, whose own product may be a price.
    if (derivedQuotes(contract).dropped.length > 0) {
      const none = 'is not a positive finite number: none is stored';
      throw new ReloadFailure('no_price', `a price derived for ${asset} ${none}`);
    }
  }
}
