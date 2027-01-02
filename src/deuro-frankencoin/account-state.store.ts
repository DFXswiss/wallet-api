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
  /** Null while the balance could not be read, and after a reorg took its block back until it is read again. */
  fps: bigint | null;
  wfps: bigint | null;
  /** When the balances were last read from the chain. Null before the first read. */
  readAt: Date | null;
  /** Whether that read gave both balances; one whose contract did not answer keeps its former one. */
  areCurrent: boolean;
  /** Whether the contract was asked at the block of the balance of FPS or later, so its answer is about these FPS. */
  isStateOfFps: boolean;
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
  are_current: boolean;
  is_state_of_fps: boolean;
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
   * read by the keys of the one address.
   *
   * ETH has its row at every read, so its height and its time are those of the last one. All balances of a read get its
   * height; a lower one was kept because its contract did not answer. Once a reorg took the block of a balance back, the
   * balance is not known until it is read again itself, also when the new chain has a block of that height
   * (`1799579400000-DeuroFrankencoinShares`). A token without a row is a balance of zero only when the last read got every
   * token and its block is still on the chain.
   */
  async account(walletAccountId: string): Promise<StoredAccount | null> {
    const amount = (row: string) =>
      `CASE WHEN ${row}."height" IS NOT NULL THEN CASE WHEN NOT ${row}."taken_back" THEN ${row}."amount" END
            WHEN NOT n."taken_back" AND NOT e."lacks_token" AND e."incomplete_reads" = 0 THEN 0 END`;
    const isCurrent = (row: string) => `(${amount(row)}) IS NOT NULL AND coalesce(${row}."height" = n."height", true)`;
    const joined = (row: string, assetId: string) =>
      `LEFT JOIN "evm_balance" ${row} ON ${row}."network_id" = 'Ethereum' AND ${row}."address" = a."address"
         AND ${row}."asset_id" = '${assetId}'`;
    const rows: AccountRow[] = await this.dataSource.query(
      `SELECT a."address", s."height", s."block_time", s."can_redeem", s."holding_duration",
         n."read_at" AS "balances_at",
         (${amount('f')})::text AS "fps", (${amount('w')})::text AS "wfps",
         ${isCurrent('f')} AND ${isCurrent('w')} AS "are_current",
         coalesce(NOT f."taken_back" AND f."height" = n."height" AND f."height" <= s."height", false)
           AS "is_state_of_fps",
         (SELECT coalesce(jsonb_agg(jsonb_build_object('version', p."version", 'saved', p."saved"::text,
            'accrued', p."accrued_interest"::text, 'claimable', p."claimable_interest"::text,
            'nonCompounding', p."non_compounding")), '[]'::jsonb)
          FROM "deuro_savings_account" p WHERE p."address" = a."address") AS "savings"
       FROM "evm_account_address" a
       LEFT JOIN "deuro_frankencoin_account" s ON s."address" = a."address"
       LEFT JOIN "evm_address" e ON e."network_id" = 'Ethereum' AND e."address" = a."address"
       ${joined('n', 'Ethereum:ETH')}
       ${joined('f', 'Ethereum:FPS')}
       ${joined('w', 'Ethereum:WFPS')}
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
        readAt: row.balances_at && new Date(row.balances_at),
        areCurrent: row.are_current,
        isStateOfFps: row.is_state_of_fps,
      },
    };
  }
}
