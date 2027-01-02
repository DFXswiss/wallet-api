import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
import { EquityState } from './equity-math';
import { RateState, SavingsVersion } from './savings';

/** The block a stored state was read at. */
export type StateBlock = { height: number; time: Date };

/** The rate of a savings contract. */
export type StoredRate = { version: SavingsVersion; rate: RateState; block: StateBlock };

type BlockRow = { height: string; block_time: Date };

const blockOf = (row: BlockRow): StateBlock => ({ height: Number(row.height), time: new Date(row.block_time) });

/**
 * Reads the contract state the sync service keeps in `frankencoin_state` and `deuro_savings_state` (migration
 * `1799553700000-DeuroFrankencoinState`); the database role `wallet_api` may not write them.
 */
@Injectable()
export class ContractStateStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /** The reserve of FPS, or null while the sync service has not stored it. */
  async equity(): Promise<{ state: EquityState; block: StateBlock } | null> {
    const rows: ({ equity: string; total_supply: string } & BlockRow)[] = await this.dataSource.query(
      `SELECT "equity", "total_supply", "height", "block_time" FROM "frankencoin_state" WHERE "id" = 1`,
    );
    if (rows.length === 0) {
      return null;
    }
    const [row] = rows;
    return { state: { equity: BigInt(row.equity), totalSupply: BigInt(row.total_supply) }, block: blockOf(row) };
  }

  /** The rates of both savings contracts, the former one first; empty while the sync service has not stored them. */
  async savingsRates(): Promise<StoredRate[]> {
    const rows: ({
      version: SavingsVersion;
      current_rate_ppm: number;
      next_rate_ppm: number;
      next_change: string;
      apply_change_fails: boolean;
    } & BlockRow)[] = await this.dataSource.query(
      `SELECT "version", "current_rate_ppm", "next_rate_ppm", "next_change", "apply_change_fails", "height", "block_time"
       FROM "deuro_savings_state" ORDER BY "version"`,
    );
    return rows.map((row) => {
      const block = blockOf(row);
      const rate = {
        currentRatePpm: row.current_rate_ppm,
        nextRatePpm: row.next_rate_ppm,
        nextChange: Number(row.next_change),
        applyChangeFails: row.apply_change_fails,
        readAt: Math.floor(block.time.getTime() / 1000),
      };
      return { version: row.version, rate, block };
    });
  }
}
