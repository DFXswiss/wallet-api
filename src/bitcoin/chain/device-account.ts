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
 * an output of one of `addresses`: a submit of it answers 410 `PrepareExpired`. A DFX Ultra payment spends no such
 * address.
 */
async function releasePrepares(runner: Queryable, blockchain: string, addresses: readonly string[]): Promise<void> {
  await runner.query(
    `UPDATE "bitcoin_prepared_payment" p SET "expires_at" = now()
     WHERE p."blockchain" = $1 AND p."submitted_at" IS NULL AND p."expires_at" > now()
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(p."inputs") AS i WHERE i->>'address' = ANY($2::text[]))`,
    [blockchain, addresses],
  );
}

/**
 * Makes the wallet account the owner of `addresses` by the binding of its wallet, in place of any other owner, and
 * releases what was prepared from the addresses whose ownership changed. Inside the caller's transaction, in address
 * order.
 */
export async function claimBoundAddresses(
  runner: Queryable,
  blockchain: string,
  walletAccountId: string,
  walletId: string,
  addresses: readonly string[],
): Promise<void> {
  const claimed: { address: string }[] = await runner.query(
    `INSERT INTO "btc_address_owner" AS o ("blockchain", "address", "wallet_account_id", "account_wallet_id")
     SELECT $1, address, $2, $3 FROM unnest($4::text[]) AS address ORDER BY address
     ON CONFLICT ("blockchain", "address") DO UPDATE
       SET "wallet_account_id" = EXCLUDED."wallet_account_id", "account_wallet_id" = EXCLUDED."account_wallet_id"
       WHERE o."account_wallet_id" IS DISTINCT FROM EXCLUDED."account_wallet_id"
     RETURNING "address"`,
    [blockchain, walletAccountId, walletId, addresses],
  );
  if (claimed.length > 0) {
    await releasePrepares(
      runner,
      blockchain,
      claimed.map((row) => row.address),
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
