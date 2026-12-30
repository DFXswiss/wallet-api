import type { BitcoinNetwork } from '../../bitcoin/bitcoin-network';
import {
  AddressChain,
  DESCRIPTOR_SCRIPT_TYPES,
  WalletDescriptor,
  accountKeyId,
  deriveAddress,
  descriptorAccountKey,
  parseWalletDescriptor,
} from '../../bitcoin/chain/wallet-descriptor';
import type { Queryable, SyncDatabase } from '../database';

/** Addresses per read: about 20 ms of derivation before the other jobs of the process get their turn again. */
export const ADDRESS_KEYS_BATCH = 100;

/** The pause between two runs: as long as the client waits after 409 `AccountSyncPending` (`Retry-After`). */
export const ADDRESS_KEYS_INTERVAL_MS = 5_000;

type KeylessAddress = { walletId: string; address: string; descriptor: string; chain: AddressChain; index: number };

/**
 * Adds the public key to the addresses of `xpub` wallets stored without one (`account_wallet_address.public_key`): those
 * derived before the column existed, or by an instance of wallet-api of an earlier image, and those whose coins did not
 * carry the id of their key yet when wallet-api derived them. wallet-api never derives the missing keys of a payment in
 * its request: until this job has run, a payment of such a wallet is answered 409 `AccountSyncPending`.
 *
 * Each address is written in a transaction of its own: the id of its key with a rewrite of the status it has, on which
 * the trigger `wallet_address_synced` marks its coins and stores what the wallet's account sees of it, then the public
 * key. So an address with its public key always has marked coins, and no statement handles more than one address.
 *
 * One run reads every such address of the blockchain once, in batches. An address its stored descriptor does not derive
 * at its chain and index keeps no key, and the run fails after it filled the others.
 */
export async function fillAddressKeys(
  db: Queryable & Pick<SyncDatabase, 'transaction'>,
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
    for (const row of derived) {
      // The watch row first, as a sync of the address writes it before its trigger writes the wallet's row.
      await db.transaction(async (tx) => {
        await tx.query(
          `UPDATE "btc_watched_address" SET "key_id" = $3, "status" = "status" WHERE "blockchain" = $1 AND "address" = $2`,
          [network.blockchain, row.address, row.keyId],
        );
        await tx.query(
          `UPDATE "account_wallet_address" SET "public_key" = $3 WHERE "wallet_id" = $1 AND "address" = $2`,
          [row.walletId, row.address, row.publicKey],
        );
      });
    }
    after = rows[rows.length - 1];
  }
  if (refused > 0) {
    throw new Error(`${refused} wallet addresses of ${network.blockchain} are not derived by their descriptor`);
  }
}

/** The rows of `rows` their descriptor derives, with the id of the account key and the public key (hex). */
function derivedKeys(network: BitcoinNetwork, rows: readonly KeylessAddress[]) {
  const descriptors = new Map<string, ParsedKey | undefined>();
  return rows.flatMap((row) => {
    if (!descriptors.has(row.descriptor)) {
      descriptors.set(row.descriptor, parsed(network, row.descriptor));
    }
    const key = descriptors.get(row.descriptor);
    const derived = key && deriveAddress(key.descriptor, row.chain, row.index);
    return key && derived?.address === row.address
      ? [
          {
            walletId: row.walletId,
            address: row.address,
            keyId: key.id,
            publicKey: Buffer.from(derived.publicKey).toString('hex'),
          },
        ]
      : [];
  });
}

type ParsedKey = { descriptor: WalletDescriptor; id: string };

function parsed(network: BitcoinNetwork, text: string): ParsedKey | undefined {
  try {
    const descriptor = parseWalletDescriptor(text, network, DESCRIPTOR_SCRIPT_TYPES, { anyOrigin: true });
    return { descriptor, id: accountKeyId(descriptor.scriptType, descriptorAccountKey(descriptor)) };
  } catch {
    return undefined;
  }
}
