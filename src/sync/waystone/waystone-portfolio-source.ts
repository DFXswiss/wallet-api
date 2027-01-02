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
 * current, and every change of the balance. Not the time of a scan: a scan without news makes no account due.
 */
export const waystoneKeyPartsSql = (filter: string): string => `
    SELECT s."account", false, v."part"
    FROM "waystone_portfolio_state"(${filteredAccountSql(filter)}, ${PORTFOLIO_RULES_SQL}) s
    CROSS JOIN "waystone_portfolio_current"(${PORTFOLIO_RULES_SQL}) n
    CROSS JOIN LATERAL (VALUES (concat_ws(',', 'yb', s."balance_sats", s."scanned", s."known_at" IS NULL)),
      (concat_ws(',', 'nc', n."current"))) v("part")
    UNION ALL
    SELECT c."account", false, concat_ws(',', 'yc', extract(epoch FROM c."changed_at"), c."amount_sats")
    FROM "waystone_portfolio_changes"(${filteredAccountSql(filter)}, ${PORTFOLIO_RULES_SQL}) c`;

/**
 * Removes and answers the marks of the transactions that changed what the portfolio reads of Waystone: each announced
 * itself with its own (`NOTIFY waystone_portfolio`, migration `1799581500000-WaystonePortfolio`).
 */
export async function takeWaystoneMarks(db: Queryable): Promise<string[]> {
  const rows = await db.query<{ mark: string }>(`SELECT "mark" FROM "waystone_portfolio_marks"()`);
  return rows.map(({ mark }) => mark);
}

/**
 * The holding of the account's live address of Waystone for the pre-computed portfolio (source `waystone`, asset
 * `Waystone:BTC`, a test value priced as BTC), none without a live address of this rules generation. Its balance is the
 * one `GET live/account` answers, its ledger the changes of it the database recorded.
 *
 * It is not known (`data` null), never 0, until a scan read the address. It is complete while `balanceStale` of that
 * route is false: else the last known balance is kept and answered as `stale`.
 */
export async function waystoneHoldings(db: Queryable, walletAccountId: string): Promise<HoldingInput[]> {
  const [state] = await db.query<{ balance: string; complete: boolean; current_at: string | null }>(
    `SELECT s."balance_sats"::text AS "balance", s."scanned" AND n."current" AS "complete",
       floor(extract(epoch FROM CASE WHEN s."scanned" THEN greatest(s."known_at", n."scanned_at") ELSE s."known_at" END)
         * 1000)::bigint::text AS "current_at"
     FROM "waystone_portfolio_state"($1, ${PORTFOLIO_RULES_SQL}) s
     CROSS JOIN "waystone_portfolio_current"(${PORTFOLIO_RULES_SQL}) n`,
    [walletAccountId],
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
