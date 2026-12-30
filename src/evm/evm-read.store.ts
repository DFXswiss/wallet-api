import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { checksumAddress } from './evm-address';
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

/** What the EVM routes and the destination check read: the fees the sync service stored, and the asset registry. */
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
}
