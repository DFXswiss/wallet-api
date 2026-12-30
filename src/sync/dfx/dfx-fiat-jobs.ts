import { FIAT_CURRENCIES, fiatPriceAsset } from '../../fiat/fiat-model';
import { PricePoint, priceAt } from '../../prices/price-history';
import { PRICE_ASSET, PRICE_CURRENCIES, PRICE_PERIODS } from '../../prices/price-periods';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { TransactionalDb } from '../prices/price-writer';
import type { CredentialBox } from './credential-box';
import { DfxApiError, DfxFiatClient } from './dfx-fiat-client';
import type { FiatMovement } from './dfx-fiat-parsers';
import { DfxFiatStore, DueFiatAccount } from './dfx-fiat-store';

export const FIAT_BALANCES_JOB = 'dfx.fiat-balances';
export const FIAT_RATES_JOB = 'dfx.fiat-rates';

/** The history of an account is read from here on its first sync: everything the DFX API keeps. */
const HISTORY_START = new Date(0);

/**
 * A later run reads again from this long before the newest stored movement, so a movement the DFX API makes visible
 * after a newer one (with an older `created`) is still read; a movement read again is stored once.
 */
export const HISTORY_OVERLAP_MS = 60 * 60 * 1000;

type Client = Pick<DfxFiatClient, 'balances' | 'history'>;

export type FiatBalanceJobConfig = {
  balanceIntervalMs: number;
  batch: number;
  historyPageSize: number;
  maxHistoryPages: number;
};

/**
 * Reads the movements of every currency of one account created at or after `HISTORY_OVERLAP_MS` before the newest
 * stored one (what is read again is stored once). A page shorter than the page size is the end; a full page continues
 * at the newest time it holds. A full page whose entries all carry the time it started at cannot move on: the code
 * `history-stuck`. After `maxPages` pages the rest waits for the next run, which starts again from the newest movement
 * stored, less the overlap.
 */
async function readMovements(
  store: DfxFiatStore,
  client: Client,
  account: DueFiatAccount,
  credential: string,
  config: FiatBalanceJobConfig,
): Promise<FiatMovement[]> {
  // Pages overlap at the time they start at: a movement read twice is stored once, as last read.
  const movements = new Map<string, FiatMovement>();
  for (const currency of FIAT_CURRENCIES) {
    const newest = await store.newestMovement(account.walletAccountId, currency);
    let from = newest === null ? HISTORY_START : new Date(newest.getTime() - HISTORY_OVERLAP_MS);
    for (let page = 0; page < config.maxHistoryPages; page += 1) {
      const answer = await client.history(credential, currency, from, config.historyPageSize);
      for (const movement of answer.movements) {
        movements.set(movement.id, movement);
      }
      if (answer.entries < config.historyPageSize) {
        break;
      }
      if (answer.newest === null || answer.newest.getTime() <= from.getTime()) {
        throw new DfxApiError('history-stuck');
      }
      from = answer.newest;
    }
  }
  return [...movements.values()];
}

/**
 * `dfx.fiat-balances`: per run at most `batch` active DFX links that were not tried within the interval, each with the
 * credential of its link (sealed by wallet-api, opened with the sync service's key `box`, the same credential the DFX
 * link job reads the history with): the balances, then the new movements, stored together. A credential that does not
 * open with this key is recorded as `credential-unreadable` and not sent; the DFX link job ends such a link. A
 * failure of the DFX API for one account is recorded on it (`fiat_sync_state.error`) and does not stop the others; the
 * run fails only when the database fails or every account it tried failed for another reason than a refused or
 * unreadable credential (the DFX API is down), so `/health` shows an outage of the source but not one wallet whose
 * link is no longer valid. Refused credentials are ended by the DFX link job, not here.
 */
export function fiatBalanceJob(
  db: TransactionalDb,
  client: Client,
  box: Pick<CredentialBox, 'keyId' | 'open'>,
  config: FiatBalanceJobConfig,
  trigger: () => void,
  log: SyncLogger,
  now: () => Date = () => new Date(),
): SyncJob {
  const store = new DfxFiatStore(db);
  return {
    name: FIAT_BALANCES_JOB,
    intervalMs: config.balanceIntervalMs,
    run: async () => {
      const due = await store.dueAccounts(config.balanceIntervalMs, config.batch + 1);
      const failures: string[] = [];
      let tried = 0;
      for (const account of due.slice(0, config.batch)) {
        tried += 1;
        try {
          const credential =
            account.keyId === box.keyId ? box.open(account.credential, account.walletAccountId) : undefined;
          if (credential === undefined) {
            throw new DfxApiError('credential-unreadable');
          }
          const balances = await client.balances(credential);
          const movements = await readMovements(store, client, account, credential, config);
          await store.save(account, balances, movements, now());
        } catch (error) {
          if (!(error instanceof DfxApiError)) {
            throw error;
          }
          await store.recordFailure(account, error.code, now());
          if (error.code !== 'unauthorized' && error.code !== 'credential-unreadable') {
            failures.push(error.code);
          }
        }
      }
      if (due.length > config.batch) {
        log.info('fiat balance backlog', { batch: config.batch });
        trigger();
      }
      if (tried > 0 && failures.length === tried) {
        throw new Error(`fiat balances not synced (${[...new Set(failures)].join(', ')})`);
      }
    },
  };
}

type QuoteRow = { currency: string; price: number; source_time: Date; synced_at: Date; simulated: boolean };
type PointRow = { currency: string; resolution: string; time: string; price: number; synced_at: Date };

/**
 * `dfx.fiat-rates`: the value of one EUR and one CHF in `chf`, `eur`, and `usd`, derived from the stored BTC prices
 * (BTC in the currency divided by BTC in EUR or CHF), as `price_quote` and `price_point` rows of the assets `eur` and
 * `chf`, so a reader of the price tables (the pre-computed portfolio, which schedules this job with its fiat
 * holdings) can value a fiat holding like any other asset; no further source is asked. A rate whose BTC prices are
 * missing is not written (the holding's value in that currency stays unknown). A derived quote carries the older
 * `source_time` and `synced_at` of its two BTC quotes, and every point of a derived series the oldest `synced_at` of
 * its two BTC series, so a rate never looks fresher than the BTC prices it comes from (readers judge freshness by
 * `synced_at`). A derived quote is marked `simulated` when one of its two BTC quotes is. A series is written again only when its points or that time changed since the last run of this
 * process.
 */
export function fiatRateJob(db: TransactionalDb, intervalMs: number): SyncJob {
  const written = new Map<string, string>();
  return {
    name: FIAT_RATES_JOB,
    intervalMs,
    run: async () => {
      const quotes = await db.query<QuoteRow>(
        `SELECT "currency", "price", "source_time", "synced_at", "simulated" FROM "price_quote" WHERE "asset" = $1`,
        [PRICE_ASSET],
      );
      const quote = new Map(quotes.map((row) => [row.currency, row]));
      for (const fiat of FIAT_CURRENCIES) {
        const base = quote.get(fiatPriceAsset(fiat));
        if (!base) {
          continue;
        }
        for (const currency of PRICE_CURRENCIES) {
          const other = quote.get(currency);
          if (!other) {
            continue;
          }
          const sourceTime = new Date(
            Math.min(new Date(base.source_time).getTime(), new Date(other.source_time).getTime()),
          );
          // The derived rate is only as fresh as the older of its two BTC quotes, so a stalled price sync never makes
          // it look fresh (readers judge a quote by `synced_at`).
          const syncedAt = new Date(Math.min(new Date(base.synced_at).getTime(), new Date(other.synced_at).getTime()));
          await db.query(
            `INSERT INTO "price_quote" ("asset", "currency", "price", "source_time", "synced_at", "simulated")
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT ("asset", "currency") DO UPDATE SET "price" = EXCLUDED."price",
               "source_time" = EXCLUDED."source_time", "synced_at" = EXCLUDED."synced_at",
               "simulated" = EXCLUDED."simulated"`,
            [
              fiatPriceAsset(fiat),
              currency,
              Number(other.price) / Number(base.price),
              sourceTime,
              syncedAt,
              base.simulated || other.simulated,
            ],
          );
        }
      }

      const rows = await db.query<PointRow>(
        `SELECT "currency", "resolution", extract(epoch FROM "time")::bigint AS "time", "price", "synced_at"
         FROM "price_point" WHERE "asset" = $1 ORDER BY "currency", "resolution", "time"`,
        [PRICE_ASSET],
      );
      const series = new Map<string, PricePoint[]>();
      // The oldest `synced_at` of each BTC series, as the price routes judge a series (src/prices/price.store.ts).
      const oldest = new Map<string, number>();
      for (const row of rows) {
        const key = `${row.currency}:${row.resolution}`;
        const points = series.get(key) ?? [];
        points.push({ time: Number(row.time), price: Number(row.price) });
        series.set(key, points);
        const syncedAt = new Date(row.synced_at).getTime();
        oldest.set(key, Math.min(oldest.get(key) ?? syncedAt, syncedAt));
      }
      for (const fiat of FIAT_CURRENCIES) {
        const asset = fiatPriceAsset(fiat);
        for (const period of PRICE_PERIODS) {
          const base = series.get(`${asset}:${period}`);
          for (const currency of PRICE_CURRENCIES) {
            const target = series.get(`${currency}:${period}`);
            if (!base || !target) {
              continue;
            }
            const points = target.map((point) => ({
              time: point.time,
              price: point.price / priceAt(base, point.time),
            }));
            const syncedAt = new Date(
              Math.min(oldest.get(`${asset}:${period}`) as number, oldest.get(`${currency}:${period}`) as number),
            );
            const key = `${asset}:${currency}:${period}`;
            const content = JSON.stringify({ points, syncedAt: syncedAt.getTime() });
            if (written.get(key) === content) {
              continue;
            }
            await db.transaction(async (tx) => {
              await tx.query(`DELETE FROM "price_point" WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3`, [
                asset,
                currency,
                period,
              ]);
              await tx.query(
                `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
                 SELECT $1, $2, $3, to_timestamp(s."time"), s."price", $6::timestamptz
                 FROM unnest($4::double precision[], $5::double precision[]) AS s("time", "price")`,
                [
                  asset,
                  currency,
                  period,
                  points.map((point) => point.time),
                  points.map((point) => point.price),
                  syncedAt,
                ],
              );
            });
            written.set(key, content);
          }
        }
      }
    },
  };
}
