import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable, readSnapshot } from '../database/read-snapshot';
import type { Hex } from '../evm/evm-hex';
import { ContractStateStore, StateBlock, StoredRate } from './contract-state.store';
import { stateIsKnown } from './known-state';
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
  /** Null when the contract did not answer. */
  fps: bigint | null;
  wfps: bigint | null;
  canRedeem: boolean;
  /** Seconds. */
  holdingDuration: number;
  /** Only the contracts in which the address has a position. */
  savings: Partial<Record<SavingsVersion, StoredPosition>>;
};

/** The state is null while it is not known. */
export type StoredAccount = { address: Hex; state: StoredAccountState | null };

type PositionRow = {
  version: SavingsVersion;
  saved: string;
  accrued: string;
  claimable: string;
  nonCompounding: boolean;
};

/**
 * `is_known` is false while the address was never read (`height` and the columns after it are null then), once a reorg took
 * the block back, and for a row whose balances were not asked at its block, until the address is read again.
 */
type AccountRow = {
  address: Hex;
  savings: PositionRow[];
  is_known: boolean;
  height: string | null;
  block_time: Date | null;
  fps: string | null;
  wfps: string | null;
  can_redeem: boolean | null;
  holding_duration: string | null;
};

const amountOf = (text: string | null): bigint | null => (text === null ? null : BigInt(text));

function stateOf(row: AccountRow): StoredAccountState | null {
  if (!row.is_known) {
    return null;
  }
  const positions = row.savings.map(({ version, saved, accrued, claimable, nonCompounding }) => [
    version,
    { saved: BigInt(saved), accrued: BigInt(accrued), claimable: BigInt(claimable), nonCompounding },
  ]);
  return {
    block: { height: Number(row.height), time: new Date(row.block_time) },
    fps: amountOf(row.fps),
    wfps: amountOf(row.wfps),
    canRedeem: row.can_redeem,
    holdingDuration: Number(row.holding_duration),
    savings: Object.fromEntries(positions),
  };
}

/**
 * Reads what the sync service keeps of the EVM address of an account, each address in one row of
 * `deuro_frankencoin_account` and its positions in `deuro_savings_account` (migrations
 * `1799561200000-DeuroFrankencoinAccount` and `1799579400000-DeuroFrankencoinShares`).
 */
@Injectable()
export class AccountStateStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * Null while the account has no EVM address. One statement, so a position belongs to the state beside it, and both
   * tables are read by the key of the one address. Whether the row is known says `stateIsKnown`.
   */
  async account(walletAccountId: string): Promise<StoredAccount | null> {
    const rows: AccountRow[] = await this.dataSource.query(
      `SELECT a."address", s."height", s."block_time", s."can_redeem", s."holding_duration",
         ${stateIsKnown('s')} AS "is_known",
         s."fps_balance" AS "fps", s."wfps_balance" AS "wfps",
         (SELECT coalesce(jsonb_agg(jsonb_build_object('version', p."version", 'saved', p."saved"::text,
            'accrued', p."accrued_interest"::text, 'claimable', p."claimable_interest"::text,
            'nonCompounding', p."non_compounding")), '[]'::jsonb)
          FROM "deuro_savings_account" p WHERE p."address" = a."address") AS "savings"
       FROM "evm_account_address" a
       LEFT JOIN "deuro_frankencoin_account" s ON s."address" = a."address"
       WHERE a."wallet_account_id" = $1`,
      [walletAccountId],
    );
    return rows.length === 0 ? null : { address: rows[0].address, state: stateOf(rows[0]) };
  }

  /**
   * The same with the rates of the savings contracts, none while the state is not known. Both are of one snapshot: a reorg
   * and the state read after it are in both or in neither, so a position never stands beside the rate of another chain.
   */
  accountWithRates(walletAccountId: string): Promise<{ account: StoredAccount | null; rates: StoredRate[] }> {
    return readSnapshot(this.dataSource as DataSource, async (db) => {
      const account = await new AccountStateStore(db).account(walletAccountId);
      return { account, rates: account?.state ? await new ContractStateStore(db).savingsRates() : [] };
    });
  }
}
