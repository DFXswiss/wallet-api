import { CONTRACTS } from '../../deuro-frankencoin/contracts';
import {
  PRICE_CURRENCIES,
  PRICE_PERIODS,
  PriceCurrency,
  SOURCE_OUTDATED_MS,
  isPrice,
} from '../../prices/price-periods';
import type { Queryable } from '../database';
import type { JobEvent, SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { HOLE_STEPS, PERIOD_STEP_SECONDS, keepFrom } from './price-series';
import type { DerivedQuotes, PriceWriter } from './price-writer';

export const CONTRACT_PRICE_JOB = 'price-contracts';

/**
 * The events that start a run: a contract state was stored, told by the time of its block and the mark of the state, or
 * the market prices were, told by the time of their sync, both times in ms.
 */
export const CONTRACT_STATE_EVENT = 'state';
export const MARKET_PRICES_EVENT = 'prices';

/** The safety net alone, beside the two events. */
export const CONTRACT_PRICE_INTERVAL_MS = 10 * 60 * 1000;

/** How many events without a stored input are kept: those of market prices that are not in the rates go on for good. */
const EVENTS_KEPT = 100;

/** The stored market price of the asset a contract counts in. */
export type ContractRate = { currency: PriceCurrency; price: number; sourceTime: Date; syncedAt: Date };

/** The state a contract had at `time`, the time of its block, and the rates to convert its price. */
export type ContractPrice = {
  /** The key in the price tables. */
  asset: string;
  /**
   * Exact, in the quote asset. Null while the contract has no price: without equity or without shares `price()`
   * answers a constant that is none, and a price that is not a positive finite number is none either.
   */
  price: string | null;
  time: Date;
  /**
   * What tells this state from any other of the same block time (`contractStateMark`): a block that took the place of
   * another has its timestamp and may have another state.
   */
  mark: string;
  rates: readonly ContractRate[];
};

/** The mark of a state of FPS: its price, its equity and its shares, each in the smallest unit. */
export const contractStateMark = (state: { price: bigint; equity: bigint; totalSupply: bigint }): string =>
  [state.price, state.equity, state.totalSupply].join(':');

/**
 * The event of a stored state of FPS: the time of its block, and the mark of `state`, the state the run stored. Without
 * `state` the stored one is that of a later block, which the run that tells of it did not read: the event then stands
 * for whatever is stored for its time.
 */
export const contractStateEvent = (
  blockTime: Date,
  state?: { price: bigint; equity: bigint; totalSupply: bigint },
): JobEvent => ({
  name: CONTRACT_STATE_EVENT,
  at: blockTime.getTime(),
  ...(state ? { mark: contractStateMark(state) } : {}),
});

/** Transaction-scoped lock under which a price of a contract is derived and stored. */
export const CONTRACT_PRICE_ADVISORY_LOCK = 481201070;

/** What became of a derivation (`ContractPriceStore.accept`). */
export type ContractWrite = 'stored' | 'replaced' | 'older';

/** Everything a price is derived from, as one text that differs exactly when one of it does. */
const stateOf = ({ asset, price, mark, time, rates }: ContractPrice): string =>
  JSON.stringify([
    asset,
    price,
    mark,
    time.getTime(),
    rates.map((rate) => [rate.currency, rate.price, rate.sourceTime.getTime(), rate.syncedAt.getTime()]),
  ]);

/** An amount in the smallest unit as an exact decimal, without trailing zeros. */
export function toDecimal(amount: string, decimals: number): string {
  const digits = amount.padStart(decimals + 1, '0');
  const point = digits.length - decimals;
  const fraction = digits.slice(point).replace(/0+$/, '');
  return fraction === '' ? digits.slice(0, point) : `${digits.slice(0, point)}.${fraction}`;
}

/**
 * The prices of contracts the sync service has read already (docs/asset-prices.md, "Contract"): that of FPS, which
 * `evm.Ethereum.deuro-frankencoin` stores in `frankencoin_state`. Nothing is asked for here.
 */
export class ContractPriceStore {
  /** `simulated`: the stored state is that of the EVM simulator. */
  constructor(
    private readonly db: Queryable,
    private readonly simulated: boolean,
  ) {}

  /**
   * The stored state of FPS with the current real market prices of ZCHF; null while no state is stored. Its price in
   * ZCHF is null while the contract has no price, and this statement alone decides that, before anything is stored: no
   * equity, no shares (`price()` then answers a constant that is none, so a price of exactly one ZCHF with equity and
   * shares is a price), or a stored price that is not a positive finite number (equity divided by the shares rounds
   * down to zero). All of them are stored and answered alike. A rate that is a day old is left out: the price derived
   * from it is outdated as well.
   */
  read(): Promise<ContractPrice | null> {
    return this.readWith(this.db);
  }

  private async readWith(db: Queryable): Promise<ContractPrice | null> {
    const rows: {
      asset: string;
      price: string;
      decimals: number;
      empty: boolean;
      mark: string;
      time: Date;
      currency: PriceCurrency | null;
      rate: number;
      source_time: Date;
      synced_at: Date;
    }[] = await db.query(
      `SELECT s."price_asset" AS "asset", f."price"::text AS "price", s."contract_decimals" AS "decimals",
         NOT (f."equity" > 0 AND f."total_supply" > 0 AND f."price" > 0 AND f."price" < 'Infinity'::numeric)
           AS "empty",
         concat_ws(':', f."price"::text, f."equity"::text, f."total_supply"::text) AS "mark",
         f."block_time" AS "time", q."currency", q."price" AS "rate", q."source_time", q."synced_at"
       FROM "frankencoin_state" AS f
       CROSS JOIN (SELECT DISTINCT "price_asset", "contract_decimals", "quote_asset" FROM "price_source"
             WHERE "contract_network" = 'Ethereum' AND "contract_address" = $1) AS s
       LEFT JOIN "price_source" AS r ON r."asset" = s."quote_asset"
       LEFT JOIN "price_quote" AS q ON q."asset" = r."price_asset" AND NOT q."simulated" AND q."currency" = ANY($2)
         AND q."source_time" > now() - $3 * interval '1 millisecond'
       ORDER BY q."currency"`,
      [CONTRACTS.fps.address, PRICE_CURRENCIES, SOURCE_OUTDATED_MS],
    );
    if (rows.length === 0) {
      return null;
    }
    const [{ asset, price, decimals, empty, mark, time }] = rows;
    return {
      asset,
      price: empty ? null : toDecimal(price, decimals),
      time: new Date(time),
      mark,
      rates: rows.flatMap(({ currency, rate, source_time, synced_at }) =>
        currency === null
          ? []
          : [{ currency, price: Number(rate), sourceTime: new Date(source_time), syncedAt: new Date(synced_at) }],
      ),
    };
  }

  /**
   * Decides in the transaction `tx` whether what is derived from `contract` may be stored, and stores the answer of the
   * contract in its quote asset when it may (`stored`). It takes the lock of the derivations, so one decides and stores
   * at a time, also in two instances of the sync service.
   *
   * - `replaced`: the stored state or a market price is no longer what `contract` was read with. A derivation that read
   *   earlier and stores later would else put an older price over the one derived from the newer state, also where both
   *   have the same source time, that of the market price.
   * - `older`: the answer of the contract that is stored is of a later block, so the stored state went back.
   *
   * `stored` says that the row of `price_contract_quote` now is the answer of `contract`, so the prices derived from it
   * and the answer they are shown with are written together or not at all. The state that is stored is the one the EVM
   * job holds for the current block, so an answer of the same block time with another price replaces the stored one: a
   * block that took the place of another with the same time. The same answer again is `stored` and changes nothing
   * there: its market price may be newer.
   *
   * A state without a price is stored as such, with a price of null: the row then says that the contract was read and
   * has none, which is another thing than a contract that was never read.
   */
  async accept(tx: Queryable, contract: ContractPrice): Promise<ContractWrite> {
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [CONTRACT_PRICE_ADVISORY_LOCK]);
    const current = await this.readWith(tx);
    if (current === null || stateOf(current) !== stateOf(contract)) {
      return 'replaced';
    }
    const { asset, price, time } = contract;
    const [{ same }]: { same: boolean }[] = await tx.query(
      `WITH "written" AS (
         INSERT INTO "price_contract_quote" AS c ("price_asset", "price", "source_time", "synced_at", "simulated")
         VALUES ($1, $2::numeric, least($3::timestamptz, now()), now(), $4)
         ON CONFLICT ("price_asset") DO UPDATE SET "price" = EXCLUDED."price", "source_time" = EXCLUDED."source_time",
           "synced_at" = EXCLUDED."synced_at", "simulated" = EXCLUDED."simulated"
         WHERE c."source_time" < EXCLUDED."source_time" OR (c."source_time" = EXCLUDED."source_time"
           AND (c."price" IS DISTINCT FROM EXCLUDED."price" OR c."simulated" <> EXCLUDED."simulated"))
         RETURNING 1
       )
       SELECT EXISTS (SELECT 1 FROM "written") OR EXISTS (
         SELECT 1 FROM "price_contract_quote" AS c
         WHERE c."price_asset" = $1 AND c."source_time" = least($3::timestamptz, now())
           AND c."price" IS NOT DISTINCT FROM $2::numeric AND c."simulated" = $4
       ) AS "same"`,
      [asset, price, time, this.simulated],
    );
    return same ? 'stored' : 'older';
  }

  /**
   * Takes the stored current prices of `asset` in these currencies back, in the transaction `tx`: the prices derived
   * from a contract that has no price now, or whose product with the market price is no price. The row is deleted, so
   * the price is unknown and never zero; the trigger of the table tells the open apps.
   */
  async dropQuotes(tx: Queryable, asset: string, currencies: readonly PriceCurrency[]): Promise<void> {
    await tx.query(`DELETE FROM "price_quote" WHERE "asset" = $1 AND "currency" = ANY($2::text[])`, [
      asset,
      currencies,
    ]);
  }
}

const earlier = (a: Date, b: Date) => (a < b ? a : b);

/**
 * The price of the contract in every currency it has a rate for, and the currencies whose stored price is to be taken
 * back. A product that is no price (`isPrice`: finite factors can multiply to infinity) leaves the asset without any
 * derived price, and so does a contract without a price: nothing is derived, and every stored one goes.
 */
export function derivedQuotes({ asset, price, time, rates }: ContractPrice): {
  quotes: DerivedQuotes[];
  dropped: PriceCurrency[];
} {
  const derived = rates.map((rate) => ({ rate, value: price === null ? NaN : Number(price) * rate.price }));
  if (price === null || derived.some(({ value }) => !isPrice(value))) {
    return { quotes: [], dropped: [...PRICE_CURRENCIES] };
  }
  const quotes = derived.map(({ rate, value }) => ({
    asset,
    quotes: [{ currency: rate.currency, price: value }],
    sourceTime: earlier(time, rate.sourceTime),
  }));
  return { quotes, dropped: [] };
}

/**
 * Stores the answer of the contract, and its price in every currency it has a rate for, in one transaction and only
 * while `contract` is still what is stored (`ContractPriceStore.accept`): otherwise nothing is written, and the answer
 * says why. Where the contract has no price, or its price in a currency is none (`derivedQuotes`), the same transaction stores
 * that and takes the derived prices back: none of them stays known beside a contract without a price.
 */
export async function deriveContractPrice(
  store: Pick<ContractPriceStore, 'accept' | 'dropQuotes'>,
  writer: Pick<PriceWriter, 'saveGuarded'>,
  contract: ContractPrice,
): Promise<ContractWrite> {
  const { asset, time, rates } = contract;
  const { quotes, dropped } = derivedQuotes(contract);
  const result: { written: ContractWrite } = { written: 'replaced' };
  await writer.saveGuarded(quotes, rates.map((rate) => rate.syncedAt).reduce(earlier, time), async (tx) => {
    result.written = await store.accept(tx, contract);
    if (result.written !== 'stored') {
      return false;
    }
    if (dropped.length > 0) {
      await store.dropQuotes(tx, asset, dropped);
    }
    return true;
  });
  return result.written;
}

/** A stored input of a run: its time in ms, and what names it among the inputs of that time. */
type Input = { at: number; id: string };

/** The name of an input: its time, and its mark where it has one. */
const inputId = (at: number, mark?: string): string => (mark === undefined ? String(at) : `${at}/${mark}`);

/**
 * Derives the price of FPS, and so of WFPS, which wraps it one to one, in francs, euros and dollars: the stored answer of
 * the contract in ZCHF times the stored market price of one ZCHF. One ZCHF is never taken as one franc. A currency ZCHF
 * has no market price in gets no price. The time of a derived price is the older of its two sources. The time
 * of its sync is the older of the block and the last sync of the market prices: the block stands for the contract, because
 * that is when its answer was true. The time of the read is not stored, and would make the answer of a node that hangs
 * behind look fresh. When the contract is read no longer (its feature is off, or the provider fails), the price grows old.
 *
 * A state in which the contract has no price (no equity, or no shares) takes the stored prices back in the run that
 * finds it: the answer of the contract is stored without a price and the derived prices are deleted, so they are unknown
 * at once and not known until they grow old.
 *
 * It asks no source and has no timer of its own but the safety net: it runs when a contract state or the prices of the
 * market assets are stored. A run that finds another one of either than the run before, without the event of exactly that
 * one, says that the event was missed, whatever started it, and also when it then fails to store what it derived. A
 * state is told from another by its block time and its mark, so a block that took the place of another with the same
 * timestamp counts as another state, and the run that repairs it without its event says so. The history starts with the
 * first price, because no source has an earlier one.
 *
 * A run stores nothing when the state or a market price was replaced after it read them (`ContractPriceStore.accept`):
 * the event of what replaced them starts the run that derives from it.
 */
export function contractPriceJob(
  store: Pick<ContractPriceStore, 'read' | 'accept' | 'dropQuotes'>,
  writer: Pick<PriceWriter, 'saveGuarded' | 'prune'>,
  log: Pick<SyncLogger, 'warn'>,
  now: () => number = Date.now,
): SyncJob {
  let pruneFrom = 0;
  /** The inputs this process was told of and no run has found yet, per event: their names with their times. */
  const told = new Map<string, Map<string, number>>();
  /** The newest input the last run found, per event; null before the first run. */
  let found: ReadonlyMap<string, Input> | null = null;
  /**
   * Logs each input that is another than the last one, and not older, that nothing told of. What a start finds is caught
   * up, not missed.
   */
  const judge = (newest: ReadonlyMap<string, Input>) => {
    for (const [event, { at, id }] of newest) {
      const inputs = told.get(event);
      const last = found?.get(event);
      const isOther = last !== undefined && (at > last.at || (at === last.at && id !== last.id));
      // An event without a mark tells of whatever is stored for its time: the state of a later block that another
      // instance wrote, which the run that tells of it did not read.
      const unmarked = inputId(at);
      if (isOther && !inputs?.has(id) && !inputs?.has(unmarked)) {
        const fields = { job: CONTRACT_PRICE_JOB, event, stored: new Date(at).toISOString() };
        log.warn('contract price event missed', fields);
      }
      // An event of the same time for another state stays: its state may be stored but not yet read by this run.
      inputs?.forEach((toldAt, name) => (toldAt < at || name === id || name === unmarked) && inputs.delete(name));
    }
    found = newest;
  };
  return {
    name: CONTRACT_PRICE_JOB,
    intervalMs: CONTRACT_PRICE_INTERVAL_MS,
    inHealth: false,
    triggered: (event?: JobEvent) => {
      if (event) {
        const inputs = [...(told.get(event.name) ?? []), [inputId(event.at, event.mark), event.at] as const];
        told.set(event.name, new Map(inputs.slice(-EVENTS_KEPT)));
      }
    },
    run: async () => {
      const contract = await store.read();
      if (!contract) {
        // A state that comes later is new. The market prices were not read, so nothing is said of them.
        found = new Map([[CONTRACT_STATE_EVENT, { at: 0, id: inputId(0) }]]);
        return;
      }
      const { asset, time, mark, rates } = contract;
      try {
        await deriveContractPrice(store, writer, contract);
      } finally {
        // Now, not before the writes: an input this run read may have been stored just before its event came.
        const synced = Math.max(0, ...rates.map((rate) => rate.syncedAt.getTime()));
        judge(
          new Map([
            [CONTRACT_STATE_EVENT, { at: time.getTime(), id: inputId(time.getTime(), mark) }],
            [MARKET_PRICES_EVENT, { at: synced, id: inputId(synced) }],
          ]),
        );
      }
      if (now() >= pruneFrom) {
        pruneFrom = now() + CONTRACT_PRICE_INTERVAL_MS;
        for (const period of PRICE_PERIODS) {
          const from = keepFrom(period, Math.floor(now() / 1000));
          for (const currency of from === null ? [] : PRICE_CURRENCIES) {
            await writer.prune(asset, currency, period, from as number, HOLE_STEPS * PERIOD_STEP_SECONDS[period]);
          }
        }
      }
      return { lagSeconds: Math.max(0, (now() - time.getTime()) / 1000) };
    },
  };
}
