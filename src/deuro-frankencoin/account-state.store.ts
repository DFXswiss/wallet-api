import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
import type { Hex } from '../evm/evm-hex';
import { StateBlock } from './contract-state.store';
import { FpsMovement } from './holding-time';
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
   * What came in and went out of FPS after the block of the state, which therefore does not know of it, the oldest first.
   * Null while the stored transfers may lack some of it.
   */
  fpsSince: FpsMovement[] | null;
  /** Null before the first read. */
  readAt: Date | null;
  /** Whether that read gave both balances; one whose contract did not answer keeps its former one. */
  areCurrent: boolean;
};

/** The newest transfers of an address one statement looks at, so its work does not grow with their number. */
export const TRANSFERS_SCANNED = 1_000;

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
  fps_since: { received: string; sent: string; at: number }[] | null;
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

const movementOf = ({ received, sent, at }: AccountRow['fps_since'][number]): FpsMovement => ({
  received: BigInt(received),
  sent: BigInt(sent),
  at,
});

/**
 * Whether the stored transfers are all there were of FPS since the state. The sync service stores the balances and the
 * transfers of one read together (`evm-account-store.ts`), each balance with the height of that read, and the native coin
 * has its row at every read. So nothing came after a state that is not older than that. After an older one the
 * transfers explain the balance of FPS once the history is read, that balance is of this read, nothing of it is
 * unexplained, and no reorg took its block.
 */
const EXPLAINS_FPS = `n."height" <= s."height" OR (e."history_done_at" IS NOT NULL AND f."height" = n."height"
  AND f."unexplained" IS NULL AND n."height" <= e."synced_height")`;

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
   * read by the keys of the one address. A token without a row is a balance of zero once every token was read. The
   * transfers after the state are read newest first from `IDX_evm_transfer_time`, at most `TRANSFERS_SCANNED` of all
   * tokens, because no index has the token and the time: with that many, some may be missing.
   */
  async account(walletAccountId: string): Promise<StoredAccount | null> {
    const amount = (row: string) =>
      `coalesce(${row}."amount", CASE WHEN e."synced_at" IS NOT NULL AND e."incomplete_reads" = 0 THEN 0 END)`;
    const joined = (row: string, assetId: string) =>
      `LEFT JOIN "evm_balance" ${row} ON ${row}."network_id" = 'Ethereum' AND ${row}."address" = a."address"
         AND ${row}."asset_id" = '${assetId}'`;
    const rows: AccountRow[] = await this.dataSource.query(
      `SELECT a."address", s."height", s."block_time", s."can_redeem", s."holding_duration",
         e."synced_at" AS "balances_at",
         ${amount('f')}::text AS "fps", ${amount('w')}::text AS "wfps",
         ${amount('f')} IS NOT NULL AND ${amount('w')} IS NOT NULL
           AND coalesce(f."height" = n."height", true) AND coalesce(w."height" = n."height", true) AS "are_current",
         CASE WHEN ${EXPLAINS_FPS} THEN t."fps_since" END AS "fps_since",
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
       CROSS JOIN LATERAL (
         SELECT CASE WHEN coalesce(sum(m."transfers"), 0) < ${TRANSFERS_SCANNED} THEN
             coalesce(jsonb_agg(jsonb_build_object('received', m."received"::text, 'sent', m."sent"::text,
               'at', ceil(extract(epoch FROM m."block_time"))) ORDER BY m."block_time")
               FILTER (WHERE m."received" > 0 OR m."sent" > 0), '[]'::jsonb) END AS "fps_since"
         FROM (
           SELECT "block_time", count(*) AS "transfers",
             coalesce(sum("amount") FILTER (WHERE "asset_id" = 'Ethereum:FPS' AND "amount" > 0), 0) AS "received",
             coalesce(-sum("amount") FILTER (WHERE "asset_id" = 'Ethereum:FPS' AND "amount" < 0), 0) AS "sent"
           FROM (
             SELECT "asset_id", "amount", "block_time" FROM "evm_transfer"
             WHERE "network_id" = 'Ethereum' AND "address" = a."address" AND "block_time" > s."block_time"
             ORDER BY "block_time" DESC LIMIT ${TRANSFERS_SCANNED}
           ) newest GROUP BY "block_time"
         ) m
       ) t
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
        fpsSince: row.fps_since && row.fps_since.map(movementOf),
        readAt: row.balances_at && new Date(row.balances_at),
        areCurrent: row.are_current,
      },
    };
  }
}
