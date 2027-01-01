import { RELOAD_KEY } from '../../deuro-frankencoin/reload-key';
import type { SavingsVersion } from '../../deuro-frankencoin/savings';
import { REQUESTED_MINUTES } from '../../evm/evm-channels';
import type { Hex } from '../../evm/evm-hex';
import type { SyncDatabase } from '../database';
import { lockHead } from './evm-ledger-store';
import type { EvmBlock } from './evm-provider';

/** What one savings contract holds of an address. The former one knows no claimable interest and always compounds. */
export type SavingsAccount = {
  version: SavingsVersion;
  saved: bigint;
  ticks: bigint;
  accruedInterest: bigint;
  claimableInterest: bigint;
  nonCompounding: boolean;
};

/** What the contracts hold of an address, all of it at one block. */
export type AccountState = {
  address: Hex;
  /** What FPS may take of its ZCHF, WFPS of its FPS and the current savings contract of its dEURO. */
  zchfAllowance: bigint;
  fpsAllowance: bigint;
  deuroAllowance: bigint;
  canRedeem: boolean;
  /** Seconds. */
  holdingDuration: bigint;
  savings: readonly SavingsAccount[];
};

/** Addresses one statement of `closedAddresses` looks at, so its work does not grow with the number of accounts. */
export const CLOSED_PAGE = 1_000;

const hasPosition = (position: SavingsAccount): boolean =>
  position.saved > 0n || position.accruedInterest > 0n || position.claimableInterest > 0n || position.nonCompounding;

/** The tables of the state per address of the feature `dEUROFrankencoin` (docs/sync-service.md, "EVM networks"). */
export class DeuroFrankencoinAccountsStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query' | 'transaction'>) {}

  /**
   * The addresses of the open wallets whose state is not the one of this block or of a later one, but for these: first
   * those never read, then those whose state is the oldest.
   */
  async openAddresses(head: EvmBlock, { except, limit }: { except: Iterable<Hex>; limit: number }): Promise<Hex[]> {
    const rows = await this.db.query<{ address: Hex }>(
      `SELECT DISTINCT a."address", s."height" FROM "evm_account_address" a
       LEFT JOIN "deuro_frankencoin_account" s ON s."address" = a."address"
       WHERE a."last_requested_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})
         AND (s."address" IS NULL OR s."height" < $1 OR (s."height" = $1 AND s."block_hash" <> $2))
         AND a."address" <> ALL($3::text[])
       ORDER BY s."height" NULLS FIRST, a."address" LIMIT $4`,
      [head.height, head.hash, [...except], limit],
    );
    return rows.map(({ address }) => address);
  }

  /**
   * Of the next `CLOSED_PAGE` addresses after this one, in the order of their text, those of the wallets that are not open
   * and whose state was never read, was taken back by a reorg (`rollBackAccounts`), or is older than their balances:
   * something happened to them. `next` is where to go on, empty once there is no address left: then it begins again.
   * Each state is looked up by its key (`LATERAL` with a limit): a plain join reads the whole table for a page.
   */
  async closedAddresses(after: string, limit: number): Promise<{ addresses: Hex[]; next: string }> {
    const [{ addresses, last }] = await this.db.query<{ addresses: Hex[]; last: string | null }>(
      `WITH page AS MATERIALIZED (
         SELECT a."address",
           bool_or(a."last_requested_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})) AS "is_open"
         FROM "evm_account_address" a WHERE a."address" > $1
         GROUP BY a."address" ORDER BY a."address" LIMIT ${CLOSED_PAGE}
       )
       SELECT ARRAY(
         SELECT p."address" FROM page p LEFT JOIN LATERAL (
           SELECT "address", "height" FROM "deuro_frankencoin_account" WHERE "address" = p."address" LIMIT 1
         ) s ON true
         WHERE NOT p."is_open" AND (s."address" IS NULL OR s."height" = 0 OR EXISTS (
           SELECT 1 FROM "evm_balance" b
           WHERE b."network_id" = 'Ethereum' AND b."address" = p."address" AND b."height" > s."height"
         ))
         ORDER BY p."address" LIMIT $2
       ) AS "addresses", (SELECT max("address") FROM page HAVING count(*) = ${CLOSED_PAGE}) AS "last"`,
      [after, limit],
    );
    return { addresses, next: (addresses.length === limit ? addresses.at(-1) : last) ?? '' };
  }

  /** The pending ones of these reloads, each with the address of the account that asked, null while it has none. */
  reloads(keys: readonly string[]): Promise<{ key: string; address: Hex | null }[]> {
    return this.db.query(
      `SELECT ${RELOAD_KEY} AS "key", a."address" FROM "deuro_frankencoin_reload" r
       LEFT JOIN "evm_account_address" a ON a."wallet_account_id" = r."wallet_account_id"
       WHERE r."done_at" IS NULL AND ${RELOAD_KEY} = ANY($1::text[])`,
      [keys],
    );
  }

  /**
   * Stores the states of these addresses at this block in one transaction, and answers which ones it wrote: an address
   * whose stored state is of a later block keeps it as a whole. Null when the block is no longer on the chain the head job
   * knows; then nothing is stored. The triggers of the tables tell the open apps what changed.
   */
  async save(block: EvmBlock, states: readonly AccountState[]): Promise<Hex[] | null> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, 'Ethereum', block))) {
        return null;
      }
      // In one order for every process and run, so two of them never wait for each other.
      const rows = await tx.query<{ address: Hex }>(
        `INSERT INTO "deuro_frankencoin_account" ("address", "zchf_allowance", "fps_allowance", "deuro_allowance",
           "can_redeem", "holding_duration", "height", "block_hash", "block_time")
         SELECT s."address", s."zchf", s."fps", s."deuro", s."redeem", s."duration", $2::bigint, $3, $4::timestamptz
         FROM jsonb_to_recordset($1::jsonb) AS s("address" text, "zchf" numeric, "fps" numeric, "deuro" numeric,
           "redeem" boolean, "duration" numeric)
         ORDER BY s."address"
         ON CONFLICT ("address") DO UPDATE SET "zchf_allowance" = EXCLUDED."zchf_allowance",
           "fps_allowance" = EXCLUDED."fps_allowance", "deuro_allowance" = EXCLUDED."deuro_allowance",
           "can_redeem" = EXCLUDED."can_redeem", "holding_duration" = EXCLUDED."holding_duration",
           "height" = EXCLUDED."height", "block_hash" = EXCLUDED."block_hash", "block_time" = EXCLUDED."block_time"
         WHERE "deuro_frankencoin_account"."height" <= EXCLUDED."height"
         RETURNING "address"`,
        [
          JSON.stringify(
            states.map((state) => ({
              address: state.address,
              zchf: state.zchfAllowance.toString(),
              fps: state.fpsAllowance.toString(),
              deuro: state.deuroAllowance.toString(),
              redeem: state.canRedeem,
              duration: state.holdingDuration.toString(),
            })),
          ),
          block.height,
          block.hash,
          block.time,
        ],
      );
      const stored = new Set(rows.map(({ address }) => address));
      const positions = states
        .filter(({ address }) => stored.has(address))
        .flatMap(({ address, savings }) => savings.filter(hasPosition).map((position) => ({ address, ...position })));
      const kept = JSON.stringify(
        positions.map((position) => ({
          address: position.address,
          version: position.version,
          saved: position.saved.toString(),
          ticks: position.ticks.toString(),
          accrued: position.accruedInterest.toString(),
          claimable: position.claimableInterest.toString(),
          simple: position.nonCompounding,
        })),
      );
      await tx.query(
        `DELETE FROM "deuro_savings_account" p WHERE p."address" = ANY($1::text[]) AND NOT EXISTS (
           SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS k("address" text, "version" text)
           WHERE k."address" = p."address" AND k."version" = p."version"
         )`,
        [[...stored], kept],
      );
      await tx.query(
        `INSERT INTO "deuro_savings_account" ("address", "version", "saved", "ticks", "accrued_interest",
           "claimable_interest", "non_compounding")
         SELECT k."address", k."version", k."saved", k."ticks", k."accrued", k."claimable", k."simple"
         FROM jsonb_to_recordset($1::jsonb) AS k("address" text, "version" text, "saved" numeric, "ticks" numeric,
           "accrued" numeric, "claimable" numeric, "simple" boolean)
         ON CONFLICT ("address", "version") DO UPDATE SET "saved" = EXCLUDED."saved", "ticks" = EXCLUDED."ticks",
           "accrued_interest" = EXCLUDED."accrued_interest", "claimable_interest" = EXCLUDED."claimable_interest",
           "non_compounding" = EXCLUDED."non_compounding"`,
        [kept],
      );
      return [...stored];
    });
  }
}
