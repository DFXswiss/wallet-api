import { SPARK_PORTFOLIO_ASSET, SPARK_SOURCE } from '../../portfolio/portfolio-model';
import { PRICE_ASSET } from '../../prices/price-periods';
import { sparkNetwork } from '../../spark/spark-network';
import type { Queryable } from '../database';
import type { HoldingInput } from '../portfolio/portfolio-series';

/** Satoshis: the smallest unit of BTC. */
const SPARK_DECIMALS = 8;

/**
 * SQL parts of the portfolio's input key for the Spark wallet (`accountKeysSql` of src/sync/portfolio/portfolio-store.ts):
 * the stored balance and every payment the ledger reads, so a new balance or a payment that changes makes the account
 * due. Not the sync time: a sync that changes nothing makes no account due.
 */
export const sparkKeyPartsSql = (filter: string): string => `
    SELECT k."wallet_account_id", false, concat_ws(',', 'kb', k."balance_sats")
    FROM "spark_wallet_state" k WHERE k."wallet_account_id" ${filter}
    UNION ALL
    SELECT p."wallet_account_id", false, concat_ws(',', 'kp', p."id", p."direction", p."status", p."amount_sats",
      p."fee_sats", extract(epoch FROM p."paid_at"))
    FROM "spark_payment" p WHERE p."wallet_account_id" ${filter}`;

/**
 * The holding of the account's Spark wallet for the pre-computed portfolio (source `spark`, asset `Spark:BTC`, priced
 * as BTC), none while the account has no Spark wallet state. Its balance is the last balance the sync service stored
 * (`spark_wallet_state.balance_sats`); before the first one it is not known (`data` null), never 0. Its ledger is the
 * completed payments of every method, each at its time: a receive adds its amount, a send takes its amount and its
 * fee. When they do not add up to the balance (the SDK lists no older payment), the difference is an opening entry at
 * the time of the oldest payment, or, without payments, at the last sync, so the history never invents a jump at the
 * current point.
 *
 * The balance changes only with a sync, which runs while the device's session is live: the last stored balance is
 * answered as current (payments to the wallet wait for the device to claim them, so it cannot change meanwhile except
 * by a claim the sync service makes in a session).
 */
export async function sparkHoldings(db: Queryable, walletAccountId: string): Promise<HoldingInput[]> {
  const [state] = await db.query<{ balance: string | null; synced_at: Date | null }>(
    `SELECT "balance_sats"::text AS "balance", "synced_at" FROM "spark_wallet_state" WHERE "wallet_account_id" = $1`,
    [walletAccountId],
  );
  if (!state) {
    return [];
  }
  const holding = {
    assetId: SPARK_PORTFOLIO_ASSET,
    source: SPARK_SOURCE,
    decimals: SPARK_DECIMALS,
    testValue: sparkNetwork().name !== 'mainnet',
    priceAsset: PRICE_ASSET,
  };
  if (state.balance === null) {
    return [{ ...holding, data: null }];
  }
  const payments = await db.query<{ direction: string; amount: string; fee: string; time: string }>(
    `SELECT "direction", "amount_sats"::text AS "amount", "fee_sats"::text AS "fee",
       extract(epoch FROM "paid_at")::bigint::text AS "time"
     FROM "spark_payment" WHERE "wallet_account_id" = $1 AND "status" = 'completed'
     ORDER BY "paid_at", "id"`,
    [walletAccountId],
  );
  const balance = BigInt(state.balance);
  const ledger = payments.map((row) => ({
    time: Number(row.time),
    amount: row.direction === 'receive' ? BigInt(row.amount) : -(BigInt(row.amount) + BigInt(row.fee)),
  }));
  const opening = balance - ledger.reduce((sum, entry) => sum + entry.amount, 0n);
  if (opening !== 0n) {
    // The sync service stores balance and sync time together, so a known balance has its sync time.
    const time = ledger.length > 0 ? ledger[0].time : Math.floor(new Date(state.synced_at as Date).getTime() / 1000);
    ledger.unshift({ time, amount: opening });
  }
  return [{ ...holding, data: { balance, ledger, complete: true } }];
}
