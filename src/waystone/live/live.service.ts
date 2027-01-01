import { randomUUID } from 'node:crypto';
import { HttpException, Injectable, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { useTransactionConfirmation } from '../../passkey/transaction-confirmation-use';
import { CheckedConfirmation, TransactionConfirmations } from '../../bitcoin/transaction-confirmations';
import { walletError } from '../../common/wallet-error';
import { WAYSTONE_CONFIRMATION_BLOCKCHAIN, stablePrepare, stalePrepare, waystoneTxid } from './live-confirmation';
import { Bytes, fromHex, toHex } from '../p2mr';
import { Transaction, parseTransaction, serializeTransaction } from '../p2mr-transaction';
import { WAYSTONE_UTXO_STATE, WAYSTONE_WORK_CHANNEL, WaystoneMode } from './live-config';
import {
  LiveKeyType,
  TRIPLE_KEY_TYPE,
  isLiveKey,
  isLiveKeyType,
  isTripleLeaf,
  isTripleWitness,
  liveOutput,
  p2mrScriptOfAddress,
  tripleFeeSats,
  txidOf,
} from './live-keys';

/** Faucet requests per account and per hour, and of all accounts together. */
export const FAUCET_PER_ACCOUNT_PER_HOUR = 2;
export const FAUCET_TOTAL_PER_HOUR = 20;
export const FAUCET_WINDOW_SECONDS = 3600;
/** The fee of every prepared payment, and the smallest amount. */
export const LIVE_FEE_SATS = 1000;
export const LIVE_MIN_AMOUNT_SATS = 1000;
/** The largest amount: 21 million BTC. */
export const LIVE_MAX_AMOUNT_SATS = 2_100_000_000_000_000;
/** How long a prepared payment holds its UTXOs. */
export const PREPARE_TTL_SECONDS = 600;
/** The most UTXOs one payment spends. */
export const MAX_LIVE_INPUTS = 8;
/** The coinbase maturity, a copy of the parameter of the Waystone standard (https://waystone.info/standard/). */
export const COINBASE_MATURITY = 100;
/** The node counts as unavailable when the sync service has not checked it for this long. */
export const NODE_STATE_MAX_AGE_SECONDS = 60;
/** The faucet requests and payments the account answer lists, newest first. */
export const LIVE_LIST_LIMIT = 20;
/** The longest signature of a witness the service takes. */
export const MAX_LIVE_SIGNATURE_BYTES = 1000;
/** The longest signed transaction submit takes. */
export const MAX_LIVE_SIGNED_TX_BYTES = 100_000;
/** Replaceable inputs, as in the experiment's synthetic spend. */
export const LIVE_SEQUENCE = 0xfffffffd;
/** The advisory lock that serializes the faucet requests of all accounts (their total budget). */
export const FAUCET_LOCK = 7_249_000_001;

const HEX = /^(?:[0-9a-fA-F]{2})*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type LiveNodeState = { status: 'ok' | 'unavailable'; height: number | null };

/** The amount of the welcome grant (README.md, "Welcome grant"); the database allows no other. */
export const WELCOME_GRANT_SATS = 10_000;
/** The incoming outputs the account answer lists, newest first. */
export const INCOMING_LIST_LIMIT = 20;

/** The welcome grant of an account (feature `waystoneWelcomeGrant`), or null. */
export type WelcomeGrantAnswer = {
  status: 'pending' | 'queued' | 'confirmed' | 'failed';
  amountSats: number;
  address: string;
  txid: string | null;
  height: number | null;
  confirmations: number;
  reason: string | null;
  /**
   * True when the grant was paid (or meant) to an earlier address of the account, not to its current live address: a
   * grant of a legacy key before the hard cut to the triple key (README.md, "Triple key"). Its coins stay at that
   * address; they are never counted in the balance of the current address and are no receipt of it.
   */
  retired: boolean;
} | null;

export type LiveAddressAnswer = {
  address: string;
  scriptPubKey: string;
  keyType: LiveKeyType;
  /** The account's welcome grant; null while the grant is off (README.md, "Welcome grant"). */
  welcomeGrant: WelcomeGrantAnswer;
};

/**
 * What the shared mode adds to a request (live.controller.ts): `stable`, the opt-in `stableAddress` is honoured
 * (the switch `waystoneRegtest`, mode `shared`); `grant`, also the welcome grant (`waystoneWelcomeGrant`
 * besides); `tripleOnly`, only the triple key is registered, prepared and submitted, with the
 * one-time hard cut of a legacy stable address (README.md, "Triple key"; true exactly where `stable` is). All false in
 * the isolated mode and wherever the shared mode does not run.
 */
export type LiveGate = { stable: boolean; grant: boolean; tripleOnly: boolean };

export const LIVE_GATE_OFF: LiveGate = Object.freeze({ stable: false, grant: false, tripleOnly: false });

/**
 * The advisory lock class (first int4 key) of one account's live address, with `hashtext` of the account as the second:
 * its registrations run one after the other.
 */
export const LIVE_ADDRESS_LOCK = 724_900_003;

export type LiveAccountAnswer = {
  address: string | null;
  keyType: LiveKeyType | null;
  balanceSats: number;
  /**
   * True while `balanceSats` and `utxos` may be old, so they still count what a payment spent or miss what came in: the
   * sync service missed its last scan of the live addresses, its last one is older than `NODE_STATE_MAX_AGE_SECONDS`, no
   * scan has read this address yet (it was registered after the last one chose its addresses), or the node is
   * unavailable. It says nothing about the node. False without an address. Every change of it that a run of the sync
   * service causes is pushed as `chain` over `GET /v1/wallet/events`; only the age of the last scan passes silently,
   * which `balanceSyncedAt` lets the client see.
   */
  balanceStale: boolean;
  /**
   * When the sync service last scanned all live addresses, or null: none yet, no address, or no scan that read this
   * address.
   */
  balanceSyncedAt: string | null;
  utxos: { txid: string; vout: number; amountSats: number; height: number; confirmations: number }[];
  faucet: {
    /** Whether the faucet is offered at all: true in the isolated mode, false in the shared mode. */
    available: boolean;
    remaining: number;
    nextAt: string | null;
    requests: {
      id: string;
      status: 'queued' | 'paid' | 'failed';
      txid: string | null;
      blockHash: string | null;
      height: number | null;
      reason: string | null;
      createdAt: string;
    }[];
  };
  payments: {
    id: string;
    txid: string;
    status: 'queued' | 'confirmed' | 'rejected';
    /** Sats to the destination and the fee of the payment. */
    amountSats: number;
    feeSats: number;
    blockHash: string | null;
    height: number | null;
    /** Confirmations of a confirmed payment, else 0. */
    confirmations: number;
    reason: string | null;
    createdAt: string;
  }[];
  /**
   * The outputs to the live address in the blocks of the best chain the sync service scanned (shared mode only; the
   * isolated mode records none), newest first: `welcomeGrant` the grant, `change` the change of an own payment,
   * `received` everything else (a payment of another wallet).
   */
  incoming: {
    txid: string;
    vout: number;
    amountSats: number;
    height: number;
    confirmations: number;
    kind: 'received' | 'change' | 'welcomeGrant';
  }[];
  welcomeGrant: WelcomeGrantAnswer;
  node: LiveNodeState;
  explorerUrl: string | null;
  /** `isolated` (the harness node) or `shared` (the shared test network: no faucet). */
  mode: WaystoneMode;
};

export type LivePrepareAnswer = {
  prepareId: string;
  unsignedTx: string;
  prevouts: { amountSats: number; scriptPubKey: string }[];
  inputs: { index: number; leafScript: string; controlBlock: string }[];
  hashType: 1;
  keyVersion: number;
  feeSats: number;
  changeSats: number;
  expiresAt: string;
};

type AddressRow = {
  stable: boolean;
  key_type: LiveKeyType;
  address: string;
  script_pubkey: string;
  leaf_script: string;
  control_block: string;
  key_version: number;
};

type UtxoRow = {
  txid: string;
  vout: number;
  amount_sats: string;
  height: number;
  coinbase: boolean;
  locked: boolean;
};

type FaucetWindow = { remaining: number; nextAt: Date | null };

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/** Confirmations of something in the block at `height` while the node is at `nodeHeight`; 0 when either is unknown. */
function confirmationsOf(height: number | null, nodeHeight: number | null): number {
  return height === null || nodeHeight === null ? 0 : Math.max(0, nodeHeight - height + 1);
}

/**
 * The live regtest path of the Waystone experiment on the side of wallet-api (README.md, "Live regtest path"): it
 * reads and writes only the database of this service. The sync service pays the faucet requests, mines the payments on
 * the patched regtest node and writes the UTXOs and the state of the node (src/sync/waystone/).
 */
@Injectable()
export class WaystoneLiveService {
  constructor(
    private readonly dataSource: DataSource,
    // The established transaction confirmation (feature `transactionPasskeyConfirmation`) of the payments of a stable
    // address. Without it a payment of a stable address is never queued (fail closed).
    @Optional() private readonly confirmations?: TransactionConfirmations,
  ) {}

  /**
   * The node as the sync service last saw it; unavailable without a check within the last minute. A check in the future
   * of the database clock is none: after the clock was set back it would keep a stopped sync service looking alive for
   * longer than that minute.
   */
  async nodeState(manager: EntityManager = this.dataSource.manager): Promise<LiveNodeState> {
    const [row] = (await manager.query(
      `SELECT "status", "height",
         "checked_at" > clock_timestamp() - make_interval(secs => $1) AND "checked_at" <= clock_timestamp() AS "fresh"
         FROM "waystone_node_state" WHERE "id" = 1`,
      [NODE_STATE_MAX_AGE_SECONDS],
    )) as { status: 'ok' | 'unavailable'; height: number | null; fresh: boolean }[];
    return row?.status === 'ok' && row.fresh
      ? { status: 'ok', height: row.height }
      : { status: 'unavailable', height: row?.height ?? null };
  }

  /**
   * The last scan of all live addresses that got through (the sync service's row `WAYSTONE_UTXO_STATE`); `fresh` while it
   * is as young as the state of the node has to be, not in the future of the database clock, and no scan after it was
   * missed. Apart from `nodeState`, so an old balance is marked while every route goes on.
   */
  private async utxoScan(manager: EntityManager): Promise<{ syncedAt: Date | null; fresh: boolean }> {
    const [row] = (await manager.query(
      `SELECT "last_success_at" AS "syncedAt",
         COALESCE("last_error" IS NULL AND "last_success_at" > clock_timestamp() - make_interval(secs => $2)
           AND "last_success_at" <= clock_timestamp(), false) AS "fresh"
         FROM "sync_job_state" WHERE "job" = $1`,
      [WAYSTONE_UTXO_STATE, NODE_STATE_MAX_AGE_SECONDS],
    )) as { syncedAt: Date | null; fresh: boolean }[];
    return row ?? { syncedAt: null, fresh: false };
  }

  /**
   * Whether a scan has read the live address the account holds now (migration `1799561400000-WaystoneAddressScan`). A
   * scan reads the addresses that were registered when it chose them, so without this proof the stored outputs of an
   * address say nothing about its coins, however current the last scan of the others is.
   */
  private async scanned(manager: EntityManager, walletAccountId: string): Promise<boolean> {
    const [row] = (await manager.query(
      `SELECT EXISTS (
         SELECT 1 FROM "waystone_live_address" a
           JOIN "waystone_address_scan" s ON s."registration" = a."registration"
          WHERE a."wallet_account_id" = $1) AS "scanned"`,
      [walletAccountId],
    )) as { scanned: boolean }[];
    return row.scanned;
  }

  /**
   * Stores the one live address of the account after recomputing it from the key (replaces an earlier one), with the
   * stable address of the shared mode (README.md, "Welcome grant"):
   *
   * - With `stableAddress: true` and `gate.stable`, the address is the account's stable address. Once stable it never
   *   becomes disposable and is not replaced: a later registration of another address, or one without
   *   `stableAddress: true`, answers 409 `WaystoneStableAddressLocked` (also in another mode), so no registration
   *   replaces a funded stable address or the confirmation its payments need. The same stable address again changes
   *   nothing (a wallet opened again, another unlock). The one exception is the hard cut of `gate.tripleOnly`
   *   (README.md, "Triple key"): a stable address of an older key type is replaced once by the triple key, which is
   *   then never replaced.
   * - With `gate.grant` too, the same transaction creates the account's welcome grant once: at the first stable
   *   registration while the grant is on, for an account of any age, at most one that counts per account (the unique
   *   index also decides between concurrent calls), and none for an account whose retired address was funded.
   *
   * The registrations of one account run one after the other (advisory lock `LIVE_ADDRESS_LOCK`).
   */
  async registerAddress(
    walletAccountId: string,
    request: { keyType: string; publicKey: string; address: string; stableAddress?: boolean },
    gate: LiveGate = LIVE_GATE_OFF,
  ): Promise<LiveAddressAnswer> {
    // The shared mode takes only the triple key (README.md, "Triple key"): an older key type is refused before
    // anything else is read, and so is a disposable registration.
    if (gate.tripleOnly && isLiveKeyType(request.keyType) && request.keyType !== TRIPLE_KEY_TYPE) {
      throw walletError(400, 'WaystoneKeyTypeRetired');
    }
    if (
      !isLiveKeyType(request.keyType) ||
      !/^(?:[0-9a-f]{2})+$/.test(request.publicKey) ||
      !isLiveKey(request.keyType, fromHex(request.publicKey))
    ) {
      throw walletError(400, 'WaystonePublicKeyInvalid');
    }
    const key = fromHex(request.publicKey);
    const output = liveOutput(request.keyType, key);
    if (request.address.toLowerCase() !== output.address) {
      throw walletError(400, 'WaystoneAddressMismatch');
    }
    if (gate.tripleOnly && request.stableAddress !== true) {
      throw walletError(400, 'WaystoneStableAddressRequired');
    }
    const scriptPubKey = toHex(output.scriptPubKey);
    const keyType = request.keyType;
    const stable = gate.stable && request.stableAddress === true;
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [LIVE_ADDRESS_LOCK, walletAccountId]);
      const current = await this.address(manager, walletAccountId);
      // The hard cut (README.md, "Triple key"): in the shared mode a stable address of an older key type is replaced
      // once by the account's triple key; it is archived in `waystone_retired_address` with its coins left behind. A
      // triple stable address is never replaced (the check below), so the cut happens at most once per account, and
      // never outside the shared mode or for another key type.
      const cut = gate.tripleOnly && current?.stable === true && current.key_type !== TRIPLE_KEY_TYPE;
      if (!cut && current?.stable && (request.stableAddress !== true || current.script_pubkey !== scriptPubKey)) {
        throw walletError(409, 'WaystoneStableAddressLocked');
      }
      if (cut) {
        // `funded` is decided here, once: the sync service scans only live scripts, so the rows of a retired one may go.
        // A grant to the address that is signed but not mined yet (of any account: two accounts of one seed are one
        // wallet) counts as funding as well, so the outcome never depends on when its block comes.
        await manager.query(
          `INSERT INTO "waystone_retired_address" ("wallet_account_id", "key_type", "public_key", "address",
             "script_pubkey", "stable", "funded", "bound_at")
           SELECT a."wallet_account_id", a."key_type", a."public_key", a."address", a."script_pubkey", a."stable",
             EXISTS (SELECT 1 FROM "waystone_incoming" i WHERE i."script_pubkey" = a."script_pubkey")
               OR EXISTS (SELECT 1 FROM "waystone_utxo" u WHERE u."script_pubkey" = a."script_pubkey")
               OR EXISTS (SELECT 1 FROM "waystone_grant" g WHERE g."script_pubkey" = a."script_pubkey"
                 AND g."status" IN ('queued', 'confirmed')),
             a."updated_at"
             FROM "waystone_live_address" a WHERE a."wallet_account_id" = $1`,
          [walletAccountId],
        );
      }
      // The coins belong to the address, not to an account: an address that another account holds as stable (one seed
      // in two accounts) is never registered as disposable, so every spend of it needs the confirmation. The account's
      // own stable address again (checked just above: the same address with `stableAddress: true`) stays stable in any
      // mode. The registrations of one address run one after the other as well.
      await manager.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [LIVE_ADDRESS_LOCK, scriptPubKey]);
      if (!stable && !current?.stable && (await this.stableScript(manager, scriptPubKey))) {
        throw walletError(409, 'WaystoneStableAddressLocked');
      }
      await manager.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
           "leaf_script", "control_block", "key_version", "stable")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT ("wallet_account_id") DO UPDATE SET "key_type" = $2, "public_key" = $3, "address" = $4,
           "script_pubkey" = $5, "leaf_script" = $6, "control_block" = $7, "key_version" = $8,
           "stable" = "waystone_live_address"."stable" OR $9, "updated_at" = now()`,
        [
          walletAccountId,
          keyType,
          request.publicKey,
          output.address,
          scriptPubKey,
          toHex(output.leafScript),
          toHex(output.controlBlock),
          output.flag,
          stable,
        ],
      );
      if (stable && gate.grant) {
        // Every account gets it at its first stable registration while the grant is on, however old the account is; the
        // unique constraints keep one grant that counts per account and one per address (two accounts of one seed are
        // one wallet), also between concurrent calls. A grant goes to the stable address of its registration; a triple
        // stable address is never replaced, so a grant is never moved to another address.
        //
        // After the hard cut (README.md, "Triple key") the account keeps its one grant: a grant that was signed (queued,
        // confirmed, or failed at the producer) stays the account's grant, and the unique index refuses a second one.
        // Only a grant the migration superseded before it was signed does not count, and an account whose retired
        // address was funded at the cut (`funded`) gets no grant on re-registration.
        //
        // A grant there is already is looked up first: an insert that meets a row the sync service has changed in its
        // running transaction would wait for the end of that run, up to its time limit.
        //
        // A grant that is created wakes the job of the sync service with the commit, so it is signed and handed out
        // without waiting for the interval. The `NOTIFY` waits for nobody: without a listener it is dropped, and the
        // sync service looks for pending grants when it listens again.
        await manager.query(
          `WITH created AS (
             INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey")
             SELECT $1, a."id", $3, $4 FROM "wallet_account" a
              WHERE a."id" = $2
                AND NOT EXISTS (
                  SELECT 1 FROM "waystone_retired_address" r WHERE r."wallet_account_id" = a."id" AND r."funded")
                AND NOT EXISTS (
                  SELECT 1 FROM "waystone_grant" g
                   WHERE (g."wallet_account_id" = a."id" AND NOT g."superseded") OR g."script_pubkey" = $4)
             ON CONFLICT DO NOTHING RETURNING "id"
           )
           SELECT pg_notify($5, '') FROM created`,
          [randomUUID(), walletAccountId, output.address, scriptPubKey, WAYSTONE_WORK_CHANNEL],
        );
      }
      const welcomeGrant = gate.grant
        ? await this.welcomeGrant(manager, walletAccountId, (await this.nodeState(manager)).height, scriptPubKey)
        : null;
      return { address: output.address, scriptPubKey, keyType, welcomeGrant };
    });
  }

  /** Whether any account holds the address of this script as its stable address. */
  private async stableScript(manager: EntityManager, scriptPubKey: string): Promise<boolean> {
    const [row] = (await manager.query(
      `SELECT EXISTS (SELECT 1 FROM "waystone_live_address" WHERE "script_pubkey" = $1 AND "stable") AS "stable"`,
      [scriptPubKey],
    )) as { stable: boolean }[];
    return row.stable;
  }

  /**
   * The welcome grant of the account as the sync service last recorded it, or null when it has none: its grant that
   * counts, else the newest one the hard cut superseded. `retired` when it is not to `currentScript`, the account's
   * current live address in the view of the answer (null: none).
   */
  private async welcomeGrant(
    manager: EntityManager,
    walletAccountId: string,
    nodeHeight: number | null,
    currentScript: string | null,
  ): Promise<WelcomeGrantAnswer> {
    const [row] = (await manager.query(
      `SELECT "status", "amount_sats", "address", "script_pubkey", "txid", "height", "reason" FROM "waystone_grant"
        WHERE "wallet_account_id" = $1 ORDER BY "superseded", "created_at" DESC, "id" LIMIT 1`,
      [walletAccountId],
    )) as {
      status: NonNullable<WelcomeGrantAnswer>['status'];
      amount_sats: string;
      address: string;
      script_pubkey: string;
      txid: string | null;
      height: number | null;
      reason: string | null;
    }[];
    if (!row) {
      return null;
    }
    return {
      status: row.status,
      amountSats: Number(row.amount_sats),
      address: row.address,
      txid: row.txid,
      height: row.height,
      confirmations: confirmationsOf(row.status === 'confirmed' ? row.height : null, nodeHeight),
      reason: row.reason,
      retired: row.script_pubkey !== currentScript,
    };
  }

  /** Queues a faucet request within the budgets of the account and of all accounts. */
  async requestFaucet(walletAccountId: string): Promise<{ requestId: string; status: 'queued' }> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock($1)`, [FAUCET_LOCK]);
      const address = await this.address(manager, walletAccountId);
      if (!address) {
        throw walletError(409, 'WaystoneAddressMissing');
      }
      const window = await this.faucetWindow(manager, walletAccountId);
      if (window.remaining === 0) {
        const retryAfter = Math.max(1, Math.ceil(((window.nextAt as Date).getTime() - Date.now()) / 1000));
        throw walletError(429, 'WaystoneFaucetLimited', { retryAfter });
      }
      const requestId = randomUUID();
      await manager.query(
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address") VALUES ($1, $2, $3)`,
        [requestId, walletAccountId, address.address],
      );
      return { requestId, status: 'queued' as const };
    });
  }

  /**
   * The live account from the database: address, UTXOs, faucet, payments, and the node. Every read is of one snapshot
   * (repeatable read): a run of the sync service writes the outputs, the proof that it read the address and how its
   * scan ended in one transaction, so the answer holds all of that run or nothing of it, and never the outputs from
   * before a run beside the marks from after it.
   */
  async account(
    walletAccountId: string,
    explorerUrl: string | null,
    mode: WaystoneMode = 'isolated',
    gate: LiveGate = LIVE_GATE_OFF,
  ): Promise<LiveAccountAnswer> {
    return this.dataSource.transaction('REPEATABLE READ', (manager) =>
      this.accountOf(manager, walletAccountId, explorerUrl, mode, gate),
    );
  }

  private async accountOf(
    manager: EntityManager,
    walletAccountId: string,
    explorerUrl: string | null,
    mode: WaystoneMode,
    gate: LiveGate,
  ): Promise<LiveAccountAnswer> {
    const node = await this.nodeState(manager);
    // In the shared mode an address of an older key type is no live address any more (the hard cut, README.md "Triple
    // key"): the account answers none until it registers its triple key, and its coins are not counted.
    const address = this.usable(await this.address(manager, walletAccountId), gate);
    const utxos = address ? await this.utxos(manager, address.script_pubkey) : [];
    // The shared network has no faucet: nothing remains and nothing frees.
    const window: FaucetWindow =
      mode === 'shared' ? { remaining: 0, nextAt: null } : await this.faucetWindow(manager, walletAccountId);
    const requests = (await manager.query(
      `SELECT "id", "status", "txid", "block_hash", "height", "reason", "created_at" FROM "waystone_faucet_request"
        WHERE "wallet_account_id" = $1 ORDER BY "created_at" DESC, "id" LIMIT $2`,
      [walletAccountId, LIVE_LIST_LIMIT],
    )) as {
      id: string;
      status: never;
      txid: string | null;
      block_hash: string | null;
      height: number | null;
      reason: string | null;
      created_at: Date;
    }[];
    const payments = (await manager.query(
      `SELECT pay."id", pay."txid", pay."status", pay."block_hash", pay."height", pay."reason", pay."created_at",
         p."amount_sats", p."fee_sats"
         FROM "waystone_payment" pay JOIN "waystone_prepare" p ON p."id" = pay."prepare_id"
        WHERE pay."wallet_account_id" = $1 ORDER BY pay."created_at" DESC, pay."id" LIMIT $2`,
      [walletAccountId, LIVE_LIST_LIMIT],
    )) as {
      id: string;
      txid: string;
      status: never;
      block_hash: string | null;
      height: number | null;
      reason: string | null;
      created_at: Date;
      amount_sats: string;
      fee_sats: string;
    }[];
    const incoming = address
      ? ((await manager.query(
          `SELECT i."txid", i."vout", i."amount_sats", i."height",
             EXISTS (SELECT 1 FROM "waystone_grant" g WHERE g."txid" = i."txid" AND g."wallet_account_id" = $2
               AND g."script_pubkey" = i."script_pubkey") AS "grant",
             EXISTS (SELECT 1 FROM "waystone_payment" p WHERE p."txid" = i."txid" AND p."wallet_account_id" = $2)
               AS "own"
             FROM "waystone_incoming" i WHERE i."script_pubkey" = $1
            ORDER BY i."height" DESC, i."txid", i."vout" LIMIT $3`,
          [address.script_pubkey, walletAccountId, INCOMING_LIST_LIMIT],
        )) as { txid: string; vout: number; amount_sats: string; height: number; grant: boolean; own: boolean }[])
      : [];
    const scan = address ? await this.utxoScan(manager) : null;
    // Current only with the proof that a scan read this address: one registered after the last scan chose its addresses
    // has no outputs stored and no scan behind that, whatever the last scan says of the others.
    const scanned = address ? await this.scanned(manager, walletAccountId) : false;
    return {
      address: address?.address ?? null,
      keyType: address?.key_type ?? null,
      balanceSats: utxos.reduce((sum, utxo) => sum + Number(utxo.amount_sats), 0),
      balanceStale: scan !== null && !(scan.fresh && scanned && node.status === 'ok'),
      balanceSyncedAt: iso(scanned ? (scan?.syncedAt ?? null) : null),
      utxos: utxos.map((utxo) => ({
        txid: utxo.txid,
        vout: utxo.vout,
        amountSats: Number(utxo.amount_sats),
        height: utxo.height,
        confirmations: confirmationsOf(utxo.height, node.height),
      })),
      faucet: {
        available: mode !== 'shared',
        remaining: window.remaining,
        nextAt: iso(window.nextAt),
        requests: requests.map((row) => ({
          id: row.id,
          status: row.status,
          txid: row.txid,
          blockHash: row.block_hash,
          height: row.height,
          reason: row.reason,
          createdAt: row.created_at.toISOString(),
        })),
      },
      payments: payments.map((row) => ({
        id: row.id,
        txid: row.txid,
        status: row.status,
        amountSats: Number(row.amount_sats),
        feeSats: Number(row.fee_sats),
        blockHash: row.block_hash,
        height: row.height,
        confirmations: confirmationsOf(row.status === 'confirmed' ? row.height : null, node.height),
        reason: row.reason,
        createdAt: row.created_at.toISOString(),
      })),
      incoming: incoming.map((row) => ({
        txid: row.txid,
        vout: row.vout,
        amountSats: Number(row.amount_sats),
        height: row.height,
        confirmations: confirmationsOf(row.height, node.height),
        kind: row.grant ? ('welcomeGrant' as const) : row.own ? ('change' as const) : ('received' as const),
      })),
      welcomeGrant: gate.grant
        ? await this.welcomeGrant(manager, walletAccountId, node.height, address?.script_pubkey ?? null)
        : null,
      node,
      explorerUrl,
      mode,
    };
  }

  /**
   * An unsigned payment from the confirmed, spendable, unlocked UTXOs of the live address, largest first, with the
   * change back to it. The UTXOs stay locked for ten minutes or until the payment is submitted.
   */
  async prepare(
    walletAccountId: string,
    request: { destination: string; amountSats: number },
    gate: LiveGate = LIVE_GATE_OFF,
  ): Promise<LivePrepareAnswer> {
    const destination = p2mrScriptOfAddress(request.destination);
    if (!destination) {
      throw walletError(400, 'WaystoneDestinationInvalid');
    }
    const amount = request.amountSats;
    if (!Number.isSafeInteger(amount) || amount < LIVE_MIN_AMOUNT_SATS || amount > LIVE_MAX_AMOUNT_SATS) {
      throw walletError(400, 'WaystoneAmountInvalid');
    }
    return this.dataSource.transaction(async (manager) => {
      // Serializes the prepares of the account, so two of them never pick the same UTXO.
      // In the shared mode an address of an older key type is none (the hard cut, README.md "Triple key").
      const address = this.usable(await this.address(manager, walletAccountId, true), gate);
      if (!address) {
        throw walletError(409, 'WaystoneAddressMissing');
      }
      const node = await this.nodeState(manager);
      const tip = node.height ?? 0;
      const spendable = (await this.utxos(manager, address.script_pubkey)).filter(
        (utxo) => !utxo.coinbase || tip - utxo.height + 1 >= COINBASE_MATURITY,
      );
      // The fee of `inputs` inputs: flat for the older key types; for the triple key its exact virtual size at 1 sat/vB
      // with a change output counted (README.md, "Triple key"), at least the flat fee.
      const triple = address.key_type === TRIPLE_KEY_TYPE;
      const feeOf = (inputs: number) => (triple ? tripleFeeSats(inputs, 2, LIVE_FEE_SATS) : LIVE_FEE_SATS);
      const chosen: UtxoRow[] = [];
      let total = 0;
      for (const utxo of spendable.filter((entry) => !entry.locked)) {
        if ((chosen.length > 0 && total >= amount + feeOf(chosen.length)) || chosen.length === MAX_LIVE_INPUTS) {
          break;
        }
        chosen.push(utxo);
        total += Number(utxo.amount_sats);
      }
      const fee = feeOf(Math.max(chosen.length, 1));
      const need = amount + fee;
      if (total < need) {
        // Whether the payment would go through once the coins held by other payments are free: the selection then
        // takes the spendable outputs largest first, at most eight, so some such prefix pays the amount and the fee of
        // its inputs. That prefix holds a held coin, or the selection above would have found it.
        let sum = 0;
        let wouldPay = false;
        for (const [index, utxo] of spendable.slice(0, MAX_LIVE_INPUTS).entries()) {
          sum += Number(utxo.amount_sats);
          if (sum >= amount + feeOf(index + 1)) {
            wouldPay = true;
            break;
          }
        }
        throw wouldPay ? walletError(409, 'WaystoneUtxoLocked') : walletError(422, 'WaystoneInsufficientFunds');
      }
      const changeSats = total - need;
      const ownScript = fromHex(address.script_pubkey);
      const tx: Transaction = {
        version: 2,
        inputs: chosen.map((utxo) => ({
          txid: fromHex(utxo.txid).reverse(),
          vout: utxo.vout,
          scriptSig: new Uint8Array(0),
          sequence: LIVE_SEQUENCE,
        })),
        outputs: [
          { amount: BigInt(amount), script: destination },
          ...(changeSats > 0 ? [{ amount: BigInt(changeSats), script: ownScript }] : []),
        ],
        lockTime: 0,
      };
      const prepareId = randomUUID();
      const unsignedTx = toHex(serializeTransaction(tx));
      const [{ expires_at: expiresAt }] = (await manager.query(
        `INSERT INTO "waystone_prepare" ("id", "wallet_account_id", "unsigned_tx", "leaf_script", "control_block",
           "amount_sats", "fee_sats", "change_sats", "expires_at", "stable")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp() + make_interval(secs => $9), $10)
         RETURNING "expires_at"`,
        [
          prepareId,
          walletAccountId,
          unsignedTx,
          address.leaf_script,
          address.control_block,
          amount,
          fee,
          changeSats,
          PREPARE_TTL_SECONDS,
          // A payment of a stable address (of any account) needs the transaction confirmation at submit (README.md,
          // "Welcome grant"); `stablePrepare` checks the address again at begin and submit.
          address.stable || (await this.stableScript(manager, address.script_pubkey)),
        ],
      )) as { expires_at: Date }[];
      for (const [index, utxo] of chosen.entries()) {
        await manager.query(
          `INSERT INTO "waystone_prepare_input" ("prepare_id", "input_index", "txid", "vout", "amount_sats", "script_pubkey")
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [prepareId, index, utxo.txid, utxo.vout, utxo.amount_sats, address.script_pubkey],
        );
      }
      return {
        prepareId,
        unsignedTx,
        prevouts: chosen.map((utxo) => ({ amountSats: Number(utxo.amount_sats), scriptPubKey: address.script_pubkey })),
        inputs: chosen.map((_, index) => ({
          index,
          leafScript: address.leaf_script,
          controlBlock: address.control_block,
        })),
        hashType: 1 as const,
        keyVersion: address.key_version,
        feeSats: fee,
        changeSats,
        expiresAt: expiresAt.toISOString(),
      };
    });
  }

  /**
   * Queues the signed payment of a prepare for the sync service, once: its transaction without witnesses must be the
   * prepared one, and each witness exactly [signature, leaf script, control block] of the prepared leaf. Whether the
   * signatures are valid is judged by the node.
   *
   * A prepare of a stable address (README.md, "Welcome grant") needs the established transaction confirmation while
   * `transactionPasskeyConfirmation` is on, exactly as a Bitcoin submit: `confirmation` answers the challenge of
   * `POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/:prepareId/confirm/begin` for the target (`BitcoinRegtest`, the
   * prepareId, the txid of the prepared transaction), of this account and this session (`sessionKey`), checked before
   * the lock (403 `TransactionConfirmationRequired`, 400 `TransactionConfirmationInvalid`) and used up in the
   * transaction that queues the payment, so it is single use and a refused payment leaves it usable until it expires. A
   * repeated submit of a queued payment answers 409 `WaystonePrepareUsed` before the confirmation. The prepares of a
   * disposable address (and the isolated mode) are queued as before.
   */
  async submit(
    walletAccountId: string,
    request: { prepareId: string; signedTx: string; confirmation?: unknown },
    sessionKey?: string,
    gate: LiveGate = LIVE_GATE_OFF,
  ): Promise<{ paymentId: string; txid: string; status: 'queued' }> {
    if (!UUID.test(request.prepareId)) {
      throw walletError(404, 'WaystonePrepareNotFound');
    }
    // A prepare of an earlier key is refused before the confirmation is asked for (README.md, "Triple key"); a repeated
    // submit of a queued payment is answered as before (409 `WaystonePrepareUsed`).
    if (gate.tripleOnly && (await stalePrepare(this.dataSource.manager, walletAccountId, request.prepareId))) {
      throw walletError(409, 'WaystonePrepareStale');
    }
    const { checked, confirmed } = await this.stableConfirmation(walletAccountId, request, sessionKey);
    return this.dataSource.transaction(async (manager) => {
      // The locks in the order `registerAddress` takes them: the account, then (below) the addresses the payment spends,
      // so a registration that makes one of them stable runs wholly before or after this submit, never in between.
      await manager.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [LIVE_ADDRESS_LOCK, walletAccountId]);
      // The lock of the account's prepares (`prepare` takes the same row): a submit and a prepare of the account never
      // overlap, so a prepare at the expiry either sees the payment or the submit sees the expiry. The expiry is judged
      // with the time after the lock, not the start of the transaction.
      await this.address(manager, walletAccountId, true);
      const inputs = (await manager.query(
        `SELECT DISTINCT i."script_pubkey" FROM "waystone_prepare_input" i JOIN "waystone_prepare" p
           ON p."id" = i."prepare_id" WHERE i."prepare_id" = $1 AND p."wallet_account_id" = $2 ORDER BY i."script_pubkey"`,
        [request.prepareId, walletAccountId],
      )) as { script_pubkey: string }[];
      for (const input of inputs) {
        await manager.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [
          LIVE_ADDRESS_LOCK,
          input.script_pubkey,
        ]);
      }
      // Under those locks: a payment that spends a stable address now, whose confirmation was not checked above (the
      // address became stable after that check), is refused while the confirmation is required (or its service is
      // missing, fail closed); the client confirms and submits again. While the feature is off nothing is checked.
      if (
        !checked &&
        (this.confirmations?.required ?? true) &&
        (await stablePrepare(manager, walletAccountId, request.prepareId))
      ) {
        throw walletError(403, 'TransactionConfirmationRequired');
      }
      const [prepare] = (await manager.query(
        `SELECT "unsigned_tx", "leaf_script", "control_block", "expires_at" <= clock_timestamp() AS "expired"
           FROM "waystone_prepare" WHERE "id" = $1 AND "wallet_account_id" = $2`,
        [request.prepareId, walletAccountId],
      )) as { unsigned_tx: string; leaf_script: string; control_block: string; expired: boolean }[];
      if (!prepare) {
        throw walletError(404, 'WaystonePrepareNotFound');
      }
      const [used] = await manager.query(`SELECT 1 FROM "waystone_payment" WHERE "prepare_id" = $1`, [
        request.prepareId,
      ]);
      if (used) {
        throw walletError(409, 'WaystonePrepareUsed');
      }
      // Under the account's lock, so a registration of the triple key runs wholly before or after: a prepare of an
      // earlier key (README.md, "Triple key") is never queued in the shared mode.
      if (gate.tripleOnly && (await stalePrepare(manager, walletAccountId, request.prepareId))) {
        throw walletError(409, 'WaystonePrepareStale');
      }
      if (prepare.expired) {
        throw walletError(410, 'WaystonePrepareExpired');
      }
      const signed = this.signedTransaction(request.signedTx);
      const unsigned: Transaction = {
        version: signed.version,
        inputs: signed.inputs,
        outputs: signed.outputs,
        lockTime: signed.lockTime,
      };
      if (toHex(serializeTransaction(unsigned)) !== prepare.unsigned_tx) {
        throw walletError(400, 'WaystoneTransactionMismatch');
      }
      const leaf = fromHex(prepare.leaf_script);
      const control = fromHex(prepare.control_block);
      // The triple key: every witness in the form of the Waystone standard (`isTripleWitness`); the older key types as
      // before.
      const triple = isTripleLeaf(prepare.leaf_script);
      const witnessesValid = (signed.witnesses as Bytes[][]).every((witness) =>
        triple
          ? isTripleWitness(witness, prepare.leaf_script, prepare.control_block)
          : witness.length === 3 &&
            witness[0].length > 0 &&
            witness[0].length <= MAX_LIVE_SIGNATURE_BYTES &&
            toHex(witness[1]) === toHex(leaf) &&
            toHex(witness[2]) === toHex(control),
      );
      if (!witnessesValid) {
        throw walletError(400, 'WaystoneWitnessInvalid');
      }
      // The confirmation checked above (null while the feature is off, or for a payment that spends no stable address,
      // which the check under the locks above confirmed), used up in this transaction.
      await useTransactionConfirmation(manager, confirmed);
      const paymentId = randomUUID();
      const txid = txidOf(unsigned);
      await manager.query(
        `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx")
         VALUES ($1, $2, $3, $4, $5)`,
        [paymentId, request.prepareId, walletAccountId, txid, request.signedTx.toLowerCase()],
      );
      return { paymentId, txid, status: 'queued' as const };
    });
  }

  /**
   * The transaction confirmation of a prepare that spends a stable address (`TransactionConfirmations.check`):
   * `checked` true with the confirmation (null while the feature is off); `checked` false for any other prepare, which
   * the submit judges again under its locks. Without the confirmation service a stable prepare is refused (403
   * `TransactionConfirmationRequired`): the check can never be skipped by leaving it out. After a refusal, a payment an
   * earlier attempt queued meanwhile is answered as a repeat (409 `WaystonePrepareUsed`).
   */
  private async stableConfirmation(
    walletAccountId: string,
    request: { prepareId: string; confirmation?: unknown },
    sessionKey: string | undefined,
  ): Promise<{ checked: boolean; confirmed: CheckedConfirmation | null }> {
    const prepare = await stablePrepare(this.dataSource.manager, walletAccountId, request.prepareId);
    if (!prepare) {
      return { checked: false, confirmed: null };
    }
    if (prepare.used) {
      throw walletError(409, 'WaystonePrepareUsed');
    }
    if (!this.confirmations) {
      throw walletError(403, 'TransactionConfirmationRequired');
    }
    const target = {
      blockchain: WAYSTONE_CONFIRMATION_BLOCKCHAIN,
      prepareId: request.prepareId,
      txid: waystoneTxid(prepare.unsigned_tx),
    };
    try {
      return {
        checked: true,
        confirmed: await this.confirmations.check(walletAccountId, sessionKey, target, request.confirmation),
      };
    } catch (error) {
      const code = error instanceof HttpException ? (error.getResponse() as { code?: unknown }).code : undefined;
      if (
        (code === 'TransactionConfirmationRequired' || code === 'TransactionConfirmationInvalid') &&
        (await stablePrepare(this.dataSource.manager, walletAccountId, request.prepareId))?.used
      ) {
        throw walletError(409, 'WaystonePrepareUsed');
      }
      throw error;
    }
  }

  /** A signed transaction with witness data, or 400 `WaystoneRequestInvalid`. */
  private signedTransaction(hex: string): Transaction {
    if (hex.length > MAX_LIVE_SIGNED_TX_BYTES * 2 || !HEX.test(hex)) {
      throw walletError(400, 'WaystoneRequestInvalid');
    }
    let tx: Transaction;
    try {
      tx = parseTransaction(fromHex(hex));
    } catch {
      throw walletError(400, 'WaystoneRequestInvalid');
    }
    if (!tx.witnesses) {
      throw walletError(400, 'WaystoneTransactionMismatch');
    }
    return tx;
  }

  /** The live address as the mode sees it: in the shared mode only a triple key is one (README.md, "Triple key"). */
  private usable(address: AddressRow | undefined, gate: LiveGate): AddressRow | undefined {
    return gate.tripleOnly && address?.key_type !== TRIPLE_KEY_TYPE ? undefined : address;
  }

  private async address(
    manager: EntityManager,
    walletAccountId: string,
    forUpdate = false,
  ): Promise<AddressRow | undefined> {
    const [row] = (await manager.query(
      `SELECT "stable", "key_type", "address", "script_pubkey", "leaf_script", "control_block", "key_version"
         FROM "waystone_live_address" WHERE "wallet_account_id" = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [walletAccountId],
    )) as AddressRow[];
    return row;
  }

  /** The UTXOs of a script, largest first, each with whether a live prepare or an open payment holds it. */
  private async utxos(manager: EntityManager, scriptPubKey: string): Promise<UtxoRow[]> {
    return (await manager.query(
      `SELECT u."txid", u."vout", u."amount_sats", u."height", u."coinbase",
         EXISTS (
           SELECT 1 FROM "waystone_prepare_input" i
             JOIN "waystone_prepare" p ON p."id" = i."prepare_id"
             LEFT JOIN "waystone_payment" pay ON pay."prepare_id" = p."id"
            WHERE i."txid" = u."txid" AND i."vout" = u."vout"
              AND ((pay."id" IS NULL AND p."expires_at" > clock_timestamp()) OR pay."status" IN ('queued', 'confirmed'))
         ) AS "locked"
         FROM "waystone_utxo" u WHERE u."script_pubkey" = $1
        ORDER BY u."amount_sats" DESC, u."txid", u."vout"`,
      [scriptPubKey],
    )) as UtxoRow[];
  }

  /** What is left of the faucet budgets in the last hour, and when the next request is possible when nothing is. */
  private async faucetWindow(manager: EntityManager, walletAccountId: string): Promise<FaucetWindow> {
    const [row] = (await manager.query(
      `SELECT
         count(*) FILTER (WHERE "wallet_account_id" = $1)::int AS "own",
         count(*)::int AS "total",
         (array_agg("created_at" ORDER BY "created_at") FILTER (WHERE "wallet_account_id" = $1))[
           greatest(count(*) FILTER (WHERE "wallet_account_id" = $1) - $2 + 1, 1)::int] AS "own_oldest",
         (array_agg("created_at" ORDER BY "created_at"))[greatest(count(*) - $3 + 1, 1)::int] AS "total_oldest"
         FROM "waystone_faucet_request" WHERE "created_at" > now() - make_interval(secs => $4)`,
      [walletAccountId, FAUCET_PER_ACCOUNT_PER_HOUR, FAUCET_TOTAL_PER_HOUR, FAUCET_WINDOW_SECONDS],
    )) as { own: number; total: number; own_oldest: Date | null; total_oldest: Date | null }[];
    const remaining = Math.max(0, Math.min(FAUCET_PER_ACCOUNT_PER_HOUR - row.own, FAUCET_TOTAL_PER_HOUR - row.total));
    if (remaining > 0) {
      return { remaining, nextAt: null };
    }
    // A slot frees when the oldest request that holds a full budget leaves the window; with both full, the later one.
    const frees = [
      row.own >= FAUCET_PER_ACCOUNT_PER_HOUR ? (row.own_oldest as Date) : null,
      row.total >= FAUCET_TOTAL_PER_HOUR ? (row.total_oldest as Date) : null,
    ].filter((value): value is Date => value !== null);
    const latest = Math.max(...frees.map((value) => value.getTime()));
    return { remaining, nextAt: new Date(latest + FAUCET_WINDOW_SECONDS * 1000) };
  }
}
