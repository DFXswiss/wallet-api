import { Queryable } from '../../database/read-snapshot';
import { bitcoinNetwork } from '../bitcoin-network';
import { WalletDescriptor, descriptorChecksum, parseWalletDescriptor } from './wallet-descriptor';

/**
 * Device accounts (README, "Hardware wallets"): an `xpub` wallet whose key signed a challenge of this service is bound
 * to its wallet account (`account_wallet_binding`). The binding makes the account the owner of every address of the
 * wallet (`btc_address_owner` with `account_wallet_id`), whatever another account asked for, registered or submitted.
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
 * Releases every prepared payment of the blockchain, of any account, that was never submitted, is still live and spends
 * an output of one of `addresses`: a submit of it answers 410 `PrepareExpired`. Only an account that owned an address
 * (`owners`), asked for it or registered the descriptor that derives it can have prepared from it (`foreignAddressesOn`
 * of the send store), so only the payments of these accounts are read, not every live one of the blockchain. A DFX Ultra
 * payment spends no such address. The accounts are read first: with their number known, the planner reads the payments of
 * these few accounts instead of compiling a plan (JIT) for the thousands it expects of a join.
 */
async function releasePrepares(
  runner: Queryable,
  blockchain: string,
  addresses: readonly string[],
  owners: readonly string[],
): Promise<void> {
  const accounts: { id: string }[] = await runner.query(
    `SELECT r."wallet_account_id" AS "id" FROM unnest($2::text[]) AS a("address"), LATERAL (
       SELECT s."wallet_account_id" FROM "btc_address_request" s
       WHERE s."blockchain" = $1 AND s."address" = a."address" OFFSET 0) r
     UNION
     SELECT d."wallet_account_id" FROM unnest($2::text[]) AS a("address"), LATERAL (
       SELECT s."descriptor_id" FROM "btc_watched_address" s
       WHERE s."blockchain" = $1 AND s."address" = a."address" LIMIT 1) w, LATERAL (
       SELECT s."wallet_account_id" FROM "btc_wallet_descriptor" s WHERE s."id" = w."descriptor_id" LIMIT 1) d`,
    [blockchain, addresses],
  );
  const rows: { id: string }[] = await runner.query(
    `SELECT p."id" FROM "bitcoin_prepared_payment" p
     WHERE p."wallet_account_id" = ANY($3::uuid[]) AND p."blockchain" = $1 AND p."submitted_at" IS NULL
       AND p."expires_at" > now()
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(p."inputs") AS i WHERE i->>'address' = ANY($2::text[]))`,
    [blockchain, addresses, [...new Set([...owners, ...accounts.map((row) => row.id)])]],
  );
  if (rows.length > 0) {
    await runner.query(`UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() WHERE "id" = ANY($1::uuid[])`, [
      rows.map((row) => row.id),
    ]);
  }
}

/** The addresses of `addresses` the binding of the wallet does not own yet. */
export async function unclaimedAddresses(
  runner: Queryable,
  blockchain: string,
  walletId: string,
  addresses: readonly string[],
): Promise<string[]> {
  const rows: { address: string }[] = await runner.query(
    `SELECT a."address" FROM unnest($3::text[]) AS a("address")
     WHERE NOT EXISTS (SELECT 1 FROM "btc_address_owner" o
                       WHERE o."blockchain" = $1 AND o."address" = a."address" AND o."account_wallet_id" = $2)`,
    [blockchain, walletId, addresses],
  );
  return rows.map((row) => row.address);
}

/**
 * Makes the wallet account the owner of `addresses` by the binding of its wallet, in place of any other owner, and
 * releases what was prepared from the addresses whose ownership changed. Inside the caller's transaction, which holds
 * the spend lock of the blockchain: so no payment is stored between a check of the owner (`insertPrepared`) and this
 * change. In address order.
 */
export async function claimBoundAddresses(
  runner: Queryable,
  blockchain: string,
  walletAccountId: string,
  walletId: string,
  addresses: readonly string[],
): Promise<void> {
  // The subquery of RETURNING reads the state before this statement: the owner that is replaced, null without one.
  const claimed: { address: string; previous: string | null }[] = await runner.query(
    `INSERT INTO "btc_address_owner" AS o ("blockchain", "address", "wallet_account_id", "account_wallet_id")
     SELECT $1, address, $2, $3 FROM unnest($4::text[]) AS address ORDER BY address
     ON CONFLICT ("blockchain", "address") DO UPDATE
       SET "wallet_account_id" = EXCLUDED."wallet_account_id", "account_wallet_id" = EXCLUDED."account_wallet_id"
       WHERE o."account_wallet_id" IS DISTINCT FROM EXCLUDED."account_wallet_id"
     RETURNING o."address", (SELECT b."wallet_account_id" FROM "btc_address_owner" b
                             WHERE b."blockchain" = $1 AND b."address" = o."address") AS "previous"`,
    [blockchain, walletAccountId, walletId, addresses],
  );
  if (claimed.length > 0) {
    await releasePrepares(
      runner,
      blockchain,
      claimed.map((row) => row.address),
      [...new Set(claimed.flatMap((row) => (row.previous === null ? [] : [row.previous])))],
    );
  }
}

/** Whether the `xpub` wallet is bound, its binding locked against a move until the caller's transaction ends. */
export async function lockBinding(runner: Queryable, walletId: string): Promise<boolean> {
  const rows: unknown[] = await runner.query(
    `SELECT 1 FROM "account_wallet_binding" WHERE "wallet_id" = $1 FOR SHARE`,
    [walletId],
  );
  return rows.length > 0;
}

/**
 * Binds the `xpub` wallet of the account whose key gave a valid proof, inside the caller's transaction, which holds the
 * spend lock of the blockchain and the wallet lock of the account. A key another wallet is bound with moves: its binding
 * and the ownership of its addresses go to this wallet, the other one stays watch-only. A wallet that is bound already
 * stays as it is.
 */
export async function bindDeviceAccount(
  runner: Queryable,
  wallet: { id: string; walletAccountId: string; blockchain: string; accountKey: string },
): Promise<void> {
  const { id, walletAccountId, blockchain, accountKey } = wallet;
  const [bound]: { walletId: string }[] = await runner.query(
    `SELECT "wallet_id" AS "walletId" FROM "account_wallet_binding"
     WHERE "blockchain" = $1 AND "account_key" = $2 FOR UPDATE`,
    [blockchain, accountKey],
  );
  if (bound?.walletId === id) {
    return;
  }
  await runner.query(
    `INSERT INTO "account_wallet_binding" ("wallet_id", "wallet_account_id", "blockchain", "account_key")
     VALUES ($1, $2, $3, $4)
     ON CONFLICT ("blockchain", "account_key") DO UPDATE
       SET "wallet_id" = EXCLUDED."wallet_id", "wallet_account_id" = EXCLUDED."wallet_account_id", "bound_at" = now()`,
    [id, walletAccountId, blockchain, accountKey],
  );
  const rows: { address: string }[] = await runner.query(
    `SELECT "address" FROM "account_wallet_address" WHERE "wallet_id" = $1
     UNION
     SELECT "address" FROM "btc_address_owner" WHERE "blockchain" = $2 AND "account_wallet_id" = $3::uuid`,
    [id, blockchain, bound?.walletId ?? null],
  );
  await claimBoundAddresses(
    runner,
    blockchain,
    walletAccountId,
    id,
    rows.map((row) => row.address),
  );
}
