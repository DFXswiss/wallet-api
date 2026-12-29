import type { BitcoinNetwork } from '../../bitcoin/bitcoin-network';
import {
  AddressChain,
  DESCRIPTOR_SCRIPT_TYPES,
  WalletDescriptor,
  deriveAddress,
  parseWalletDescriptor,
} from '../../bitcoin/chain/wallet-descriptor';
import type { Queryable } from '../database';

/** Addresses per statement: about 20 ms of derivation before the other jobs of the process get their turn again. */
export const ADDRESS_KEYS_BATCH = 100;

/** The pause between two runs: as long as the client waits after 409 `AccountSyncPending` (`Retry-After`). */
export const ADDRESS_KEYS_INTERVAL_MS = 5_000;

type KeylessAddress = { walletId: string; address: string; descriptor: string; chain: AddressChain; index: number };

/**
 * Adds the public key to the addresses of `xpub` wallets stored without one (`account_wallet_address.public_key`): those
 * derived before the column existed, or by an instance of wallet-api of an earlier image. wallet-api stores the key with
 * every address it derives and never derives the missing keys of a payment in its request: until this job has run, a
 * payment of such a wallet is answered 409 `AccountSyncPending`.
 *
 * One run reads every such address of the blockchain once, in batches. An address its stored descriptor does not derive
 * at its chain and index keeps no key, and the run fails after it filled the others.
 */
export async function fillAddressKeys(
  db: Queryable,
  network: BitcoinNetwork,
  batch = ADDRESS_KEYS_BATCH,
): Promise<void> {
  let after = { walletId: '00000000-0000-0000-0000-000000000000', address: '' };
  let refused = 0;
  for (;;) {
    const rows = await db.query<KeylessAddress>(
      `SELECT "wallet_id" AS "walletId", "address", "descriptor", "chain", "derivation_index" AS "index"
       FROM "account_wallet_address"
       WHERE "blockchain" = $1 AND "chain" IS NOT NULL AND "public_key" IS NULL
         AND ("wallet_id", "address") > ($2::uuid, $3::text)
       ORDER BY "wallet_id", "address" LIMIT $4`,
      [network.blockchain, after.walletId, after.address, batch],
    );
    if (rows.length === 0) {
      break;
    }
    const derived = derivedKeys(network, rows);
    refused += rows.length - derived.length;
    await db.query(
      `UPDATE "account_wallet_address" f SET "public_key" = k."key"
       FROM unnest($1::uuid[], $2::text[], $3::text[]) AS k("wallet_id", "address", "key")
       WHERE f."wallet_id" = k."wallet_id" AND f."address" = k."address" AND f."public_key" IS NULL`,
      [derived.map((row) => row.walletId), derived.map((row) => row.address), derived.map((row) => row.key)],
    );
    after = rows[rows.length - 1];
  }
  if (refused > 0) {
    throw new Error(`${refused} wallet addresses of ${network.blockchain} are not derived by their descriptor`);
  }
}

/** The rows of `rows` their descriptor derives, with the public key (hex). */
function derivedKeys(network: BitcoinNetwork, rows: readonly KeylessAddress[]) {
  const descriptors = new Map<string, WalletDescriptor | undefined>();
  return rows.flatMap((row) => {
    if (!descriptors.has(row.descriptor)) {
      descriptors.set(row.descriptor, parsed(network, row.descriptor));
    }
    const descriptor = descriptors.get(row.descriptor);
    const derived = descriptor && deriveAddress(descriptor, row.chain, row.index);
    return derived?.address === row.address
      ? [{ walletId: row.walletId, address: row.address, key: Buffer.from(derived.publicKey).toString('hex') }]
      : [];
  });
}

function parsed(network: BitcoinNetwork, descriptor: string): WalletDescriptor | undefined {
  try {
    return parseWalletDescriptor(descriptor, network, DESCRIPTOR_SCRIPT_TYPES, { anyOrigin: true });
  } catch {
    return undefined;
  }
}
