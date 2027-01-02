import { LOCKED_BLOCK, isContractStateValid } from '../../deuro-frankencoin/known-state';
import { RELOAD_KEY } from '../../deuro-frankencoin/reload-key';
import type { SavingsVersion } from '../../deuro-frankencoin/savings';
import { LIVE_EVENTS_CHANNEL } from '../../live-events/live-events.channel';
import type { Queryable, SyncDatabase } from '../database';
import { hasShares } from './deuro-frankencoin-reorgs';
import { EvmAccountStore } from './evm-account-store';
import { lockHead } from './evm-ledger-store';
import type { EvmBlock } from './evm-provider';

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
  block: EvmBlock;
  frankencoin: FrankencoinState;
  savings: readonly SavingsState[];
};

/** The block of the state that is stored. */
export type StoredBlock = Pick<EvmBlock, 'height' | 'time'>;

/** The trigger has taken the mark off the row that was to be inserted, and wants it again for the update. */
const newValueOf = (column: string): string =>
  column === 'block_hash' ? `'${LOCKED_BLOCK}' || EXCLUDED."block_hash"` : `EXCLUDED."${column}"`;

/**
 * Every column of the row but its key takes the new value, unless the row holds a newer block. One that is not known to be
 * on the chain is not such a block: a wallet-sync of before wrote it from whatever node answered, and it gives way. Before
 * the migration `1799579400000-DeuroFrankencoinShares` that is only known of one above every block of the head job.
 */
const upsert = (table: string, key: string, columns: readonly string[], isShared: boolean): string =>
  `INSERT INTO "${table}" (${[key, ...columns].map((column) => `"${column}"`).join(', ')})
   VALUES (${[key, ...columns].map((_, index) => `$${index + 1}`).join(', ')})
   ON CONFLICT ("${key}") DO UPDATE SET ${columns.map((column) => `"${column}" = ${newValueOf(column)}`).join(', ')}
   WHERE "${table}"."height" <= EXCLUDED."height"
     OR ${
       isShared
         ? `NOT ${isContractStateValid(`"${table}"`)}`
         : `"${table}"."height" > (SELECT max("height") FROM "evm_block" WHERE "network_id" = 'Ethereum')`
     }`;

const FRANKENCOIN_COLUMNS = ['equity', 'total_supply', 'price', 'height', 'block_time'];
const SAVINGS_COLUMNS = [
  'current_rate_ppm',
  'next_rate_ppm',
  'next_change',
  'apply_change_fails',
  'current_ticks',
  'deuro_equity',
  'height',
  'block_time',
];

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

  /** The stored head, whose state is read by its hash; null before the first one. */
  head(): Promise<EvmBlock | null> {
    return new EvmAccountStore(this.db).head('Ethereum');
  }

  /**
   * Stores one state in one transaction, so its rows always belong together; an older block changes nothing. Answers the
   * block of the state that is stored afterwards. The triggers of the tables tell the open apps what changed.
   *
   * The transaction holds the checkpoint of the block the state was read at. Once a reorg took it away nothing is stored,
   * and the answer is null. The rows say which block that was (`isContractStateValid`).
   */
  async save({ block, frankencoin, savings }: ContractState): Promise<StoredBlock | null> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, 'Ethereum', block))) {
        return null;
      }
      const isShared = await hasShares(tx);
      const at = [block.height, block.time, ...(isShared ? [`${LOCKED_BLOCK}${block.hash}`] : [])];
      const own = isShared ? ['block_hash'] : [];
      const isAnswerAgain = isShared && (await this.hasUnknown(tx));
      const { equity, totalSupply, price } = frankencoin;
      await tx.query(upsert('frankencoin_state', 'id', [...FRANKENCOIN_COLUMNS, ...own], isShared), [
        1,
        ...[equity, totalSupply, price].map(String),
        ...at,
      ]);
      for (const state of savings) {
        await tx.query(upsert('deuro_savings_state', 'version', [...SAVINGS_COLUMNS, ...own], isShared), [
          state.version,
          ...[state.currentRatePpm, state.nextRatePpm, state.nextChange].map(String),
          state.applyChangeFails,
          ...[state.currentTicks, state.deuroEquity].map(String),
          ...at,
        ]);
      }
      if (isAnswerAgain) {
        // Also of the same values: until now wallet-api did not answer them.
        await tx.query(`SELECT pg_notify($1, '*:deuroFrankencoin')`, [LIVE_EVENTS_CHANNEL]);
      }
      const [stored] = await tx.query<{ height: string; block_time: Date }>(STORED_BLOCK);
      return { height: Number(stored.height), time: stored.block_time };
    });
  }

  /** Whether a row is stored that is not known to be of a block on the chain. */
  private async hasUnknown(tx: Queryable): Promise<boolean> {
    const [row] = await tx.query<{ found: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM "frankencoin_state" s WHERE NOT ${isContractStateValid('s')})
         OR EXISTS (SELECT 1 FROM "deuro_savings_state" s WHERE NOT ${isContractStateValid('s')}) AS "found"`,
    );
    return row?.found === true;
  }
}
