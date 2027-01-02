import { Queryable } from '../../database/read-snapshot';
import { bitcoinNetwork } from '../bitcoin-network';
import { STATEMENT_TIME } from '../in-flight';
import { lockAccountKey } from './account-key-address';
import { WalletDescriptor, accountKeyId, descriptorChecksum, parseWalletDescriptor } from './wallet-descriptor';

/**
 * Device accounts (README, "Hardware wallets"): an `xpub` wallet whose key signed a challenge of this service is bound
 * to its wallet account (`account_wallet_binding`). The binding makes the account the owner of every address the key
 * derives, now and later, whatever another account asked for, registered or submitted. It is one row for the key: which
 * key derives an address is stored once and for good (`./account-key-address`), so a move writes no address.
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
 * `blockchain` (SQL expressions): a payment from it is neither stored nor live. It holds while the binding stands, and
 * {@link blockedByRemoval} takes over with the commit that removes it; what ends such a payment for good is the job
 * `.releases` of the sync service ({@link endForeignPrepares}) right after the proof or the removal. Read as well, for an
 * address a descriptor of another account derives first while the binding stands, or that is derived while the payment is
 * being stored, which neither of the two transactions sees. `LIMIT 1`: one primary-key lookup per input. The aliases
 * (`be_*`) are used nowhere else.
 */
export const boundElsewhere = (blockchain: string, account: string, inputs: string) => `EXISTS (
  SELECT 1 FROM jsonb_array_elements(${inputs}) be_i
  CROSS JOIN LATERAL (
    SELECT be_k."key_id" FROM "account_key_address" be_k
    WHERE be_k."blockchain" = ${blockchain} AND be_k."address" = be_i->>'address' LIMIT 1) be_a
  JOIN "account_wallet_binding" be_b ON be_b."blockchain" = ${blockchain} AND be_b."key_id" = be_a."key_id"
  WHERE be_b."wallet_account_id" <> ${account})`;

/**
 * SQL: whether an address of the JSON array `inputs` belongs to a key whose binding to another wallet account than
 * `account` was removed after `createdAt` (SQL expressions), while the release of its payments is outstanding: the trigger
 * `key_unbound` leaves the row of work with the removal itself, so what the binding blocked stays blocked without a gap
 * until the job `.releases` has ended it for good and takes the row away. A payment prepared after the removal is free.
 * One that began to be prepared just before it counts as earlier and is refused. The aliases (`br_*`) are used nowhere else.
 */
export const blockedByRemoval = (blockchain: string, account: string, createdAt: string, inputs: string) => `EXISTS (
  SELECT 1 FROM jsonb_array_elements(${inputs}) br_i
  CROSS JOIN LATERAL (
    SELECT br_k."key_id" FROM "account_key_address" br_k
    WHERE br_k."blockchain" = ${blockchain} AND br_k."address" = br_i->>'address' LIMIT 1) br_a
  JOIN "key_release_work" br_w ON br_w."blockchain" = ${blockchain} AND br_w."key_id" = br_a."key_id"
  WHERE br_w."wallet_account_id" <> ${account} AND ${createdAt} <= br_w."released_at")`;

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

/** An account key on a blockchain, by its id (`accountKeyId`). */
export type BoundKey = { blockchain: string; keyId: string };

/**
 * Ends for good what others prepared from addresses a wallet of each key derived just now, when the key is bound
 * ({@link preparesOfOthers}); nothing for a key that is not. The payments of all keys end in one statement, because that
 * alone keeps the order of the locks ({@link endLive}). The sync service derives addresses for a registered descriptor
 * without it: what the binding then blocks stays blocked when the binding is removed ({@link blockedByRemoval}) and is
 * ended by the job, or with a move to its account by {@link endOwnPrepares}, so it is never live again.
 */
export async function releaseForeignPrepares(
  runner: Queryable,
  blockchain: string,
  keys: readonly { keyId: string; addresses: readonly string[] }[],
): Promise<void> {
  const ids: string[] = [];
  for (const { keyId, addresses } of keys) {
    const [binding]: { holder: string }[] = await runner.query(
      `SELECT "wallet_account_id" AS "holder" FROM "account_wallet_binding" WHERE "blockchain" = $1 AND "key_id" = $2`,
      [blockchain, keyId],
    );
    if (binding) {
      ids.push(...(await preparesOfOthers(runner, blockchain, addresses, binding.holder)));
    }
  }
  await endLive(runner, ids);
}

/**
 * Every address of the key, inside the caller's transaction: those any wallet or registered descriptor of any account
 * ever derived with it, also where its watch row went since. The exclusive lock of the key waits for a derivation in
 * progress, so the read after it sees its addresses too.
 */
export async function keyAddresses(runner: Queryable, key: BoundKey): Promise<string[]> {
  await lockAccountKey(runner, key.blockchain, key.keyId, 'exclusive');
  const rows: { address: string }[] = await runner.query(
    `SELECT "address" FROM "account_key_address" WHERE "blockchain" = $1 AND "key_id" = $2`,
    [key.blockchain, key.keyId],
  );
  return rows.map((row) => row.address);
}

/**
 * The ids of every live payment that spends from one of `addresses` and was not submitted, whichever way it named its
 * coins, but those of `holder`. The payments come from `IDX_bitcoin_prepared_payment_inputs` (the expression below is the
 * one of that index), so the cost follows the addresses, not the live payments of the service.
 */
async function preparesOfOthers(
  runner: Queryable,
  blockchain: string,
  addresses: readonly string[],
  holder: string,
): Promise<string[]> {
  const ids: string[] = [];
  for (let start = 0; start < addresses.length; start += RELEASE_BATCH) {
    const rows: { id: string }[] = await runner.query(
      `SELECT p."id" FROM "bitcoin_prepared_payment" p
       WHERE p."blockchain" = $1 AND p."wallet_account_id" <> $2::uuid AND p."submitted_at" IS NULL
         AND p."expires_at" > ${STATEMENT_TIME}
         AND "bitcoin_payment_addresses"(p."inputs") && ARRAY(SELECT unnest($3::text[]))`,
      [blockchain, holder, addresses.slice(start, start + RELEASE_BATCH)],
    );
    ids.push(...rows.map((row) => row.id));
  }
  return ids;
}

/**
 * Ends for good what others prepared from addresses of a key, for the job that runs after a proof or a removal: the
 * payments the binding of another account blocks, and those the removal of such a binding still blocks
 * ({@link blockedByRemoval}). Both are read by the statement that finds the payments: a holder read before it may have
 * lost the key meanwhile, and the payments of the new one would be ended. What was prepared after a removal stays. Each
 * look names at most {@link RELEASE_BATCH} addresses; what all of them found ends in one statement ({@link endLive}).
 */
export async function endForeignPrepares(
  runner: Queryable,
  key: BoundKey,
  addresses: readonly string[],
): Promise<void> {
  const ids: string[] = [];
  for (let start = 0; start < addresses.length; start += RELEASE_BATCH) {
    const rows: { id: string }[] = await runner.query(
      `SELECT p."id" FROM "bitcoin_prepared_payment" p
       WHERE p."blockchain" = $1 AND p."submitted_at" IS NULL AND p."expires_at" > ${STATEMENT_TIME}
         AND "bitcoin_payment_addresses"(p."inputs") && ARRAY(SELECT unnest($3::text[]))
         AND (EXISTS (
             SELECT 1 FROM "account_wallet_binding" b
             WHERE b."blockchain" = $1 AND b."key_id" = $2 AND b."wallet_account_id" <> p."wallet_account_id")
           OR EXISTS (
             SELECT 1 FROM "key_release_work" w
             WHERE w."blockchain" = $1 AND w."key_id" = $2 AND w."wallet_account_id" <> p."wallet_account_id"
               AND p."created_at" <= w."released_at"))`,
      [key.blockchain, key.keyId, addresses.slice(start, start + RELEASE_BATCH)],
    );
    ids.push(...rows.map((row) => row.id));
  }
  await endLive(runner, ids);
}

/**
 * Ends these payments. One statement locks them, in the order of their ids, so two transactions never wait for each other
 * in a circle. That holds for one call per transaction: collect the ids first. A transaction of wallet-api that ends
 * payments of its own account locks them in this order as well (`SpendTransaction.lockLivePrepares`).
 * It stores no `end_reason`: a submit answers 410 `PrepareExpired` without one, which tells the account nothing about the
 * proof of another one, and the sync service may write no more than the end.
 */
async function endLive(runner: Queryable, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await runner.query(
    `UPDATE "bitcoin_prepared_payment" SET "expires_at" = ${STATEMENT_TIME} WHERE "id" IN (
       SELECT p."id" FROM "bitcoin_prepared_payment" p
       WHERE p."id" = ANY($1::uuid[]) AND p."submitted_at" IS NULL AND p."expires_at" > ${STATEMENT_TIME}
       ORDER BY p."id" FOR UPDATE)`,
    [ids],
  );
}

/**
 * Ends for good the live payments the account itself prepared from addresses of the key, in the transaction that moves the
 * key to it: the earlier binding blocked them, and its end would make them live again. Found among the live payments of
 * the account, which `MAX_LIVE_PREPARES` bounds, so the number of addresses of the key does not matter. The exclusive lock
 * of the key waits for a derivation in progress, so its addresses are seen too.
 */
async function endOwnPrepares(runner: Queryable, key: BoundKey, walletAccountId: string): Promise<void> {
  await lockAccountKey(runner, key.blockchain, key.keyId, 'exclusive');
  const rows: { id: string }[] = await runner.query(
    `SELECT p."id" FROM "bitcoin_prepared_payment" p
     WHERE p."wallet_account_id" = $1 AND p."blockchain" = $2 AND p."submitted_at" IS NULL AND p."expires_at" > ${STATEMENT_TIME}
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(p."inputs") i
         CROSS JOIN LATERAL (
           SELECT k."key_id" FROM "account_key_address" k
           WHERE k."blockchain" = $2 AND k."address" = i->>'address' LIMIT 1) a
         WHERE a."key_id" = $3)`,
    [walletAccountId, key.blockchain, key.keyId],
  );
  await endLive(
    runner,
    rows.map((row) => row.id),
  );
}

/**
 * Binds the `xpub` wallet of the account whose key gave a valid proof, inside the caller's transaction, which holds the
 * spend lock of the blockchain, so no payment is stored or queued between a check of the binding and this change. A key
 * another wallet is bound with moves: its binding, and with it the ownership of its addresses, goes to this wallet, and
 * that wallet stays watch-only. From the commit on the binding blocks what any other account had prepared from the
 * addresses ({@link boundElsewhere}). Its end for good grows with the addresses of the key, so it is no part of the
 * request: the trigger `key_bound` leaves the work with this commit, and the job `.releases` of the sync service does it
 * (`src/sync/bitcoin/key-releases.ts`). With a move the payments of this account, which the earlier binding blocked, end
 * here ({@link endOwnPrepares}); those a removed binding still blocks stay with that removal's work
 * ({@link blockedByRemoval}). A wallet that is bound already stays as it is and leaves no work.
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
  if (bound) {
    await endOwnPrepares(runner, { blockchain, keyId }, walletAccountId);
  }
}
