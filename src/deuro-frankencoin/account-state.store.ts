import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
import type { Hex } from '../evm/evm-hex';
import { StateBlock } from './contract-state.store';
import { SavingsVersion } from './savings';

/** What one savings contract answered about an address. */
export type StoredPosition = {
  saved: bigint;
  /** `accruedInterest()` at the block of the state: what the contract would have paid there. */
  accrued: bigint;
  claimable: bigint;
  nonCompounding: boolean;
};

/** What the contracts answered about an address, all of it at one block. */
export type StoredAccountState = {
  block: StateBlock;
  /** False once a reorg took the block back, until the address is read again: its height is not known any more then. */
  isOnChain: boolean;
  canRedeem: boolean;
  /** Seconds. */
  holdingDuration: number;
  /** Only the contracts in which the address has a position. */
  savings: Partial<Record<SavingsVersion, StoredPosition>>;
};

/** What the address holds, as the jobs of the EVM networks read it: at another block than the state. */
export type StoredShares = {
  /** Null while the balance could not be read. */
  fps: bigint | null;
  wfps: bigint | null;
  /**
   * FPS that came in after the block of the state, which therefore does not know of them: the transfers, and what the
   * balance holds more than they explain.
   */
  fpsReceivedSince: bigint;
  /** Null before the first read. */
  readAt: Date | null;
};

export type StoredAccount = { address: Hex; state: StoredAccountState | null; shares: StoredShares };

type PositionRow = {
  version: SavingsVersion;
  saved: string;
  accrued: string;
  claimable: string;
  nonCompounding: boolean;
};

type AccountRow = {
  address: Hex;
  balances_at: Date | null;
  fps: string | null;
  wfps: string | null;
  fps_received: string;
  savings: PositionRow[];
} & (
  | { height: string; block_time: Date; can_redeem: boolean; holding_duration: string }
  | { height: null; block_time: null; can_redeem: null; holding_duration: null }
);

const amountOf = (text: string | null): bigint | null => (text === null ? null : BigInt(text));

function stateOf(row: AccountRow): StoredAccountState | null {
  if (row.height === null) {
    return null;
  }
  const positions = row.savings.map(({ version, saved, accrued, claimable, nonCompounding }) => [
    version,
    { saved: BigInt(saved), accrued: BigInt(accrued), claimable: BigInt(claimable), nonCompounding },
  ]);
  return {
    block: { height: Number(row.height), time: new Date(row.block_time) },
    // `rollBackAccounts` of the sync service sets the height of what a reorg took back to 0.
    isOnChain: Number(row.height) > 0,
    canRedeem: row.can_redeem,
    holdingDuration: Number(row.holding_duration),
    savings: Object.fromEntries(positions),
  };
}

/**
 * Reads what the sync service keeps of the EVM address of an account: the state per address in
 * `deuro_frankencoin_account` and `deuro_savings_account` (migration `1799561200000-DeuroFrankencoinAccount`), and its FPS
 * and WFPS in `evm_balance`, which the state does not repeat.
 */
@Injectable()
export class AccountStateStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * Null while the account has no EVM address. One statement, so a position belongs to the state beside it. Every table is
   * read by the keys of the one address. A token without a row is a balance of zero once every token was read.
   */
  async account(walletAccountId: string): Promise<StoredAccount | null> {
    const balance = (assetId: string) =>
      `coalesce((SELECT b."amount" FROM "evm_balance" b
         WHERE b."network_id" = 'Ethereum' AND b."address" = a."address" AND b."asset_id" = '${assetId}'),
         CASE WHEN e."synced_at" IS NOT NULL AND e."incomplete_reads" = 0 THEN 0 END)::text`;
    const rows: AccountRow[] = await this.dataSource.query(
      `SELECT a."address", s."height", s."block_time", s."can_redeem", s."holding_duration",
         e."synced_at" AS "balances_at",
         ${balance('Ethereum:FPS')} AS "fps", ${balance('Ethereum:WFPS')} AS "wfps",
         ((SELECT coalesce(sum(t."amount"), 0) FROM "evm_transfer" t
           WHERE t."network_id" = 'Ethereum' AND t."address" = a."address" AND t."asset_id" = 'Ethereum:FPS'
             AND t."block_time" > s."block_time" AND t."amount" > 0)
          + coalesce((SELECT b."unexplained" FROM "evm_balance" b
             WHERE b."network_id" = 'Ethereum' AND b."address" = a."address" AND b."asset_id" = 'Ethereum:FPS'
               AND b."unexplained" > 0 AND s."height" > 0 AND b."unexplained_height" > s."height"), 0)
         )::text AS "fps_received",
         (SELECT coalesce(jsonb_agg(jsonb_build_object('version', p."version", 'saved', p."saved"::text,
            'accrued', p."accrued_interest"::text, 'claimable', p."claimable_interest"::text,
            'nonCompounding', p."non_compounding")), '[]'::jsonb)
          FROM "deuro_savings_account" p WHERE p."address" = a."address") AS "savings"
       FROM "evm_account_address" a
       LEFT JOIN "deuro_frankencoin_account" s ON s."address" = a."address"
       LEFT JOIN "evm_address" e ON e."network_id" = 'Ethereum' AND e."address" = a."address"
       WHERE a."wallet_account_id" = $1`,
      [walletAccountId],
    );
    if (rows.length === 0) {
      return null;
    }
    const [row] = rows;
    return {
      address: row.address,
      state: stateOf(row),
      shares: {
        fps: amountOf(row.fps),
        wfps: amountOf(row.wfps),
        fpsReceivedSince: BigInt(row.fps_received),
        readAt: row.balances_at && new Date(row.balances_at),
      },
    };
  }
}
