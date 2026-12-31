import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../../database/read-snapshot';
import type {
  BitcoinPreparedInput,
  BitcoinPreparedOutput,
  PrepareEndReason,
} from '../../entities/bitcoin-prepared-payment.entity';
import type { OutgoingRow } from '../bitcoin-send.store';
import {
  CHAIN_DESCRIPTOR_ADVISORY_LOCK,
  CHAIN_DESCRIPTOR_KEY_ADVISORY_LOCK,
  MULTISIG_DESCRIPTOR_PREFIX,
} from '../chain/chain.store';
import { forgottenPrepare, forgottenPrepareSql } from '../prepare-kin';

/** A registered DFX Ultra account: a `wsh(sortedmulti(2,...))` row of `btc_wallet_descriptor`. */
export type UltraDescriptorRow = {
  id: string;
  walletAccountId: string | null;
  descriptor: string;
  scannedAt: Date | null;
};

/** An address the sync service derived from an Ultra descriptor, with its sync state. */
export type UltraAddressRow = {
  address: string;
  chain: 0 | 1;
  index: number;
  status: 'pending' | 'synced' | 'error';
  /** Transactions touching the address. */
  txCount: number;
};

/** A prepared payment of an Ultra account, with its stored PSBT. */
export type UltraPreparedRow = {
  id: string;
  walletAccountId: string;
  multisigDescriptorId: string;
  txid: string;
  psbt: string;
  inputs: BitcoinPreparedInput[];
  outputs: BitcoinPreparedOutput[];
  submittedAt: Date | null;
  live: boolean;
  /** Why it ended; null while it is live or when no cause was recorded. */
  endReason: PrepareEndReason | null;
};

const DESCRIPTOR_COLUMNS = `"id", "wallet_account_id" AS "walletAccountId", "descriptor", "scanned_at" AS "scannedAt"`;

const OUTGOING_COLUMNS = `"txid", "prepare_id" AS "prepareId", "status", "attempts", "last_error" AS "lastError",
  "amount", "fee", "destination", "created_at" AS "createdAt", "broadcast_at" AS "broadcastAt",
  "confirmed_at" AS "confirmedAt", "block_height" AS "blockHeight"`;

/**
 * The database side of the DFX Ultra routes (README, "DFX Ultra"): the registration of the account's descriptor in
 * `btc_wallet_descriptor`, the addresses the sync service derived from it, its prepared payments and its outbox rows.
 * Nothing here reaches anything but the database of wallet-api. The reads take the runner of a read snapshot.
 */
@Injectable()
export class UltraStore {
  constructor(@Inject(DataSource) private readonly dataSource: DataSource) {}

  /**
   * Registers an Ultra descriptor for the wallet account, identified by its key set (`accountKey`, see
   * `multisigAccountKey`): the same key set again answers the stored row (`walletAccountId` tells whose it is). A new
   * one is inserted only while the account has fewer than `max` Ultra accounts of the blockchain, else `undefined`.
   * Under the locks of the key set and then of the account, in the order of the single-key registration.
   */
  registerDescriptor(
    blockchain: string,
    walletAccountId: string,
    descriptor: string,
    accountKey: string,
    max: number,
  ): Promise<UltraDescriptorRow | undefined> {
    return this.dataSource.transaction(async (manager) => {
      const lock = `SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text || ':' || $3::text))`;
      await manager.query(lock, [CHAIN_DESCRIPTOR_KEY_ADVISORY_LOCK, blockchain, accountKey]);
      await manager.query(lock, [CHAIN_DESCRIPTOR_ADVISORY_LOCK, blockchain, walletAccountId]);
      const find = async (): Promise<UltraDescriptorRow | undefined> =>
        (
          await manager.query(
            `SELECT ${DESCRIPTOR_COLUMNS} FROM "btc_wallet_descriptor" WHERE "blockchain" = $1 AND "account_key" = $2`,
            [blockchain, accountKey],
          )
        )[0];
      const existing = await find();
      if (existing) {
        return existing;
      }
      const [count] = await manager.query(
        `SELECT count(*)::int AS "count" FROM "btc_wallet_descriptor"
         WHERE "blockchain" = $1 AND "wallet_account_id" = $2 AND "descriptor" LIKE '${MULTISIG_DESCRIPTOR_PREFIX}'`,
        [blockchain, walletAccountId],
      );
      if (count.count >= max) {
        return undefined;
      }
      await manager.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
         VALUES ($1, $2, $3, $4)`,
        [blockchain, walletAccountId, descriptor, accountKey],
      );
      return (await find()) as UltraDescriptorRow;
    });
  }

  /** The account's Ultra descriptors of the blockchain, in the order of registration; only `id` when given. */
  descriptors(
    runner: Queryable,
    blockchain: string,
    walletAccountId: string,
    id: string | null,
  ): Promise<UltraDescriptorRow[]> {
    return runner.query(
      `SELECT ${DESCRIPTOR_COLUMNS} FROM "btc_wallet_descriptor"
       WHERE "blockchain" = $1 AND "wallet_account_id" = $2 AND "descriptor" LIKE '${MULTISIG_DESCRIPTOR_PREFIX}'
         AND ($3::uuid IS NULL OR "id" = $3::uuid)
       ORDER BY "created_at", "id"`,
      [blockchain, walletAccountId, id],
    );
  }

  /**
   * The addresses the sync service derived from the descriptor, receive first, then change, by index. An address
   * another account owns (`btc_address_owner`: it submitted a validly signed spend of it first) is left out, as for the
   * single-key descriptors: a descriptor proves no control of its keys.
   */
  async addresses(
    runner: Queryable,
    blockchain: string,
    walletAccountId: string,
    descriptorId: string,
  ): Promise<UltraAddressRow[]> {
    const rows: (Omit<UltraAddressRow, 'txCount'> & { txCount: string })[] = await runner.query(
      `SELECT w."address", w."chain", w."derivation_index" AS "index", w."status",
         (SELECT count(*) FROM "btc_address_transaction" a
          WHERE a."blockchain" = w."blockchain" AND a."address" = w."address") AS "txCount"
       FROM "btc_watched_address" w
       WHERE w."blockchain" = $1 AND w."descriptor_id" = $3
         AND NOT EXISTS (
           SELECT 1 FROM "btc_address_owner" o
           WHERE o."blockchain" = w."blockchain" AND o."address" = w."address" AND o."wallet_account_id" <> $2)
       ORDER BY w."chain", w."derivation_index"`,
      [blockchain, walletAccountId, descriptorId],
    );
    return rows.map((row) => ({ ...row, txCount: Number(row.txCount) }));
  }

  /**
   * The outbox rows of the Ultra account that are not final yet, and those that became final within `recentMs`,
   * newest first.
   */
  outgoing(
    runner: Queryable,
    walletAccountId: string,
    blockchain: string,
    descriptorId: string,
    recentMs: number,
    limit: number,
  ): Promise<OutgoingRow[]> {
    return runner.query(
      `SELECT ${OUTGOING_COLUMNS} FROM "btc_outgoing_transaction"
       WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "multisig_descriptor_id" = $3
         AND ("status" IN ('queued', 'broadcast')
              OR "updated_at" > now() - make_interval(secs => $4::double precision / 1000))
       ORDER BY "created_at" DESC, "txid" LIMIT $5`,
      [walletAccountId, blockchain, descriptorId, recentMs, limit],
    );
  }

  /**
   * The account's prepared payment of an Ultra account, with its stored PSBT. One whose row was deleted while another of
   * the same transaction is left is answered as ended (`../prepare-kin.ts`).
   */
  async findPrepared(id: string, walletAccountId: string, blockchain: string): Promise<UltraPreparedRow | undefined> {
    const find = async (condition: string): Promise<UltraPreparedRow | undefined> =>
      (
        await this.dataSource.query(
          `SELECT "id", "wallet_account_id" AS "walletAccountId", "multisig_descriptor_id" AS "multisigDescriptorId",
             "txid", "psbt", "inputs", "outputs", "submitted_at" AS "submittedAt",
             "expires_at" > clock_timestamp() AS "live", "end_reason" AS "endReason"
           FROM "bitcoin_prepared_payment"
           WHERE ${condition} AND "wallet_account_id" = $2 AND "blockchain" = $3
             AND "multisig_descriptor_id" IS NOT NULL LIMIT 1`,
          [id, walletAccountId, blockchain],
        )
      )[0];
    return (await find('"id" = $1')) ?? forgottenPrepare(id, await find(forgottenPrepareSql));
  }
}
