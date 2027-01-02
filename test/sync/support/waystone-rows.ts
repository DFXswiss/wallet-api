import type { DataSource } from 'typeorm';

/** Every table of the Waystone path whose rows a run of the sync service may change, besides the state of the node. */
const TABLES = [
  'waystone_live_address',
  'waystone_faucet_request',
  'waystone_payment',
  'waystone_grant',
  'waystone_grant_input',
  'waystone_grant_earlier',
  'waystone_chain_block',
  'waystone_utxo',
  'waystone_incoming',
];

/**
 * The rows of these tables, whole and in a fixed order, to prove that a run changed none; with `rules` only the ones of
 * that rules generation.
 */
export async function waystoneRows(owner: DataSource, rules?: number): Promise<Record<string, unknown[]>> {
  const rows: Record<string, unknown[]> = {};
  for (const table of TABLES) {
    const where =
      rules !== undefined && !table.startsWith('waystone_grant_') ? `WHERE t."rules_version" = ${rules}` : '';
    rows[table] = (
      (await owner.query(`SELECT to_jsonb(t)::text AS "row" FROM "${table}" t ${where} ORDER BY 1`)) as {
        row: string;
      }[]
    ).map(({ row }) => JSON.parse(row));
  }
  return rows;
}
