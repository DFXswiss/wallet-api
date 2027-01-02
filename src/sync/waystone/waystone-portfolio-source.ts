import { WAYSTONE_PORTFOLIO_ASSET, WAYSTONE_SOURCE } from '../../portfolio/portfolio-model';
import { PRICE_ASSET } from '../../prices/price-periods';
import { PORTFOLIO_RULES_SQL, filteredAccountSql } from '../../waystone/waystone-portfolio';
import type { Queryable } from '../database';
import type { HoldingInput } from '../portfolio/portfolio-series';

/** Satoshis: the smallest unit of the coin. */
const WAYSTONE_DECIMALS = 8;

/**
 * SQL parts of the portfolio's input key for the live address of Waystone (`accountKeysSql` of
 * src/sync/portfolio/portfolio-store.ts): the balance, whether a scan read the address, whether the node and the scan are
 * current at the time `at` (SQL), and every change of the balance. Not the time of a scan: a scan without news makes no
 * account due.
 */
export const waystoneKeyPartsSql = (filter: string, at: string): string => `
    SELECT s."account", false, v."part"
    FROM "waystone_portfolio_state"(${filteredAccountSql(filter)}, ${PORTFOLIO_RULES_SQL}) s
    CROSS JOIN "waystone_portfolio_current"(${PORTFOLIO_RULES_SQL}, ${at}) n
    CROSS JOIN LATERAL (VALUES (concat_ws(',', 'yb', s."balance_sats", s."scanned", s."known_at" IS NULL)),
      (concat_ws(',', 'nc', n."current"))) v("part")
    UNION ALL
    SELECT c."account", false, concat_ws(',', 'yc', extract(epoch FROM c."changed_at"), c."amount_sats")
    FROM "waystone_portfolio_changes"(${filteredAccountSql(filter)}, ${PORTFOLIO_RULES_SQL}) c`;

/** The mark of one notification: its channel and the number of the transaction that sent it, which may use both channels. */
export const waystoneMark = (channel: string, transaction: string): string => `${channel} ${transaction}`;

/**
 * Removes and answers the marks ({@link waystoneMark}) of the notifications that were sent for what the portfolio reads of
 * Waystone (`NOTIFY waystone_portfolio` and `waystone_portfolio_check`, migration `1799581500000-WaystonePortfolio`).
 */
export async function takeWaystoneMarks(db: Queryable): Promise<string[]> {
  const rows = await db.query<{ channel: string; mark: string }>(
    `SELECT "channel", "mark" FROM "waystone_portfolio_marks"()`,
  );
  return rows.map(({ channel, mark }) => waystoneMark(channel, mark));
}

/** The time `at` of the database as text, which keeps the microseconds, and whether the node and the scan are current then. */
export type WaystoneTime = { at: string; current: boolean };

/**
 * The time of the database for which one transaction reads whether the Waystone balances are current: the key of an account
 * and its holding must agree, also when the 60 s end between the two. The first statement of a transaction that sees one
 * snapshot: the time is taken after that, so no check or scan it sees is newer. A check committed in between is not seen,
 * also when the time is past the end it moved: `current` is what this transaction reads, for the run to compare.
 */
export async function waystoneTime(db: Queryable): Promise<WaystoneTime> {
  const [time] = await db.query<WaystoneTime>(
    `SELECT t."at"::text AS "at", c."current"
     FROM (SELECT clock_timestamp() AS "at") t
     CROSS JOIN LATERAL "waystone_portfolio_current"(${PORTFOLIO_RULES_SQL}, t."at") c`,
  );
  return time;
}

/**
 * Whether the node and the last scan are current at the time `at` of the database, and when that changes without a write
 * (null: it does not); both in milliseconds.
 */
export type WaystoneCurrent = { current: boolean; at: number; changesAt: number | null };

export async function readWaystoneCurrent(db: Queryable): Promise<WaystoneCurrent | undefined> {
  const rows = await db.query<WaystoneCurrent>(
    `SELECT c."current", extract(epoch FROM t."at")::float8 * 1000 AS "at",
       extract(epoch FROM c."changes_at")::float8 * 1000 AS "changesAt"
     FROM (SELECT clock_timestamp() AS "at") t
     CROSS JOIN LATERAL "waystone_portfolio_current"(${PORTFOLIO_RULES_SQL}, t."at") c`,
  );
  return rows[0];
}

/**
 * The holding of the account's live address of Waystone for the pre-computed portfolio (source `waystone`, asset
 * `Waystone:BTC`, a test value priced as BTC), none without a live address of this rules generation. Its balance is the
 * one `GET live/account` answers, its ledger the changes of it the database recorded.
 *
 * It is not known (`data` null), never 0, until a scan read the address. It is complete while `balanceStale` of that
 * route is false at the time `at` (`waystoneTime`): else the last known balance is kept and answered as `stale`.
 */
export async function waystoneHoldings(db: Queryable, walletAccountId: string, at: string): Promise<HoldingInput[]> {
  const [state] = await db.query<{ balance: string; complete: boolean; current_at: string | null }>(
    `SELECT s."balance_sats"::text AS "balance", s."scanned" AND n."current" AS "complete",
       floor(extract(epoch FROM CASE WHEN s."scanned" THEN greatest(s."known_at", n."scanned_at") ELSE s."known_at" END)
         * 1000)::bigint::text AS "current_at"
     FROM "waystone_portfolio_state"($1, ${PORTFOLIO_RULES_SQL}) s
     CROSS JOIN "waystone_portfolio_current"(${PORTFOLIO_RULES_SQL}, $2::timestamptz) n`,
    [walletAccountId, at],
  );
  if (!state) {
    return [];
  }
  const holding = {
    assetId: WAYSTONE_PORTFOLIO_ASSET,
    source: WAYSTONE_SOURCE,
    decimals: WAYSTONE_DECIMALS,
    testValue: true,
    priceAsset: PRICE_ASSET,
  };
  if (state.current_at === null) {
    // Never a reason to keep the other holdings of the account as they are (`refused`): test coins hold nothing back.
    return [{ ...holding, data: null, refused: true }];
  }
  const changes = await db.query<{ time: string; amount: string }>(
    `SELECT floor(extract(epoch FROM "changed_at"))::bigint::text AS "time", "amount_sats"::text AS "amount"
     FROM "waystone_portfolio_changes"($1, ${PORTFOLIO_RULES_SQL}) ORDER BY "changed_at"`,
    [walletAccountId],
  );
  const data = {
    balance: BigInt(state.balance),
    ledger: changes.map((row) => ({ time: Number(row.time), amount: BigInt(row.amount) })),
  };
  return [
    {
      ...holding,
      data: state.complete
        ? { ...data, complete: true }
        : { ...data, complete: false, currentAt: Number(state.current_at) },
    },
  ];
}
