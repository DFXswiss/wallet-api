import { CONTRACTS } from '../../deuro-frankencoin/contracts';
import { PRICE_CURRENCIES, PRICE_PERIODS, PriceCurrency, SOURCE_OUTDATED_MS } from '../../prices/price-periods';
import type { Queryable } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { HOLE_STEPS, PERIOD_STEP_SECONDS, keepFrom } from './price-series';
import type { PriceWriter } from './price-writer';

export const CONTRACT_PRICE_JOB = 'price-contracts';

/**
 * The events that start a run: a contract state was stored, told by the time of its block, or the market prices were, told
 * by the time of their sync, both in ms.
 */
export const CONTRACT_STATE_EVENT = 'state';
export const MARKET_PRICES_EVENT = 'prices';

/** The safety net alone, beside the two events. */
export const CONTRACT_PRICE_INTERVAL_MS = 10 * 60 * 1000;

/** How many events without a stored input are kept: those of market prices that are not in the rates go on for good. */
const EVENTS_KEPT = 100;

/** The stored market price of the asset a contract counts in. */
export type ContractRate = { currency: PriceCurrency; price: number; sourceTime: Date; syncedAt: Date };

/** The price a contract gave at `time`, the time of its block, and the rates to convert it. */
export type ContractPrice = {
  /** The key in the price tables. */
  asset: string;
  /** Exact, in the quote asset. */
  price: string;
  time: Date;
  rates: readonly ContractRate[];
};

/** Transaction-scoped lock under which a price of a contract is derived and stored. */
export const CONTRACT_PRICE_ADVISORY_LOCK = 481201070;

/** What became of a derivation (`ContractPriceStore.accept`). */
export type ContractWrite = 'stored' | 'replaced' | 'older';

/** Everything a price is derived from, as one text that differs exactly when one of it does. */
const stateOf = ({ asset, price, time, rates }: ContractPrice): string =>
  JSON.stringify([
    asset,
    price,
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
   * The stored price of FPS in ZCHF with the current real market prices of ZCHF; null while no state is stored, and for
   * the constant the contract answers without equity or shares. A rate that is a day old is left out: the price
   * derived from it is outdated as well.
   */
  read(): Promise<ContractPrice | null> {
    return this.readWith(this.db);
  }

  private async readWith(db: Queryable): Promise<ContractPrice | null> {
    const rows: {
      asset: string;
      price: string;
      decimals: number;
      time: Date;
      currency: PriceCurrency | null;
      rate: number;
      source_time: Date;
      synced_at: Date;
    }[] = await db.query(
      `SELECT s."price_asset" AS "asset", f."price"::text AS "price", s."contract_decimals" AS "decimals",
         f."block_time" AS "time", q."currency", q."price" AS "rate", q."source_time", q."synced_at"
       FROM "frankencoin_state" AS f
       JOIN (SELECT DISTINCT "price_asset", "contract_decimals", "empty_price", "quote_asset" FROM "price_source"
             WHERE "contract_network" = 'Ethereum' AND "contract_address" = $1) AS s ON f."price" <> s."empty_price"
       LEFT JOIN "price_source" AS r ON r."asset" = s."quote_asset"
       LEFT JOIN "price_quote" AS q ON q."asset" = r."price_asset" AND NOT q."simulated" AND q."currency" = ANY($2)
         AND q."source_time" > now() - $3 * interval '1 millisecond'
       ORDER BY q."currency"`,
      [CONTRACTS.fps.address, PRICE_CURRENCIES, SOURCE_OUTDATED_MS],
    );
    if (rows.length === 0) {
      return null;
    }
    const [{ asset, price, decimals, time }] = rows;
    return {
      asset,
      price: toDecimal(price, decimals),
      time: new Date(time),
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
           AND (c."price" <> EXCLUDED."price" OR c."simulated" <> EXCLUDED."simulated"))
         RETURNING 1
       )
       SELECT EXISTS (SELECT 1 FROM "written") OR EXISTS (
         SELECT 1 FROM "price_contract_quote" AS c
         WHERE c."price_asset" = $1 AND c."source_time" = least($3::timestamptz, now())
           AND c."price" = $2::numeric AND c."simulated" = $4
       ) AS "same"`,
      [asset, price, time, this.simulated],
    );
    return same ? 'stored' : 'older';
  }
}

const earlier = (a: Date, b: Date) => (a < b ? a : b);

/**
 * Stores the answer of the contract, and its price in every currency it has a rate for, in one transaction and only
 * while `contract` is still what is stored (`ContractPriceStore.accept`): otherwise nothing is written, and the answer
 * says why.
 */
export async function deriveContractPrice(
  store: Pick<ContractPriceStore, 'accept'>,
  writer: Pick<PriceWriter, 'saveGuarded'>,
  contract: ContractPrice,
): Promise<ContractWrite> {
  const { asset, price, time, rates } = contract;
  const quotes = rates.map((rate) => ({
    asset,
    quotes: [{ currency: rate.currency, price: Number(price) * rate.price }],
    sourceTime: earlier(time, rate.sourceTime),
  }));
  const result: { written: ContractWrite } = { written: 'replaced' };
  await writer.saveGuarded(quotes, rates.map((rate) => rate.syncedAt).reduce(earlier, time), async (tx) => {
    result.written = await store.accept(tx, contract);
    return result.written === 'stored';
  });
  return result.written;
}

/**
 * Derives the price of FPS, and so of WFPS, which wraps it one to one, in francs, euros and dollars: the stored answer of
 * the contract in ZCHF times the stored market price of one ZCHF. One ZCHF is never taken as one franc. A currency ZCHF
 * has no market price in gets no price. The time of a derived price is the older of its two sources. The time
 * of its sync is the older of the block and the last sync of the market prices: the block stands for the contract, because
 * that is when its answer was true. The time of the read is not stored, and would make the answer of a node that hangs
 * behind look fresh. When the contract is read no longer (its feature is off, or the provider fails), the price grows old.
 *
 * It asks no source and has no timer of its own but the safety net: it runs when a contract state or the prices of the
 * market assets are stored. A run that finds a newer one of either without the event of exactly that one says that the
 * event was missed, whatever started it, and also when it then fails to store what it derived. The history starts with the first price, because no source has an earlier one.
 *
 * A run stores nothing when the state or a market price was replaced after it read them (`ContractPriceStore.accept`):
 * the event of what replaced them starts the run that derives from it.
 */
export function contractPriceJob(
  store: Pick<ContractPriceStore, 'read' | 'accept'>,
  writer: Pick<PriceWriter, 'saveGuarded' | 'prune'>,
  log: Pick<SyncLogger, 'warn'>,
  now: () => number = Date.now,
): SyncJob {
  let pruneFrom = 0;
  /** The inputs this process was told of and no run has found yet, per event. */
  const told = new Map<string, Set<number>>();
  /** The newest input the last run found, per event; null before the first run. */
  let found: ReadonlyMap<string, number> | null = null;
  /** Logs each newer input than the last one that nothing told of. What a start finds is caught up, not missed. */
  const judge = (newest: ReadonlyMap<string, number>) => {
    for (const [event, stored] of newest) {
      const inputs = told.get(event);
      if (found && stored > (found.get(event) ?? Infinity) && !inputs?.has(stored)) {
        const fields = { job: CONTRACT_PRICE_JOB, event, stored: new Date(stored).toISOString() };
        log.warn('contract price event missed', fields);
      }
      inputs?.forEach((at) => at <= stored && inputs.delete(at));
    }
    found = newest;
  };
  return {
    name: CONTRACT_PRICE_JOB,
    intervalMs: CONTRACT_PRICE_INTERVAL_MS,
    inHealth: false,
    triggered: (event) => {
      if (event) {
        const inputs = [...(told.get(event.name) ?? []), event.at];
        told.set(event.name, new Set(inputs.slice(-EVENTS_KEPT)));
      }
    },
    run: async () => {
      const contract = await store.read();
      if (!contract) {
        // A state that comes later is new. The market prices were not read, so nothing is said of them.
        found = new Map([[CONTRACT_STATE_EVENT, 0]]);
        return;
      }
      const { asset, time, rates } = contract;
      try {
        await deriveContractPrice(store, writer, contract);
      } finally {
        // Now, not before the writes: an input this run read may have been stored just before its event came.
        judge(
          new Map([
            [CONTRACT_STATE_EVENT, time.getTime()],
            [MARKET_PRICES_EVENT, Math.max(0, ...rates.map((rate) => rate.syncedAt.getTime()))],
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
