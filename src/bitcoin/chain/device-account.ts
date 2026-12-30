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
 * ends such a payment for good is {@link releaseForeignPrepares}. Read as well, because a payment of an address that gets
 * its key while the payment is stored is seen by neither of the two transactions. `LIMIT 1`: one primary-key lookup per
 * input. The aliases (`be_*`) are used nowhere else.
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

/**
 * Ends for good, inside the caller's transaction, every live payment that spends from an address of the bound key and
 * that an account other than the bound one prepared and did not submit, whichever way it named its coins: `expires_at`
 * becomes the start of the transaction, so its coins are free, and neither a removal nor a move of the binding makes it
 * live again. Called when a proof binds or moves the key, when an address gets the key later, and before the binding ends.
 * Nothing for a key that is not bound. `addresses` are those that got the key just now; without them it is every address
 * of the key, from `IDX_btc_watched_address_key`. The payments come from `IDX_bitcoin_prepared_payment_inputs` (the
 * expression below is the one of that index), so the cost follows the addresses, not the live payments of the service.
 * One statement locks the rows, in one order, so two of these transactions never wait for each other in a circle.
 */
export async function releaseForeignPrepares(
  runner: Queryable,
  blockchain: string,
  keyId: string,
  addresses?: readonly string[],
): Promise<void> {
  const [binding]: { holder: string }[] = await runner.query(
    `SELECT "wallet_account_id" AS "holder" FROM "account_wallet_binding" WHERE "blockchain" = $1 AND "key_id" = $2`,
    [blockchain, keyId],
  );
  if (!binding) {
    return;
  }
  const keyed = addresses ?? (await addressesOfKey(runner, blockchain, keyId));
  const ids: string[] = [];
  for (let start = 0; start < keyed.length; start += RELEASE_BATCH) {
    const rows: { id: string }[] = await runner.query(
      `SELECT p."id" FROM "bitcoin_prepared_payment" p
       WHERE p."blockchain" = $1 AND p."wallet_account_id" <> $2 AND p."submitted_at" IS NULL AND p."expires_at" > now()
         AND "bitcoin_payment_addresses"(p."inputs") && ARRAY(SELECT unnest($3::text[]))`,
      [blockchain, binding.holder, keyed.slice(start, start + RELEASE_BATCH)],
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

/** Every address that carries the key, whichever account asked for it. */
async function addressesOfKey(runner: Queryable, blockchain: string, keyId: string): Promise<string[]> {
  const rows: { address: string }[] = await runner.query(
    `SELECT "address" FROM "btc_watched_address" WHERE "blockchain" = $1 AND "key_id" = $2`,
    [blockchain, keyId],
  );
  return rows.map((row) => row.address);
}

/**
 * Binds the `xpub` wallet of the account whose key gave a valid proof, inside the caller's transaction, which holds the
 * spend lock of the blockchain, so no payment is stored or queued between a check of the binding and this change. A key
 * another wallet is bound with moves: its binding, and with it the ownership of its addresses, goes to this wallet, and
 * that wallet stays watch-only. What any other account had prepared from the addresses, the earlier one included, is
 * released for good ({@link releaseForeignPrepares}). A wallet that is bound already stays as it is.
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
  await releaseForeignPrepares(runner, blockchain, keyId);
}
