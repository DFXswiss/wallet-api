/** The columns both stored histories have; the one with the swaps has `joined` besides (src/dfx-history/history-ids.ts). */
const COLUMNS = '"wallet_account_id", "id", "kind", "state", "time", "entry", "detail", "dfx_uid"';

/**
 * SQL: the stored entries of the account `$1` that every reader of the merged history answers (README.md, "Swap").
 *
 * The sync service stores the history without the feature `dfxSwap` in `wallet_history_entry`, and, for an account whose
 * history differs with the swaps of the wallet, that whole history in `wallet_history_swap_entry`. The reader's own
 * switch (`swaps`) chooses: while it is off only the first is read, so switching the feature off shows every payment as
 * the plain payment it is at once, before any entry is computed again; while it is on the second is read where the
 * account has one.
 *
 * `page` is the condition, order and limit of a page (`"time" ... ORDER BY ... LIMIT ...`), the same as the one of the
 * query around it: Postgres does not push a limit into the two tables, so without it a page reads the whole history.
 */
export function historyEntries(swaps: boolean, page = 'true'): string {
  return swaps
    ? `((SELECT ${COLUMNS} FROM "wallet_history_swap_entry" WHERE "wallet_account_id" = $1 AND ${page})
        UNION ALL
        (SELECT ${COLUMNS} FROM "wallet_history_entry" WHERE "wallet_account_id" = $1 AND NOT EXISTS (
          SELECT 1 FROM "wallet_history_swap_entry" WHERE "wallet_account_id" = $1) AND ${page}))`
    : '"wallet_history_entry"';
}
