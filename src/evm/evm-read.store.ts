import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { Queryable } from '../database/read-snapshot';
import { checksumAddress } from './evm-address';
import type { EvmTransactionKind } from './evm-api.types';
import { REQUESTED_MINUTES } from './evm-channels';
import type { EvmStoredFees } from './evm-fees';
import type { Hex } from './evm-hex';
import type { EvmNetworkId } from './evm-networks';

type FeeRow = {
  base_fee: string;
  priority_slow: string;
  priority_normal: string;
  priority_fast: string;
  transfer_l1_fee: string;
  synced_at: Date;
};

/** The address of an account on one network, and how far the sync service has read it. */
export type EvmAddressState = {
  address: Hex;
  /** Null before the first sync of the address on this network. */
  syncedAt: Date | null;
  /**
   * The old history is read to its end, every token balance could be read, the ledger explains every balance, and no
   * reorg has taken the block of one.
   */
  complete: boolean;
  /** A comparison the user asked for is not taken up yet, or has not ended. */
  refreshing: boolean;
};

export type EvmStoredBalance = { assetId: string; amount: string };

export type EvmStoredMovement = {
  id: string;
  hash: Hex | null;
  kind: EvmTransactionKind;
  assetId: string;
  amount: string;
  counterparty: Hex | null;
  /** What the address paid; null when another address paid, and when a part of it is not known. */
  fee: string | null;
  /** False when the address paid and a part of the fee is not known. */
  feeKnown: boolean;
  time: Date;
  confirmations: number;
  success: boolean;
};

/** The last entry of a page: the next one begins after it. */
export type EvmMovementPosition = { time: string; id: string };

type StateRow = { address: Hex; synced_at: Date | null; complete: boolean; refreshing: boolean };
type MovementRow = Omit<EvmStoredMovement, 'assetId' | 'time' | 'confirmations'> & {
  asset_id: string;
  block_time: Date;
  confirmations: string;
};

// `$1` is the account, `$2` the network. An account without a synced address has a row all the same. The sync service
// takes up a request for `REQUESTED_MINUTES`; one it did not take up by then is not running anymore. A reorg takes the
// movements of its blocks and sets the address back below them, while the balances stay until they are read again: one
// of a block above the address is not what the movements add up to.
const STATE = `a."address", e."synced_at",
  (e."synced_at" IS NOT NULL AND e."history_done_at" IS NOT NULL AND e."incomplete_reads" = 0 AND NOT EXISTS (
     SELECT 1 FROM "evm_balance" o
     WHERE o."network_id" = $2 AND o."address" = a."address"
       AND (o."unexplained" IS NOT NULL OR o."height" > e."synced_height")
   )) AS "complete",
  (coalesce(a."asked_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})
     AND (e."asked_at" IS NULL OR e."asked_at" < a."asked_at"), false)
   OR coalesce(e."comparing", false)) AS "refreshing"`;
const STATE_FROM = `FROM "evm_account_address" a
  LEFT JOIN "evm_address" e ON e."network_id" = $2 AND e."address" = a."address"
  WHERE a."wallet_account_id" = $1`;

const stateOf = (row: StateRow): EvmAddressState => ({
  address: row.address,
  syncedAt: row.synced_at === null ? null : new Date(row.synced_at),
  complete: row.complete,
  refreshing: row.refreshing,
});

const movementOf = (row: MovementRow): EvmStoredMovement => ({
  id: row.id,
  hash: row.hash,
  kind: row.kind,
  assetId: row.asset_id,
  amount: row.amount,
  counterparty: row.counterparty,
  fee: row.fee,
  feeKnown: row.feeKnown,
  time: new Date(row.block_time),
  confirmations: Number(row.confirmations),
  success: row.success,
});

/** What the EVM routes and the destination check read: what the sync service stored, and the asset registry. */
@Injectable()
export class EvmReadStore {
  constructor(@Inject(DataSource) private readonly db: Pick<DataSource, 'query'>) {}

  /** The stored fees of a network; null before the sync service stored any. */
  async fees(network: EvmNetworkId): Promise<EvmStoredFees | null> {
    const rows: FeeRow[] = await this.db.query(
      `SELECT "base_fee", "priority_slow", "priority_normal", "priority_fast", "transfer_l1_fee", "synced_at"
       FROM "evm_fee" WHERE "network_id" = $1`,
      [network],
    );
    if (rows.length === 0) {
      return null;
    }
    const [row] = rows;
    return {
      baseFee: BigInt(row.base_fee),
      slow: BigInt(row.priority_slow),
      normal: BigInt(row.priority_normal),
      fast: BigInt(row.priority_fast),
      transferL1Fee: BigInt(row.transfer_l1_fee),
      syncedAt: new Date(row.synced_at),
    };
  }

  /** The registry id of the token of this contract on the network; null for a contract the registry does not list. */
  async tokenOf(network: EvmNetworkId, contract: Hex): Promise<string | null> {
    // The registry keeps every contract with the checksum of EIP-55.
    const rows: { id: string }[] = await this.db.query(
      `SELECT "id" FROM "wallet_asset" WHERE "network_id" = $1 AND "contract_address" = $2`,
      [network, checksumAddress(contract)],
    );
    return rows.length === 0 ? null : rows[0].id;
  }

  /**
   * The address of the account with its balances on the network, in the order of the registry: the native coin once it
   * was read, also with 0, and every token above 0. One statement, so the balances belong to the state beside them.
   * Null while the account has no EVM address.
   */
  async account(
    walletAccountId: string,
    network: EvmNetworkId,
    db: Queryable = this.db,
  ): Promise<(EvmAddressState & { balances: EvmStoredBalance[] }) | null> {
    const rows: (StateRow & { balances: EvmStoredBalance[] })[] = await db.query(
      `SELECT ${STATE}, coalesce((
         SELECT jsonb_agg(jsonb_build_object('assetId', b."asset_id", 'amount', b."amount"::text)
                          ORDER BY w."sort_order", w."id")
         FROM "evm_balance" b JOIN "wallet_asset" w ON w."id" = b."asset_id"
         WHERE b."network_id" = $2 AND b."address" = a."address" AND (b."amount" > 0 OR w."type" = 'native')
       ), '[]'::jsonb) AS "balances"
       ${STATE_FROM}`,
      [walletAccountId, network],
    );
    return rows.length === 0 ? null : { ...stateOf(rows[0]), balances: rows[0].balances };
  }

  /**
   * The address of the account with its movements, newest first, from the one after `after` on; of one asset when it is
   * named. One statement, so the movements are those the state beside them speaks of. Null while the account has no EVM
   * address.
   */
  async history(
    walletAccountId: string,
    network: EvmNetworkId,
    { after, assetId, limit }: { after: EvmMovementPosition | null; assetId: string | null; limit: number },
  ): Promise<(EvmAddressState & { movements: EvmStoredMovement[] }) | null> {
    const params: unknown[] = [walletAccountId, network, limit];
    const param = (value: unknown) => `$${params.push(value)}`;
    const conditions: string[] = [];
    if (assetId !== null) {
      conditions.push(`AND "asset_id" = ${param(assetId)}`);
    }
    if (after !== null) {
      // The first part bounds the index; the second leaves out what of the same time was answered already.
      const time = `${param(after.time)}::timestamptz`;
      conditions.push(`AND "block_time" <= ${time} AND ("block_time" < ${time} OR "id" > ${param(after.id)})`);
    }
    // An address without a movement has one row, whose `id` is null. A transfer is in a block, so it has one confirmation
    // at least, also while the stored head is an older one.
    const rows: (StateRow & (MovementRow | { id: null }))[] = await this.db.query(
      `WITH state AS MATERIALIZED (SELECT ${STATE} ${STATE_FROM})
       SELECT state.*, m.* FROM state LEFT JOIN LATERAL (
         SELECT t."id", t."hash", t."kind", t."asset_id", t."amount"::text AS "amount", t."counterparty", t."block_time",
           CASE WHEN x."from" = state."address" AND x."fee_known" THEN x."fee"::text END AS "fee",
           coalesce(x."from" <> state."address" OR x."fee_known", true) AS "feeKnown",
           coalesce(x."success", true) AS "success",
           greatest(coalesce(h."height", 0) - t."height" + 1, 1) AS "confirmations"
         FROM (
           SELECT * FROM "evm_transfer" WHERE "network_id" = $2 AND "address" = state."address" ${conditions.join(' ')}
           ORDER BY "block_time" DESC, "id" LIMIT $3
         ) t
         LEFT JOIN "evm_transaction" x ON x."network_id" = $2 AND x."hash" = t."hash"
         LEFT JOIN "evm_chain_head" h ON h."network_id" = $2
       ) m ON true
       ORDER BY m."block_time" DESC, m."id"`,
      params,
    );
    if (rows.length === 0) {
      return null;
    }
    const movements = rows.filter((row): row is StateRow & MovementRow => row.id !== null).map(movementOf);
    return { ...stateOf(rows[0]), movements };
  }
}
