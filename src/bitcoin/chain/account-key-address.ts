/**
 * Which account key derives an address (`account_key_address`, README "Hardware wallets"): a fact about the address that
 * is written when any wallet or registered descriptor of any account derives it, and never changed or deleted. Whoever
 * asks who owns an address of a bound key reads it here and never from a row that can go: the watch row of an address
 * expires, goes with the descriptor of a deleted seed, and comes back without its key. No two account keys derive one
 * address, so the first row stays.
 */

/** First key of the advisory lock of an account key: the second is the hash of the blockchain and the key id. */
export const ACCOUNT_KEY_ADVISORY_LOCK = 481201013;

/** Runs a statement: wallet-api's and the sync service's connections alike. */
type Runner = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

/**
 * Locks the account key until the end of the caller's transaction. `shared` for whoever adds addresses of the key,
 * before it locks the row of any address; `exclusive` for the move and the job `.releases` after a proof or a removal,
 * which so wait for every addition in progress and then read the addresses of the key (`keyAddresses`). The exclusive
 * holder locks no row of an address afterwards, so the two never wait for each other in a circle.
 */
export async function lockAccountKey(
  runner: Runner,
  blockchain: string,
  keyId: string,
  mode: 'shared' | 'exclusive',
): Promise<void> {
  await runner.query(
    `SELECT pg_advisory_xact_lock${mode === 'shared' ? '_shared' : ''}($1::integer, hashtext($2::text || ':' || $3::text))`,
    [ACCOUNT_KEY_ADVISORY_LOCK, blockchain, keyId],
  );
}

/**
 * Stores that the key derives the addresses, in address order, under the shared {@link lockAccountKey}. Called before the
 * watch rows of the addresses are locked, also for those the caller stores no row of its own for: one another account
 * owns, or another wallet of the account holds. The triggers of the migration store it as well, for every other writer.
 */
export async function storeKeyAddresses(
  runner: Runner,
  blockchain: string,
  keyId: string,
  addresses: readonly string[],
): Promise<void> {
  await lockAccountKey(runner, blockchain, keyId, 'shared');
  await runner.query(
    `INSERT INTO "account_key_address" ("blockchain", "address", "key_id")
     SELECT $1::text, a."address", $2::uuid FROM unnest($3::text[]) AS a("address") ORDER BY a."address"
     ON CONFLICT ("blockchain", "address") DO NOTHING`,
    [blockchain, keyId, [...addresses]],
  );
}
