// The Waystone test network as a wallet of the stored portfolio (README.md, "Portfolio"): the SQL wallet-api and the sync
// service share. It reads only the functions of the migration `1799581500000-WaystonePortfolio`, which name the account
// of an address to no other role.
import { WAYSTONE_RULES_VERSION } from './drafts';

/** The rules generation as the functions take it. */
export const PORTFOLIO_RULES_SQL = `${WAYSTONE_RULES_VERSION}::smallint`;

/** The account a filter of the portfolio queries selects: `= $n` is that parameter, `IS NOT NULL` every account (null). */
export const filteredAccountSql = (filter: string): string =>
  filter.startsWith('= ') ? `${filter.slice(2)}::uuid` : 'NULL::uuid';

/** SQL: the wallet part of the live address of each account `filter` selects (`walletPartsSql`), by its registration. */
export const waystoneWalletPartsSql = (filter: string): string => `
  SELECT y."account" AS "account", concat_ws(',', 'y', y."registration") AS "part"
  FROM "waystone_portfolio_wallets"(${filteredAccountSql(filter)}, ${PORTFOLIO_RULES_SQL}) y`;
