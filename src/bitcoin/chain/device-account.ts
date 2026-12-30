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
 * `blockchain` (SQL expressions): a payment prepared from it before the proof is no longer live. Read where the payment
 * is read, not written at the proof: an account that only asked for an address or registered a descriptor of the key can
 * have prepared from it, and finding all of them would read every address of the wallet. `LIMIT 1`: one primary-key
 * lookup per input. The aliases (`be_*`) are used nowhere else.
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
 * Binds the `xpub` wallet of the account whose key gave a valid proof, inside the caller's transaction, which holds the
 * spend lock of the blockchain, so no payment is stored or queued between a check of the binding and this change. A key
 * another wallet is bound with moves: its binding, and with it the ownership of its addresses, goes to this wallet, the
 * payments prepared from the other one are released, and that wallet stays watch-only. What any other account had
 * prepared from the addresses is no longer live either ({@link boundElsewhere}). A wallet that is bound already stays as
 * it is.
 */
export async function bindDeviceAccount(
  runner: Queryable,
  wallet: { id: string; walletAccountId: string; blockchain: string; accountKey: string },
): Promise<void> {
  const { id, walletAccountId, blockchain, accountKey } = wallet;
  const keyId = accountKeyId('wpkh', accountKey);
  const [bound]: { walletId: string; walletAccountId: string }[] = await runner.query(
    `SELECT "wallet_id" AS "walletId", "wallet_account_id" AS "walletAccountId" FROM "account_wallet_binding"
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
    // Ended for good: they would be live again when the key moves back within their lifetime.
    await runner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now()
       WHERE "wallet_account_id" = $1 AND "encrypted_secret_id" = $2 AND "submitted_at" IS NULL AND "expires_at" > now()`,
      [bound.walletAccountId, bound.walletId],
    );
  }
}
