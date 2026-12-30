import { Queryable } from '../../database/read-snapshot';
import { bitcoinNetwork } from '../bitcoin-network';
import { WalletDescriptor, accountKeyId, descriptorChecksum, parseWalletDescriptor } from './wallet-descriptor';

/**
 * Device accounts (README, "Hardware wallets"): an `xpub` wallet whose key signed a challenge of this service is bound
 * to its wallet account (`account_wallet_binding`). The binding makes the account the owner of every address the key
 * derives, now and later, whatever another account asked for, registered or submitted. It is one row for the key: every
 * derived address carries its key (`btc_watched_address.key_id`), so a binding and a move cost the same for a wallet of
 * any number of addresses.
 */

/** The master fingerprint this service stores for a key without an origin: no device can be found by it. */
const NO_FINGERPRINT = 0;

/**
 * The parsed account descriptor of an `xpub` wallet that can be a device account: `wpkh` of a key at the BIP-84 account
 * path of its network with a real master fingerprint; undefined for every other one.
 */
export function deviceAccountDescriptor(blockchain: string, descriptor: string): WalletDescriptor | undefined {
  const network = bitcoinNetwork(blockchain);
  if (!network) {
    return undefined;
  }
  try {
    const parsed = parseWalletDescriptor(descriptor, network, ['wpkh']);
    return parsed.origin.fingerprint === NO_FINGERPRINT ? undefined : parsed;
  } catch {
    return undefined;
  }
}

/**
 * The message a key signs to bind its registration, in its one fixed form: the checksum of the registration's
 * descriptor (its text up to `#`) and the nonce of the challenge. It is no text of a sign-in.
 */
export function keyProofMessage(descriptor: string, nonce: string): string {
  return `DFX Web Wallet key proof ${descriptorChecksum(descriptor.split('#')[0])} ${nonce}`;
}

/**
 * SQL: whether an address of the JSON array `inputs` belongs to a key bound to another wallet account than `account` on
 * `blockchain` (SQL expressions): a payment from it is neither stored nor live. It holds while the binding stands; what
 * ends such a payment for good is {@link releaseKey}, at the latest before the binding ends. Read as well, for an address
 * that gets its key while the binding stands: from the job `.keys`, or while the payment is being stored, which neither
 * of the two transactions sees. `LIMIT 1`: one primary-key lookup per input. The aliases (`be_*`) are used nowhere else.
 */
export const boundElsewhere = (blockchain: string, account: string, inputs: string) => `EXISTS (
  SELECT 1 FROM jsonb_array_elements(${inputs}) be_i
  CROSS JOIN LATERAL (
    SELECT be_w."key_id" FROM "btc_watched_address" be_w
    WHERE be_w."blockchain" = ${blockchain} AND be_w."address" = be_i->>'address' LIMIT 1) be_a
  JOIN "account_wallet_binding" be_b ON be_b."blockchain" = ${blockchain} AND be_b."key_id" = be_a."key_id"
  WHERE be_b."wallet_account_id" <> ${account})`;

/** Whether the `xpub` wallet is bound. */
export async function isBound(runner: Queryable, walletId: string): Promise<boolean> {
  const rows: unknown[] = await runner.query(`SELECT 1 FROM "account_wallet_binding" WHERE "wallet_id" = $1`, [
    walletId,
  ]);
  return rows.length > 0;
}

/**
 * Addresses one look at the payments names. PostgreSQL compares each payment it finds with every address of the look, so
 * one look with every address of a key would cost their product. The addresses come from a subquery: for a known array the
 * planner adds up the frequency of each address, expects most payments, and reads them all.
 */
export const RELEASE_BATCH = 250;

/** An account key on a blockchain: `accountKey` as `account_wallet` stores it, `keyId` as the addresses carry it. */
export type BoundKey = { blockchain: string; accountKey: string; keyId: string };

/**
 * Ends for good what others prepared from addresses that got the key just now, when the key is bound
 * ({@link endPrepares}); nothing for a key that is not. The transaction that writes the key calls it. The job `.keys` of
 * the sync service writes keys without it: what the binding then blocks is ended before the binding ends
 * ({@link releaseKey}), so it is never live again.
 */
export async function releaseForeignPrepares(
  runner: Queryable,
  blockchain: string,
  keyId: string,
  addresses: readonly string[],
): Promise<void> {
  const [binding]: { holder: string }[] = await runner.query(
    `SELECT "wallet_account_id" AS "holder" FROM "account_wallet_binding" WHERE "blockchain" = $1 AND "key_id" = $2`,
    [blockchain, keyId],
  );
  if (binding) {
    await endPrepares(runner, blockchain, addresses, binding.holder);
  }
}

/**
 * Ends for good what was prepared from any address of the key ({@link endPrepares}), but the payments of `holder`; null
 * ends those of every account. Called whenever the binding of the key begins, moves or ends, by the transaction that
 * does it and holds the row of the binding: so no payment a binding ever blocked is live again after it, whichever order
 * proofs, moves, removals and the job `.keys` come in. The addresses stored without the key get it first
 * ({@link keyStoredAddresses}); that waits for a job that is writing one of them, so the read after it sees them all.
 */
export async function releaseKey(runner: Queryable, key: BoundKey, holder: string | null): Promise<void> {
  await keyStoredAddresses(runner, key);
  const rows: { address: string }[] = await runner.query(
    `SELECT "address" FROM "btc_watched_address" WHERE "blockchain" = $1 AND "key_id" = $2`,
    [key.blockchain, key.keyId],
  );
  await endPrepares(
    runner,
    key.blockchain,
    rows.map((row) => row.address),
    holder,
  );
}

/**
 * Gives the key to the addresses `xpub` wallets of any account hold without it: stored before `btc_watched_address` had
 * the column, or by an instance of wallet-api of an earlier image. The job `.keys` would do the same within seconds
 * (`fillAddressKeys`), and still marks their coins and adds their public keys. Only those rows are read
 * (`IDX_account_wallet_address_key_missing`), almost always none. The rows are locked in address order, as requests and
 * the sync service lock them.
 */
async function keyStoredAddresses(runner: Queryable, { blockchain, accountKey, keyId }: BoundKey): Promise<void> {
  const rows: { address: string }[] = await runner.query(
    `SELECT DISTINCT f."address" FROM "account_wallet" a
     JOIN "account_wallet_address" f ON f."wallet_id" = a."id" AND f."blockchain" = a."blockchain"
     WHERE a."blockchain" = $1 AND a."account_key" = $2 AND a."kind" = 'xpub' AND f."script_type" = 'wpkh'
       AND f."chain" IS NOT NULL AND f."public_key" IS NULL`,
    [blockchain, accountKey],
  );
  if (rows.length > 0) {
    await runner.query(
      `UPDATE "btc_watched_address" SET "key_id" = $3 WHERE "blockchain" = $1 AND "address" IN (
         SELECT w."address" FROM "btc_watched_address" w
         WHERE w."blockchain" = $1 AND w."address" = ANY($2::text[]) AND w."key_id" IS NULL
         ORDER BY w."address" FOR NO KEY UPDATE)`,
      [blockchain, rows.map((row) => row.address), keyId],
    );
  }
}

/**
 * Ends for good, inside the caller's transaction, every live payment that spends from one of `addresses` and was not
 * submitted, whichever way it named its coins, but those of `holder` (null: of every account): `expires_at` becomes the
 * start of the transaction, so its coins are free. The payments come from `IDX_bitcoin_prepared_payment_inputs` (the
 * expression below is the one of that index), so the cost follows the addresses, not the live payments of the service.
 * One statement locks the rows, in one order, so two of these transactions never wait for each other in a circle.
 */
async function endPrepares(
  runner: Queryable,
  blockchain: string,
  addresses: readonly string[],
  holder: string | null,
): Promise<void> {
  const ids: string[] = [];
  for (let start = 0; start < addresses.length; start += RELEASE_BATCH) {
    const rows: { id: string }[] = await runner.query(
      `SELECT p."id" FROM "bitcoin_prepared_payment" p
       WHERE p."blockchain" = $1 AND p."wallet_account_id" IS DISTINCT FROM $2::uuid AND p."submitted_at" IS NULL
         AND p."expires_at" > now()
         AND "bitcoin_payment_addresses"(p."inputs") && ARRAY(SELECT unnest($3::text[]))`,
      [blockchain, holder, addresses.slice(start, start + RELEASE_BATCH)],
    );
    ids.push(...rows.map((row) => row.id));
  }
  if (ids.length > 0) {
    await runner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() WHERE "id" IN (
         SELECT p."id" FROM "bitcoin_prepared_payment" p
         WHERE p."id" = ANY($1::uuid[]) AND p."submitted_at" IS NULL AND p."expires_at" > now()
         ORDER BY p."id" FOR UPDATE)`,
      [ids],
    );
  }
}

/**
 * Binds the `xpub` wallet of the account whose key gave a valid proof, inside the caller's transaction, which holds the
 * spend lock of the blockchain, so no payment is stored or queued between a check of the binding and this change. A key
 * another wallet is bound with moves: its binding, and with it the ownership of its addresses, goes to this wallet, and
 * that wallet stays watch-only. What any other account had prepared from the addresses is released for good
 * ({@link releaseKey}); with a move also what this account had, because the earlier binding blocked it. A wallet that is
 * bound already stays as it is.
 */
export async function bindDeviceAccount(
  runner: Queryable,
  wallet: { id: string; walletAccountId: string; blockchain: string; accountKey: string },
): Promise<void> {
  const { id, walletAccountId, blockchain, accountKey } = wallet;
  const keyId = accountKeyId('wpkh', accountKey);
  const [bound]: { walletId: string }[] = await runner.query(
    `SELECT "wallet_id" AS "walletId" FROM "account_wallet_binding"
     WHERE "blockchain" = $1 AND "key_id" = $2 FOR UPDATE`,
    [blockchain, keyId],
  );
  if (bound?.walletId === id) {
    return;
  }
  await runner.query(
    `INSERT INTO "account_wallet_binding" ("wallet_id", "wallet_account_id", "blockchain", "key_id")
     VALUES ($1, $2, $3, $4)
     ON CONFLICT ("blockchain", "key_id") DO UPDATE
       SET "wallet_id" = EXCLUDED."wallet_id", "wallet_account_id" = EXCLUDED."wallet_account_id", "bound_at" = now()`,
    [id, walletAccountId, blockchain, keyId],
  );
  await releaseKey(runner, { blockchain, accountKey, keyId }, bound ? null : walletAccountId);
}
