import type { BitcoinNetwork } from '../../bitcoin/bitcoin-network';
import { storeKeyAddresses } from '../../bitcoin/chain/account-key-address';
import {
  MultisigDescriptor,
  deriveMultisigAddress,
  multisigKeyId,
  parseMultisigDescriptor,
} from '../../bitcoin/chain/multisig-descriptor';
import type { AddressChain } from '../../bitcoin/chain/wallet-descriptor';
import type { Queryable, SyncDatabase } from '../database';
import { Work, unjudged } from '../woken-job';
import { ADDRESS_KEYS_BATCH, markAddress } from './address-keys';

type Database = Queryable & Pick<SyncDatabase, 'transaction'>;

/** SQL: the address `w` of the key set `d` has work for the job, as the trigger `multisig_address_waiting` notifies it. */
const HAS_WORK = `w."multisig_waiting" AND d."removed_at" IS NULL
  AND (w."multisig_keys" IS NULL OR w."status" = 'synced')`;

/** The id of an address in its notification; a removal has the id of the key set. */
const waitingAddress = ({ descriptorId, address }: Pick<WaitingAddress, 'descriptorId' | 'address'>): string =>
  `${descriptorId}:${address}`;

/**
 * The part of `bitcoin.<blockchain>.keys` for the key sets (README, "DFX Ultra"): removals first, then missing keys.
 * `work` reads each under the id its notification names.
 */
export async function syncKeySets(db: Database, network: BitcoinNetwork, work: Work = unjudged): Promise<void> {
  await clearRemovedKeySets(db, network.blockchain, ADDRESS_KEYS_BATCH, work);
  await fillKeySetAddresses(db, network, ADDRESS_KEYS_BATCH, work);
}

/** The ids of all work of the key sets there is, as {@link syncKeySets} reads it. */
export async function presentKeySetWork(db: Queryable, blockchain: string): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    `SELECT "id"::text AS "id" FROM "btc_wallet_descriptor" WHERE "blockchain" = $1 AND "removed_at" IS NOT NULL
     UNION ALL SELECT d."id"::text || ':' || w."address"
     FROM "btc_watched_address" w JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
     WHERE w."blockchain" = $1 AND ${HAS_WORK}`,
    [blockchain],
  );
  return rows.map(({ id }) => id);
}

/**
 * Deletes the key sets their accounts removed (`btc_wallet_descriptor.removed_at`) with their addresses. A batch of
 * addresses leaves the key set in one short transaction that holds the row of the key set, so a registration of the same
 * keys, which takes the row over, comes before or after it and derives what is missing again. Then each address nobody
 * asked for and no wallet holds goes with its coins and transactions, one per transaction; the others stay watched. What
 * a stopped run leaves is an address without a descriptor and a request, which the expiry deletes.
 */
export async function clearRemovedKeySets(
  db: Database,
  blockchain: string,
  batch = ADDRESS_KEYS_BATCH,
  work: Work = unjudged,
): Promise<void> {
  const removed = await work.read(
    () =>
      db.query<{ id: string }>(
        `SELECT "id" FROM "btc_wallet_descriptor" WHERE "blockchain" = $1 AND "removed_at" IS NOT NULL ORDER BY "id"`,
        [blockchain],
      ),
    ({ id }) => [id],
  );
  for (const { id } of removed) {
    let addresses: { address: string }[];
    do {
      addresses = await db.transaction((tx) => detachSome(tx, id, batch));
      for (const { address } of addresses) {
        await db.query(
          `DELETE FROM "btc_watched_address" w
           WHERE w."blockchain" = $1 AND w."address" = $2 AND w."descriptor_id" IS NULL
             AND NOT EXISTS (SELECT 1 FROM "btc_address_request" r
                             WHERE r."blockchain" = w."blockchain" AND r."address" = w."address")
             AND NOT EXISTS (SELECT 1 FROM "account_wallet_address" f
                             WHERE f."blockchain" = w."blockchain" AND f."address" = w."address")`,
          [blockchain, address],
        );
      }
    } while (addresses.length === batch);
    await db.query(
      `DELETE FROM "btc_wallet_descriptor" d WHERE d."id" = $1 AND d."removed_at" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "btc_watched_address" w WHERE w."descriptor_id" = d."id")`,
      [id],
    );
    work.done([id]);
  }
}

/** Takes at most `batch` addresses out of the key set while it is still removed; answers them. */
async function detachSome(tx: Queryable, id: string, batch: number): Promise<{ address: string }[]> {
  const held = await tx.query(
    `SELECT 1 FROM "btc_wallet_descriptor" WHERE "id" = $1 AND "removed_at" IS NOT NULL FOR SHARE`,
    [id],
  );
  if (held.length === 0) {
    return [];
  }
  return tx.query<{ address: string }>(
    `WITH "some" AS (
       SELECT s."blockchain", s."address" FROM "btc_watched_address" s
       WHERE s."descriptor_id" = $1 ORDER BY s."address" LIMIT $2 FOR UPDATE)
     UPDATE "btc_watched_address" w SET "descriptor_id" = NULL, "chain" = NULL, "derivation_index" = NULL
     FROM "some" s WHERE w."blockchain" = s."blockchain" AND w."address" = s."address" RETURNING w."address"`,
    [id, batch],
  );
}

type WaitingAddress = {
  descriptorId: string;
  address: string;
  chain: AddressChain;
  index: number;
  descriptor: string;
};

/**
 * Gives the addresses of the key sets what a payment needs of them, where it is missing (`multisig_waiting`): the three
 * public keys and the id of the key set of an address stored without them, and that id on the coins and transactions a
 * sync wrote before the address had it. Until then a payment of the key set answers 409 `AccountSyncPending`. Which key
 * derives the addresses is stored first (`storeKeyAddresses`), so the account the key set is bound to owns them. Bounded
 * as `fillAddressKeys` is, and like there an address with a row another transaction holds is tried again. An address its
 * descriptor does not derive gets nothing, and the run fails after the others.
 */
export async function fillKeySetAddresses(
  db: Database,
  network: BitcoinNetwork,
  batch = ADDRESS_KEYS_BATCH,
  work: Work = unjudged,
): Promise<void> {
  const { blockchain } = network;
  const descriptors = new Map<string, MultisigDescriptor>();
  let after = '';
  let refused = 0;
  for (;;) {
    const rows = await work.read(
      () =>
        db.query<WaitingAddress>(
          `SELECT w."descriptor_id" AS "descriptorId", w."address", w."chain", w."derivation_index" AS "index",
             d."descriptor"
           FROM "btc_watched_address" w JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
           WHERE ${HAS_WORK} AND w."blockchain" = $1 AND w."address" > $2
           ORDER BY w."address" LIMIT $3`,
          [blockchain, after, batch],
        ),
      (row) => [waitingAddress(row)],
    );
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      const descriptor = descriptors.get(row.descriptor) ?? parseMultisigDescriptor(row.descriptor, network);
      descriptors.set(row.descriptor, descriptor);
      const derived = deriveMultisigAddress(descriptor, row.chain, row.index);
      if (derived.address !== row.address) {
        refused += 1;
        continue;
      }
      const keyId = multisigKeyId(descriptor);
      // The key before the row of the address, in one transaction: the lock of the key stands until its end.
      await db.transaction(async (tx) => {
        await storeKeyAddresses(tx, blockchain, keyId, [row.address]);
        await tx.query(
          `UPDATE "btc_watched_address" SET "multisig_keys" = $4, "key_id" = $5
           WHERE "blockchain" = $1 AND "address" = $2 AND "descriptor_id" = $3
             AND ("multisig_keys" IS DISTINCT FROM $4::text[] OR "key_id" IS DISTINCT FROM $5::uuid)`,
          [blockchain, row.address, row.descriptorId, derived.publicKeys, keyId],
        );
      });
      if (await markAddress(db, blockchain, row.address, keyId)) {
        work.done([waitingAddress(row)]);
      } else {
        work.unfinished();
      }
    }
    after = rows[rows.length - 1].address;
  }
  if (refused > 0) {
    throw new Error(`${refused} addresses of ${blockchain} are not derived by their key set`);
  }
}
