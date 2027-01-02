import { RELOAD_KEY } from '../../deuro-frankencoin/reload-key';
import type { SavingsVersion } from '../../deuro-frankencoin/savings';
import type { SyncDatabase } from '../database';
import { lockHead } from './evm-ledger-store';
import type { EvmBlock } from './evm-provider';
import { EvmCheckpoint, EvmStore } from './evm-store';

export type FrankencoinState = { equity: bigint; totalSupply: bigint; price: bigint };

export type SavingsState = {
  version: SavingsVersion;
  currentRatePpm: bigint;
  nextRatePpm: bigint;
  /** Seconds since 1970. */
  nextChange: bigint;
  applyChangeFails: boolean;
  currentTicks: bigint;
  deuroEquity: bigint;
};

/** The state of the contracts at one block. */
export type ContractState = {
  block: Pick<EvmBlock, 'height' | 'time'>;
  frankencoin: FrankencoinState;
  savings: readonly SavingsState[];
};

/** Every column of the row but its key takes the new value, unless the row holds a newer block. */
const upsert = (table: string, key: string, columns: readonly string[]): string =>
  `INSERT INTO "${table}" (${[key, ...columns].map((column) => `"${column}"`).join(', ')})
   VALUES (${[key, ...columns].map((_, index) => `$${index + 1}`).join(', ')})
   ON CONFLICT ("${key}") DO UPDATE SET ${columns.map((column) => `"${column}" = EXCLUDED."${column}"`).join(', ')}
   WHERE "${table}"."height" <= EXCLUDED."height"`;

const SAVE_FRANKENCOIN = upsert('frankencoin_state', 'id', ['equity', 'total_supply', 'price', 'height', 'block_time']);
const SAVE_SAVINGS = upsert('deuro_savings_state', 'version', [
  'current_rate_ppm',
  'next_rate_ppm',
  'next_change',
  'apply_change_fails',
  'current_ticks',
  'deuro_equity',
  'height',
  'block_time',
]);

const STORED_BLOCK = `SELECT "height", "block_time" FROM "frankencoin_state"`;

/** The tables of the contract state of the feature `dEUROFrankencoin` (docs/sync-service.md, "EVM networks"). */
export class DeuroFrankencoinStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query' | 'transaction'>) {}

  /** The reloads that are not done, each named by its last accepted request as `NOTIFY` names it (`RELOAD_KEY`). */
  async pendingReloads(): Promise<string[]> {
    const rows = await this.db.query<{ key: string }>(
      `SELECT ${RELOAD_KEY} AS "key" FROM "deuro_frankencoin_reload" WHERE "done_at" IS NULL`,
    );
    return rows.map(({ key }) => key);
  }

  /**
   * Marks these reloads as done, unless the account asked again meanwhile; the trigger of the table tells the accounts
   * that asked. Answers the name of each reload it ended.
   */
  async completeReloads(keys: readonly string[]): Promise<string[]> {
    const rows = await this.db.query<{ key: string }>(
      `UPDATE "deuro_frankencoin_reload" SET "done_at" = clock_timestamp()
       WHERE "done_at" IS NULL AND ${RELOAD_KEY} = ANY($1::text[])
       RETURNING ${RELOAD_KEY} AS "key"`,
      [keys],
    );
    return rows.map(({ key }) => key);
  }

  /** The newest block the head job knows; null before the first one. */
  newestCheckpoint(): Promise<EvmCheckpoint | null> {
    return new EvmStore(this.db).newestCheckpoint('Ethereum');
  }

  /**
   * Stores one state in one transaction, so its rows always belong together; an older block changes nothing. Answers the
   * block of the state that is stored afterwards. The triggers of the tables tell the open apps what changed.
   *
   * `since` is the newest checkpoint of before the read. Once a reorg took it away the state may be of a replaced block:
   * nothing is stored then, and the answer is null.
   */
  async save(
    { block, frankencoin, savings }: ContractState,
    since: EvmCheckpoint | null = null,
  ): Promise<ContractState['block'] | null> {
    const at = [block.height, block.time];
    return this.db.transaction(async (tx) => {
      if (since !== null && !(await lockHead(tx, 'Ethereum', since))) {
        return null;
      }
      const { equity, totalSupply, price } = frankencoin;
      await tx.query(SAVE_FRANKENCOIN, [1, ...[equity, totalSupply, price].map(String), ...at]);
      for (const state of savings) {
        await tx.query(SAVE_SAVINGS, [
          state.version,
          ...[state.currentRatePpm, state.nextRatePpm, state.nextChange].map(String),
          state.applyChangeFails,
          ...[state.currentTicks, state.deuroEquity].map(String),
          ...at,
        ]);
      }
      const [stored] = await tx.query<{ height: string; block_time: Date }>(STORED_BLOCK);
      return { height: Number(stored.height), time: stored.block_time };
    });
  }
}
