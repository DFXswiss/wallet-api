import { isContractStateValid, stateIsKnown } from '../../deuro-frankencoin/known-state';
import { RELOAD_KEY } from '../../deuro-frankencoin/reload-key';
import type { SavingsVersion } from '../../deuro-frankencoin/savings';
import { STATE_MAX_AGE_MS } from '../../deuro-frankencoin/state-age';
import { REQUESTED_MINUTES } from '../../evm/evm-channels';
import type { Hex } from '../../evm/evm-hex';
import type { Queryable, SyncDatabase } from '../database';
import { hasShares, isBelowUnproven } from './deuro-frankencoin-reorgs';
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
  /** Its FPS and WFPS; null when the contract did not answer that. */
  fps: bigint | null;
  wfps: bigint | null;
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
/** Accounts one statement of `requestedSince` looks at. */
export const REQUESTED_PAGE = 1_000;
/** Before every request: where `requestedSince` begins. */
export const EVER = '-infinity';
/** Longer than the write of a request by wallet-api takes: its time is that of its start. */
const REQUEST_OVERLAP_SECONDS = 10;
/** Before every account in the order of their ids. */
const NO_ACCOUNT = '00000000-0000-0000-0000-000000000000';

const hasPosition = (position: SavingsAccount): boolean =>
  position.saved > 0n || position.accruedInterest > 0n || position.claimableInterest > 0n || position.nonCompounding;

/** SQL: whether the row is known, with the migration or without: then there is no more to tell than that it is there. */
const knownWith = (isShared: boolean, row: string): string => (isShared ? stateIsKnown(row) : `${row}."height" <> 0`);
const isKnown = async (db: Queryable, row: string): Promise<string> => knownWith(await hasShares(db), row);

/** The tables of the state per address of the feature `dEUROFrankencoin` (docs/sync-service.md, "EVM networks"). */
export class DeuroFrankencoinAccountsStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query' | 'transaction'>) {}

  /**
   * The addresses of the open wallets that were open or asked for since this time, the longest ago first, and the time to
   * go on from: `EVER` at first, then the answer of the call before. It looks again at the last `REQUEST_OVERLAP_SECONDS`,
   * because a request is seen only once it is committed. A page of the index
   * `IDX_evm_account_address_requested` at a time, so no statement grows with the number of accounts.
   */
  async requestedSince(since: string): Promise<{ addresses: Hex[]; until: string }> {
    const addresses: Hex[] = [];
    let last = { id: NO_ACCOUNT, at: since, until: since };
    let rows: ({ address: Hex } & typeof last)[];
    do {
      rows = await this.db.query(
        `SELECT "wallet_account_id" AS "id", "address", "last_requested_at"::text AS "at",
           ("last_requested_at" - make_interval(secs => ${REQUEST_OVERLAP_SECONDS}))::text AS "until"
         FROM "evm_account_address"
         WHERE "last_requested_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})
           AND ("last_requested_at", "wallet_account_id") > ($1::timestamptz, $2::uuid)
         ORDER BY "last_requested_at", "wallet_account_id" LIMIT ${REQUESTED_PAGE}`,
        [last.at, last.id],
      );
      addresses.push(...rows.map(({ address }) => address));
      last = rows.at(-1) ?? last;
    } while (rows.length === REQUESTED_PAGE);
    return { addresses, until: last.until };
  }

  /**
   * Of these addresses, those no account has open any more, and the others whose state is not the one of this block or of
   * a later one, or is not known. Each is looked up by its keys.
   */
  async openDue(head: EvmBlock, addresses: readonly Hex[]): Promise<{ closed: Hex[]; due: Hex[] }> {
    const known = await isKnown(this.db, 's');
    const rows = await this.db.query<{ address: Hex; open: boolean; known: boolean }>(
      `SELECT w."address", EXISTS (
           SELECT 1 FROM "evm_account_address" a WHERE a."address" = w."address"
             AND a."last_requested_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})
         ) AS "open", EXISTS (
           SELECT 1 FROM "deuro_frankencoin_account" s WHERE s."address" = w."address"
             AND (s."height" > $2 OR (s."height" = $2 AND s."block_hash" = $3)) AND ${known}
         ) AS "known"
       FROM unnest($1::text[]) WITH ORDINALITY AS w("address", "turn") ORDER BY w."turn"`,
      [addresses, head.height, head.hash],
    );
    const of = (wanted: readonly { address: Hex }[]) => wanted.map(({ address }) => address);
    return { closed: of(rows.filter(({ open }) => !open)), due: of(rows.filter(({ open, known }) => open && !known)) };
  }

  /**
   * Of the next `CLOSED_PAGE` addresses after this one, in the order of their text, those of the wallets that are not open
   * and whose state was never read, is not known (`stateIsKnown`), or is older than what the address job read:
   * something happened to them. `next` is where to go on, empty once there is no address left: then it begins again.
   * Each state is looked up by its key (`LATERAL` with a limit): a plain join reads the whole table for a page.
   */
  async closedAddresses(after: string, limit: number): Promise<{ addresses: Hex[]; next: string }> {
    const known = await isKnown(this.db, 's');
    const [{ addresses, last }] = await this.db.query<{ addresses: Hex[]; last: string | null }>(
      `WITH page AS MATERIALIZED (
         SELECT a."address",
           bool_or(a."last_requested_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})) AS "is_open"
         FROM "evm_account_address" a WHERE a."address" > $1
         GROUP BY a."address" ORDER BY a."address" LIMIT ${CLOSED_PAGE}
       )
       SELECT ARRAY(
         SELECT p."address" FROM page p LEFT JOIN LATERAL (
           SELECT s."address", s."height", ${known} AS "is_known"
           FROM "deuro_frankencoin_account" s WHERE s."address" = p."address" LIMIT 1
         ) s ON true
         WHERE NOT p."is_open" AND (s."address" IS NULL OR NOT s."is_known" OR EXISTS (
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
      `SELECT ${RELOAD_KEY} AS "key", a."address" FROM "deuro_frankencoin_reload"
       LEFT JOIN "evm_account_address" a USING ("wallet_account_id")
       WHERE "done_at" IS NULL AND ${RELOAD_KEY} = ANY($1::text[])`,
      [keys],
    );
  }

  /**
   * Marks those of these reloads as done for which both parts hold at the time written to `done_at`:
   *
   * - the contracts: the block they were `compared` at is still on the chain the head job knows, and their state is stored,
   *   of that block or a later one on that chain and not older than 60 s;
   * - the account: it has no address, or its address has a state, its balances included, at a block that is still on that
   *   chain and not older than 60 s.
   *
   * The others stay pending, also when a reorg took either state back after it was stored. Answers the name of each reload
   * it ended.
   *
   * The rows are locked first, in a statement of its own: the second one then looks at the states and at the time only
   * once nothing holds up its write any more. It names the state of the account before that of the contracts, as the
   * migration `1799579400000-DeuroFrankencoinShares` locks them, so neither waits for the other in turn.
   */
  completeReloads(keys: readonly string[], compared: Pick<EvmBlock, 'height' | 'hash'>): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      const isShared = await hasShares(tx);
      const known = knownWith(isShared, 's');
      const isFresh = (row: string) => `statement_timestamp() - ${row}."block_time" <= make_interval(secs => $2)`;
      const isAsked = `"done_at" IS NULL AND ${RELOAD_KEY} = ANY($1::text[])`;
      const isOfAccount = 'a."wallet_account_id" = "deuro_frankencoin_reload"."wallet_account_id"';
      await tx.query(
        `SELECT 1 FROM "deuro_frankencoin_reload" WHERE ${isAsked}
         ORDER BY "wallet_account_id" FOR NO KEY UPDATE`,
        [keys],
      );
      const rows = await tx.query<{ key: string }>(
        `UPDATE "deuro_frankencoin_reload" SET "done_at" = statement_timestamp()
         WHERE ${isAsked} AND (NOT EXISTS (
           SELECT 1 FROM "evm_account_address" a WHERE ${isOfAccount}
         ) OR EXISTS (
           SELECT 1 FROM "evm_account_address" a
           JOIN "deuro_frankencoin_account" s ON s."address" = a."address"
           JOIN "evm_block" b ON b."network_id" = 'Ethereum' AND b."height" = s."height" AND b."hash" = s."block_hash"
           WHERE ${isOfAccount} AND ${isFresh('s')} AND ${known}
         )) AND EXISTS (
           SELECT 1 FROM "evm_block" c JOIN "frankencoin_state" f ON f."height" >= c."height"
           WHERE c."network_id" = 'Ethereum' AND c."height" = $3 AND c."hash" = $4
             AND ${isFresh('f')}${isShared ? ` AND ${isContractStateValid('f')}` : ''}
         )
         RETURNING ${RELOAD_KEY} AS "key"`,
        [keys, STATE_MAX_AGE_MS / 1000, compared.height, compared.hash],
      );
      return rows.map(({ key }) => key);
    });
  }

  /**
   * Stores the states of these addresses at this block in one transaction, and answers which ones it wrote: an address
   * whose stored state is known and of a later block keeps it as a whole. Null when the block is no longer on the chain the head job
   * knows, or its checkpoint is only kept without a proof (`isBelowUnproven`); then nothing is stored. The triggers of the tables tell the open apps what changed.
   */
  async save(block: EvmBlock, states: readonly AccountState[]): Promise<Hex[] | null> {
    return this.db.transaction(async (tx) => {
      if (!(await lockHead(tx, 'Ethereum', block))) {
        return null;
      }
      const isShared = await hasShares(tx);
      if (isShared && (await isBelowUnproven(tx, block.height))) {
        return null;
      }
      const ownColumns = isShared ? ['fps_balance', 'wfps_balance', 'balances_hash', 'reorgs'] : [];
      const columns = ownColumns.map((name) => `, "${name}"`).join('');
      // No reorg that takes this block back can be recorded before the transaction ends: it holds the checkpoint.
      const reorgs = `(SELECT coalesce(max("number"), 0) FROM "deuro_frankencoin_reorg")`;
      const values = isShared ? `, s."fpsBalance", s."wfpsBalance", $3, ${reorgs}` : '';
      const updates = ownColumns.map((name) => `, "${name}" = EXCLUDED."${name}"`).join('');
      // In one order for every process and run, so two of them never wait for each other.
      const rows = await tx.query<{ address: Hex }>(
        `INSERT INTO "deuro_frankencoin_account" AS stored ("address", "zchf_allowance", "fps_allowance", "deuro_allowance",
           "can_redeem", "holding_duration", "height", "block_hash", "block_time"${columns})
         SELECT s."address", s."zchf", s."fps", s."deuro", s."redeem", s."duration", $2::bigint, $3, $4::timestamptz${values}
         FROM jsonb_to_recordset($1::jsonb) AS s("address" text, "zchf" numeric, "fps" numeric, "deuro" numeric,
           "redeem" boolean, "duration" numeric, "fpsBalance" numeric, "wfpsBalance" numeric)
         ORDER BY s."address"
         ON CONFLICT ("address") DO UPDATE SET "zchf_allowance" = EXCLUDED."zchf_allowance",
           "fps_allowance" = EXCLUDED."fps_allowance", "deuro_allowance" = EXCLUDED."deuro_allowance",
           "can_redeem" = EXCLUDED."can_redeem", "holding_duration" = EXCLUDED."holding_duration",
           "height" = EXCLUDED."height", "block_hash" = EXCLUDED."block_hash", "block_time" = EXCLUDED."block_time"${updates}
         WHERE stored."height" <= EXCLUDED."height"${isShared ? ` OR NOT ${stateIsKnown('stored')}` : ''}
         RETURNING stored."address"`,
        [
          JSON.stringify(
            states.map((state) => ({
              address: state.address,
              zchf: state.zchfAllowance.toString(),
              fps: state.fpsAllowance.toString(),
              deuro: state.deuroAllowance.toString(),
              redeem: state.canRedeem,
              duration: state.holdingDuration.toString(),
              fpsBalance: state.fps?.toString() ?? null,
              wfpsBalance: state.wfps?.toString() ?? null,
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
