import { randomUUID } from 'node:crypto';
import { HttpException, Injectable, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { useTransactionConfirmation } from '../../passkey/transaction-confirmation-use';
import { CheckedConfirmation, TransactionConfirmations } from '../../bitcoin/transaction-confirmations';
import { walletError } from '../../common/wallet-error';
import { Queryable, readSnapshot } from '../../database/read-snapshot';
import { WAYSTONE_CONFIRMATION_BLOCKCHAIN, stablePrepare, stalePrepare, waystoneTxid } from './live-confirmation';
import { WAYSTONE_RULES_VERSION } from '../drafts';
import { Bytes, fromHex, toHex } from '../p2mr';
import { Transaction, parseTransaction, serializeTransaction } from '../p2mr-transaction';
import { verifyP2mrInput } from '../p2mr-verify';
import {
  WAYSTONE_UTXO_STATE,
  WAYSTONE_WORK_CHANNEL,
  WaystoneMode,
  WaystoneWorkKind,
  workPayload,
} from './live-config';
import {
  LiveKeyType,
  TRIPLE_KEY_TYPE,
  TRIPLE_KEY_VERSION,
  isRetiredKeyType,
  isTriplePublicKey,
  isTripleWitness,
  liveOutput,
  p2mrScriptOfAddress,
  tripleFeeSats,
  txidOf,
} from './live-keys';
import { SignatureQueue } from './signature-queue';

/** Faucet requests per account and per hour, and of all accounts together. */
export const FAUCET_PER_ACCOUNT_PER_HOUR = 2;
export const FAUCET_TOTAL_PER_HOUR = 20;
export const FAUCET_WINDOW_SECONDS = 3600;
/** The smallest fee of a prepared payment, and the smallest amount. */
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
   * grant of an earlier rules generation (README.md, "Rules generations"). Its coins ended with that chain; they are
   * never counted in the balance of the current address and are no receipt of it.
   */
  retired: boolean;
  /** The rules generation of the grant. */
  rulesVersion: number;
} | null;

/** The rules generation of every answer (docs/waystone-rules.md, "The contract of the live path"). */
type Ruled = { rulesVersion: typeof WAYSTONE_RULES_VERSION };

export type LiveFaucetAnswer = Ruled & { requestId: string; status: 'queued' };
export type LiveSubmitAnswer = Ruled & { paymentId: string; txid: string; status: 'queued' };

export type LiveAddressAnswer = Ruled & {
  address: string;
  scriptPubKey: string;
  keyType: LiveKeyType;
  /** The account's welcome grant; null while the grant is off (README.md, "Welcome grant"). */
  welcomeGrant: WelcomeGrantAnswer;
};

/**
 * What the shared mode adds to a request (live.controller.ts): `stable`, the opt-in `stableAddress` is honoured (the
 * switch `waystoneRegtest`, mode `shared`) and required; `grant`, also the welcome grant (`waystoneWelcomeGrant`
 * besides). Both false in the isolated mode and wherever the shared mode does not run.
 */
export type LiveGate = { stable: boolean; grant: boolean };

export const LIVE_GATE_OFF: LiveGate = Object.freeze({ stable: false, grant: false });

/**
 * The advisory lock class (first int4 key) of one account's live address, with `hashtext` of the account as the second:
 * its registrations run one after the other.
 */
export const LIVE_ADDRESS_LOCK = 724_900_003;

export type LiveAccountAnswer = Ruled & {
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
      rulesVersion: number;
    }[];
  };
  /** The payments of every rules generation; those of an earlier one are history (`confirmations` 0). */
  payments: {
    id: string;
    rulesVersion: number;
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

export type LivePrepareAnswer = Ruled & {
  prepareId: string;
  unsignedTx: string;
  prevouts: { amountSats: number; scriptPubKey: string }[];
  inputs: { index: number; leafScript: string; controlBlock: string }[];
  hashType: 1;
  /** The key type byte of the public key (0x43). */
  keyVersion: number;
  feeSats: number;
  changeSats: number;
  expiresAt: string;
};

type AddressRow = {
  rules_version: number;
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

/** The state of the node as `NODE_STATE` reads it; every field is null without one that counts. */
type NodeRow = {
  node_status: LiveNodeState['status'] | null;
  node_height: number | null;
  node_fresh: boolean | null;
};

/**
 * The state of the node, of which only a check of the current rules generation counts ($1 the longest age in seconds, $2
 * the generation: `NODE_PARAMS`). The sync service writes the height in the transaction of the outputs it belongs to, so
 * a statement that judges outputs by the height reads both itself: two statements may see two such transactions.
 */
const NODE_STATE = `SELECT "status" AS "node_status", "height" AS "node_height",
         "checked_at" > clock_timestamp() - make_interval(secs => $1) AND "checked_at" <= clock_timestamp()
           AS "node_fresh"
         FROM "waystone_node_state" WHERE "id" = 1 AND "rules_version" = $2 AND "rules_checked_at" = "checked_at"`;
const NODE_PARAMS = [NODE_STATE_MAX_AGE_SECONDS, WAYSTONE_RULES_VERSION];

function nodeOf(row: NodeRow | undefined): LiveNodeState {
  return row?.node_status === 'ok' && row.node_fresh
    ? { status: 'ok', height: row.node_height }
    : { status: 'unavailable', height: row?.node_height ?? null };
}

/** Refuses with 503 `WaystoneNodeUnavailable` unless the node is usable. */
function requireNode(node: LiveNodeState): void {
  if (node.status !== 'ok') {
    throw walletError(503, 'WaystoneNodeUnavailable');
  }
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/** Confirmations of something in the block at `height` while the node is at `nodeHeight`; 0 when either is unknown. */
function confirmationsOf(height: number | null, nodeHeight: number | null): number {
  return height === null || nodeHeight === null ? 0 : Math.max(0, nodeHeight - height + 1);
}

/** Confirmations of a payment or a grant: 0 unless it is confirmed on the chain of the current rules generation. */
function confirmationsOfRow(
  row: { status: string; height: number | null; rules_version: number },
  nodeHeight: number | null,
): number {
  return row.status === 'confirmed' && row.rules_version === WAYSTONE_RULES_VERSION
    ? confirmationsOf(row.height, nodeHeight)
    : 0;
}

/**
 * The live regtest path of the Waystone experiment on the side of wallet-api (README.md, "Live regtest path"): it
 * reads and writes only the database of this service. The sync service pays the faucet requests, mines the payments on
 * the patched regtest node and writes the UTXOs and the state of the node (src/sync/waystone/).
 */
@Injectable()
export class WaystoneLiveService {
  private readonly signatures = new SignatureQueue();

  constructor(
    private readonly dataSource: DataSource,
    // The established transaction confirmation (feature `transactionPasskeyConfirmation`) of the payments of a stable
    // address. Without it a payment of a stable address is never queued (fail closed).
    @Optional() private readonly confirmations?: TransactionConfirmations,
  ) {}

  /**
   * The node as the sync service last saw it; unavailable without a check within the last minute. Only a check of the
   * current rules generation counts: a sync service of an earlier one writes `checked_at` without `rules_checked_at`, so
   * its `ok` for a node of the earlier chain, and that chain's height, are none. The age is judged at the time of the
   * statement, so a transaction that waited for a lock never takes a state that grew old meanwhile. A check in the
   * future of the database clock is none: after the clock was set back it would keep a stopped sync service looking
   * alive for longer than that minute.
   */
  async nodeState(manager: EntityManager = this.dataSource.manager): Promise<LiveNodeState> {
    const [row] = (await manager.query(NODE_STATE, NODE_PARAMS)) as NodeRow[];
    return nodeOf(row);
  }

  /**
   * The node again under the locks of a transaction that writes: 503 `WaystoneNodeUnavailable`, which rolls everything
   * back, when it became unavailable since the route looked at it (a wait for a lock, the check of the signatures).
   * What is judged or counted by its height is read with it instead (`nodeAndUtxos`, `coinsGone`, `welcomeGrant`).
   */
  private async usableNode(manager: EntityManager): Promise<void> {
    requireNode(await this.nodeState(manager));
  }

  /**
   * Wakes the job of the sync service for the new work once the transaction is committed; a rolled back one wakes
   * nobody.
   */
  private async wakeSync(manager: EntityManager, kind: WaystoneWorkKind, id: string): Promise<void> {
    await manager.query(`SELECT pg_notify($1, $2)`, [WAYSTONE_WORK_CHANNEL, workPayload(kind, id)]);
  }

  /**
   * The last scan of all live addresses that got through (the sync service's row `WAYSTONE_UTXO_STATE`); `fresh` while it
   * is as young as the state of the node has to be, not in the future of the database clock, and no scan after it was
   * missed. Apart from `nodeState`, so an old balance is marked while every route goes on.
   */
  private async utxoScan(manager: Queryable): Promise<{ syncedAt: Date | null; fresh: boolean }> {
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
   * Whether a scan has read the live address the account holds now in this rules generation (migration `1799561400000-WaystoneAddressScan`). A
   * scan reads the addresses that were registered when it chose them, so without this proof the stored outputs of an
   * address say nothing about its coins, however current the last scan of the others is.
   */
  private async scanned(manager: Queryable, walletAccountId: string): Promise<boolean> {
    const [row] = (await manager.query(
      `SELECT EXISTS (
         SELECT 1 FROM "waystone_live_address" a
           JOIN "waystone_address_scan" s ON s."registration" = a."registration"
          WHERE a."wallet_account_id" = $1 AND a."rules_version" = $2) AS "scanned"`,
      [walletAccountId, WAYSTONE_RULES_VERSION],
    )) as { scanned: boolean }[];
    return row.scanned;
  }

  /**
   * Stores the one live address of the account after recomputing it from the public key (replaces an earlier one), with
   * the stable address of the shared mode (README.md, "Welcome grant"):
   *
   * - With `stableAddress: true` and `gate.stable`, the address is the account's stable address. Once stable it never
   *   becomes disposable and is not replaced: a later registration of another address, or one without
   *   `stableAddress: true`, answers 409 `WaystoneStableAddressLocked` (also in another mode), so no registration
   *   replaces a funded stable address or the confirmation its payments need. The same stable address again changes
   *   nothing (a wallet opened again, another unlock). The one exception is an address of an earlier rules generation
   *   (README.md, "Rules generations"): its chain has ended, so it is replaced once, in every mode, and archived.
   * - With `gate.grant` too, the same transaction creates the account's welcome grant of this rules generation once: at
   *   the first stable registration while the grant is on, for an account of any age, at most one that counts per account
   *   and generation (the unique index also decides between concurrent calls).
   *
   * The registrations of one account run one after the other (advisory lock `LIVE_ADDRESS_LOCK`). Under the locks the
   * node must still be available (503 `WaystoneNodeUnavailable`, nothing changes). A new address and a new grant wake
   * the sync service, which reads the coins of the address and signs the grant.
   */
  async registerAddress(
    walletAccountId: string,
    request: { keyType: string; publicKey: string; address: string; stableAddress?: boolean },
    gate: LiveGate = LIVE_GATE_OFF,
  ): Promise<LiveAddressAnswer> {
    // Only the triple key is registered (README.md, "The key"): an older key type is refused before anything else is
    // read.
    if (isRetiredKeyType(request.keyType)) {
      throw walletError(400, 'WaystoneKeyTypeRetired');
    }
    if (
      request.keyType !== TRIPLE_KEY_TYPE ||
      !/^(?:[0-9a-f]{2})+$/.test(request.publicKey) ||
      !isTriplePublicKey(fromHex(request.publicKey))
    ) {
      throw walletError(400, 'WaystonePublicKeyInvalid');
    }
    const output = liveOutput(fromHex(request.publicKey));
    if (request.address.toLowerCase() !== output.address) {
      throw walletError(400, 'WaystoneAddressMismatch');
    }
    if (gate.stable && request.stableAddress !== true) {
      throw walletError(400, 'WaystoneStableAddressRequired');
    }
    const scriptPubKey = toHex(output.scriptPubKey);
    const stable = gate.stable && request.stableAddress === true;
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [LIVE_ADDRESS_LOCK, walletAccountId]);
      const stored = await this.address(manager, walletAccountId);
      // The cut to this rules generation (README.md, "Rules generations"): an address of an earlier one, stable or not,
      // is replaced once and archived in `waystone_retired_address`. An address of this generation is never cut, so it
      // happens at most once per account.
      const cut = stored !== undefined && stored.rules_version !== WAYSTONE_RULES_VERSION;
      const current = cut ? undefined : stored;
      if (current?.stable && (request.stableAddress !== true || current.script_pubkey !== scriptPubKey)) {
        throw walletError(409, 'WaystoneStableAddressLocked');
      }
      if (cut) {
        // `funded` is the record whether the address had coins on its chain; nothing is decided by it.
        await manager.query(
          `INSERT INTO "waystone_retired_address" ("wallet_account_id", "key_type", "public_key", "address",
             "script_pubkey", "stable", "funded", "bound_at", "rules_version")
           SELECT a."wallet_account_id", a."key_type", a."public_key", a."address", a."script_pubkey", a."stable",
             EXISTS (SELECT 1 FROM "waystone_incoming" i WHERE i."script_pubkey" = a."script_pubkey")
               OR EXISTS (SELECT 1 FROM "waystone_utxo" u WHERE u."script_pubkey" = a."script_pubkey")
               OR EXISTS (SELECT 1 FROM "waystone_grant" g WHERE g."script_pubkey" = a."script_pubkey"
                 AND g."status" IN ('queued', 'confirmed')),
             a."updated_at", a."rules_version"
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
      await this.usableNode(manager);
      await manager.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
           "leaf_script", "control_block", "key_version", "stable", "rules_version")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT ("wallet_account_id") DO UPDATE SET "key_type" = $2, "public_key" = $3, "address" = $4,
           "script_pubkey" = $5, "leaf_script" = $6, "control_block" = $7, "key_version" = $8, "stable" = $9,
           "rules_version" = $10, "updated_at" = now()`,
        [
          walletAccountId,
          TRIPLE_KEY_TYPE,
          request.publicKey,
          output.address,
          scriptPubKey,
          toHex(output.leafScript),
          toHex(output.controlBlock),
          TRIPLE_KEY_VERSION,
          // The account's own stable address again stays stable in any mode.
          stable || current?.stable === true,
          WAYSTONE_RULES_VERSION,
        ],
      );
      if (current?.script_pubkey !== scriptPubKey) {
        await this.wakeSync(manager, 'address', scriptPubKey);
      }
      if (stable && gate.grant) {
        // Every account gets it at its first stable registration while the grant is on, however old the account is; the
        // unique indexes keep, within a rules generation, one grant that counts per account and one per address (two
        // accounts of one seed are one wallet), also between concurrent calls. A grant goes to the stable address of its
        // registration, which is never replaced within the generation, so a grant is never moved to another address.
        // The grant of an earlier generation does not count: its coins ended with that chain (README.md, "Rules
        // generations").
        //
        // A grant there is already is looked up first: an insert that meets a row the sync service has changed in its
        // running transaction would wait for the end of that run, up to its time limit.
        const created = (await manager.query(
          `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "rules_version")
           SELECT $1, a."id", $3, $4, $5 FROM "wallet_account" a
            WHERE a."id" = $2 AND NOT EXISTS (
              SELECT 1 FROM "waystone_grant" g WHERE g."rules_version" = $5
                AND ((g."wallet_account_id" = a."id" AND NOT g."superseded") OR g."script_pubkey" = $4))
           ON CONFLICT DO NOTHING RETURNING "id"`,
          [randomUUID(), walletAccountId, output.address, scriptPubKey, WAYSTONE_RULES_VERSION],
        )) as { id: string }[];
        for (const { id } of created) {
          await this.wakeSync(manager, 'grant', id);
        }
      }
      const welcomeGrant = gate.grant ? await this.welcomeGrant(manager, walletAccountId, scriptPubKey) : null;
      return {
        rulesVersion: WAYSTONE_RULES_VERSION,
        address: output.address,
        scriptPubKey,
        keyType: TRIPLE_KEY_TYPE,
        welcomeGrant,
      };
    });
  }

  /** Whether any account holds the address of this script as its stable address of the current rules generation. */
  private async stableScript(manager: EntityManager, scriptPubKey: string): Promise<boolean> {
    const [row] = (await manager.query(
      `SELECT EXISTS (SELECT 1 FROM "waystone_live_address"
                       WHERE "script_pubkey" = $1 AND "stable" AND "rules_version" = $2) AS "stable"`,
      [scriptPubKey, WAYSTONE_RULES_VERSION],
    )) as { stable: boolean }[];
    return row.stable;
  }

  /**
   * The welcome grant of the account as the sync service last recorded it, or null when it has none: that of the newest
   * rules generation, and of an earlier one its grant that counts, else the newest one that was superseded. `retired`
   * when it is not to `currentScript`, the account's current live address (null: none). Its confirmations are counted with
   * the height of the node of the same statement (`NODE_STATE`), never with the one of a chain it is not on.
   */
  private async welcomeGrant(
    manager: Queryable,
    walletAccountId: string,
    currentScript: string | null,
  ): Promise<WelcomeGrantAnswer> {
    const [row] = (await manager.query(
      `SELECT g."status", g."amount_sats", g."address", g."script_pubkey", g."txid", g."height", g."reason",
         g."rules_version", n."node_status", n."node_height", n."node_fresh"
         FROM "waystone_grant" g LEFT JOIN (${NODE_STATE}) n ON true WHERE g."wallet_account_id" = $3
        ORDER BY g."rules_version" DESC, g."superseded", g."created_at" DESC, g."id" LIMIT 1`,
      [...NODE_PARAMS, walletAccountId],
    )) as (NodeRow & {
      rules_version: number;
      status: NonNullable<WelcomeGrantAnswer>['status'];
      amount_sats: string;
      address: string;
      script_pubkey: string;
      txid: string | null;
      height: number | null;
      reason: string | null;
    })[];
    if (!row) {
      return null;
    }
    return {
      status: row.status,
      amountSats: Number(row.amount_sats),
      address: row.address,
      txid: row.txid,
      height: row.height,
      confirmations: confirmationsOfRow(row, nodeOf(row).height),
      reason: row.reason,
      retired: row.script_pubkey !== currentScript,
      rulesVersion: row.rules_version,
    };
  }

  /**
   * Queues a faucet request within the budgets of the account and of all accounts and wakes the sync service. The node
   * must still be available under the lock (503 `WaystoneNodeUnavailable`).
   */
  async requestFaucet(walletAccountId: string): Promise<LiveFaucetAnswer> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock($1)`, [FAUCET_LOCK]);
      await this.usableNode(manager);
      const address = this.usable(await this.address(manager, walletAccountId));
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
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "rules_version")
         VALUES ($1, $2, $3, $4)`,
        [requestId, walletAccountId, address.address, WAYSTONE_RULES_VERSION],
      );
      await this.wakeSync(manager, 'faucet request', requestId);
      return { rulesVersion: WAYSTONE_RULES_VERSION, requestId, status: 'queued' as const };
    });
  }

  /**
   * The live account from the database: address, UTXOs, faucet, payments, and the node. All of it is read in one snapshot,
   * so every confirmation is counted with the height its output, payment or grant was stored with.
   * A run of the sync service writes the outputs, the proof that it read the address and how its scan ended in one
   * transaction, so the answer holds all of that run or nothing of it, and never the outputs from before a run beside
   * the marks from after it.
   */
  account(
    walletAccountId: string,
    explorerUrl: string | null,
    mode: WaystoneMode = 'isolated',
    gate: LiveGate = LIVE_GATE_OFF,
  ): Promise<LiveAccountAnswer> {
    return readSnapshot(this.dataSource, (db) => this.accountIn(db, walletAccountId, explorerUrl, mode, gate));
  }

  private async accountIn(
    manager: Queryable,
    walletAccountId: string,
    explorerUrl: string | null,
    mode: WaystoneMode,
    gate: LiveGate,
  ): Promise<LiveAccountAnswer> {
    // An address of an earlier rules generation is no live address any more (README.md, "Rules generations"): the
    // account answers none until it registers its key again, and its coins are not counted.
    const address = this.usable(await this.address(manager, walletAccountId));
    const { node, utxos } = await this.nodeAndUtxos(manager, address?.script_pubkey ?? null);
    // The shared network has no faucet: nothing remains and nothing frees.
    const window: FaucetWindow =
      mode === 'shared' ? { remaining: 0, nextAt: null } : await this.faucetWindow(manager, walletAccountId);
    const requests = (await manager.query(
      `SELECT "id", "status", "txid", "block_hash", "height", "reason", "created_at", "rules_version"
         FROM "waystone_faucet_request" WHERE "wallet_account_id" = $1 ORDER BY "created_at" DESC, "id" LIMIT $2`,
      [walletAccountId, LIVE_LIST_LIMIT],
    )) as {
      rules_version: number;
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
         pay."rules_version", p."amount_sats", p."fee_sats"
         FROM "waystone_payment" pay JOIN "waystone_prepare" p ON p."id" = pay."prepare_id"
        WHERE pay."wallet_account_id" = $1 ORDER BY pay."created_at" DESC, pay."id" LIMIT $2`,
      [walletAccountId, LIVE_LIST_LIMIT],
    )) as {
      rules_version: number;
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
               AND g."script_pubkey" = i."script_pubkey" AND g."rules_version" = i."rules_version") AS "grant",
             EXISTS (SELECT 1 FROM "waystone_payment" p WHERE p."txid" = i."txid" AND p."wallet_account_id" = $2
               AND p."rules_version" = i."rules_version") AS "own"
             FROM "waystone_incoming" i WHERE i."script_pubkey" = $1 AND i."rules_version" = $4
            ORDER BY i."height" DESC, i."txid", i."vout" LIMIT $3`,
          [address.script_pubkey, walletAccountId, INCOMING_LIST_LIMIT, WAYSTONE_RULES_VERSION],
        )) as { txid: string; vout: number; amount_sats: string; height: number; grant: boolean; own: boolean }[])
      : [];
    const scan = address ? await this.utxoScan(manager) : null;
    // Current only with the proof that a scan read this address: one registered after the last scan chose its addresses
    // has no outputs stored and no scan behind that, whatever the last scan says of the others.
    const scanned = address ? await this.scanned(manager, walletAccountId) : false;
    return {
      rulesVersion: WAYSTONE_RULES_VERSION,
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
          rulesVersion: row.rules_version,
        })),
      },
      payments: payments.map((row) => ({
        id: row.id,
        rulesVersion: row.rules_version,
        txid: row.txid,
        status: row.status,
        amountSats: Number(row.amount_sats),
        feeSats: Number(row.fee_sats),
        blockHash: row.block_hash,
        height: row.height,
        confirmations: confirmationsOfRow(row, node.height),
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
        ? await this.welcomeGrant(manager, walletAccountId, address?.script_pubkey ?? null)
        : null,
      node,
      explorerUrl,
      mode,
    };
  }

  /**
   * An unsigned payment from the confirmed, spendable, unlocked UTXOs of the live address, largest first, with the
   * change back to it. The UTXOs stay locked for ten minutes or until the payment is submitted. The node is judged again
   * under the lock of the account (503 `WaystoneNodeUnavailable`), so a request that waited for the lock gets no payment
   * to sign once the node is known to be unavailable.
   */
  async prepare(
    walletAccountId: string,
    request: { destination: string; amountSats: number },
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
      const stored = await this.address(manager, walletAccountId, true);
      // An address of an earlier rules generation is none (README.md, "Rules generations").
      const address = this.usable(stored);
      const { node, utxos } = await this.nodeAndUtxos(manager, address?.script_pubkey ?? null);
      requireNode(node);
      if (!address) {
        throw walletError(409, 'WaystoneAddressMissing');
      }
      const tip = node.height ?? 0;
      const spendable = utxos.filter((utxo) => !utxo.coinbase || tip - utxo.height + 1 >= COINBASE_MATURITY);
      // The fee of `inputs` inputs: the exact virtual size at 1 sat/vB with a change output counted.
      const feeOf = (inputs: number) => tripleFeeSats(inputs, 2, LIVE_FEE_SATS);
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
           "amount_sats", "fee_sats", "change_sats", "expires_at", "stable", "rules_version")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp() + make_interval(secs => $9), $10, $11)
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
          WAYSTONE_RULES_VERSION,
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
        rulesVersion: WAYSTONE_RULES_VERSION,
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
   * prepared one, and each witness exactly [signature, leaf script, control block] of the prepared leaf with a signature
   * whose three parts are valid under the rules of the drafts (`verifyP2mrInput`). Only a block of the node confirms it.
   * The signatures are checked before the locks, one input per turn of the event loop (`SignatureQueue`; 429
   * `WaystoneRateLimited` while too many wait), so no other request and no database connection waits for them.
   *
   * A prepare of a stable address (README.md, "Welcome grant") needs the established transaction confirmation while
   * `transactionPasskeyConfirmation` is on, exactly as a Bitcoin submit: `confirmation` answers the challenge of
   * `POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/:prepareId/confirm/begin` for the target (`BitcoinRegtest`, the
   * prepareId, the txid of the prepared transaction), of this account and this session (`sessionKey`), checked before
   * the lock (403 `TransactionConfirmationRequired`, 400 `TransactionConfirmationInvalid`) and used up in the
   * transaction that queues the payment, so it is single use and a refused payment leaves it usable until it expires. A
   * repeated submit of a queued payment answers 409 `WaystonePrepareUsed` before the confirmation. The prepares of a
   * disposable address (and the isolated mode) are queued as before.
   *
   * Under the locks the node must still be available (503 `WaystoneNodeUnavailable`) and every coin of the payment still
   * be there, mature and free (`coinsGone`; 409 `WaystonePrepareStale`): either refusal queues nothing and leaves the
   * confirmation and the prepare as they were. A queued payment wakes the sync service in its transaction.
   */
  async submit(
    walletAccountId: string,
    request: { prepareId: string; signedTx: string; confirmation?: unknown },
    sessionKey?: string,
    gate: LiveGate = LIVE_GATE_OFF,
  ): Promise<LiveSubmitAnswer> {
    if (!UUID.test(request.prepareId)) {
      throw walletError(404, 'WaystonePrepareNotFound');
    }
    // A prepare of an earlier generation or key is refused before the confirmation is asked for (README.md, "The
    // key"); a repeated submit of a queued payment is answered as before (409 `WaystonePrepareUsed`).
    if (await stalePrepare(this.dataSource.manager, walletAccountId, request.prepareId, gate.stable)) {
      throw walletError(409, 'WaystonePrepareStale');
    }
    const { checked, confirmed } = await this.stableConfirmation(walletAccountId, request, sessionKey);
    const payment = await this.signedPayment(walletAccountId, request);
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
        `SELECT "expires_at" <= clock_timestamp() AS "expired"
           FROM "waystone_prepare" WHERE "id" = $1 AND "wallet_account_id" = $2`,
        [request.prepareId, walletAccountId],
      )) as { expired: boolean }[];
      if (!prepare) {
        throw walletError(404, 'WaystonePrepareNotFound');
      }
      const [used] = await manager.query(`SELECT 1 FROM "waystone_payment" WHERE "prepare_id" = $1`, [
        request.prepareId,
      ]);
      if (used) {
        throw walletError(409, 'WaystonePrepareUsed');
      }
      // Under the account's lock, so a registration of another key runs wholly before or after: a stale prepare
      // (README.md, "The key") is never queued.
      if (await stalePrepare(manager, walletAccountId, request.prepareId, gate.stable)) {
        throw walletError(409, 'WaystonePrepareStale');
      }
      // Without a checked payment the prepare had expired before the locks; nothing unchecked is ever queued.
      if (prepare.expired || !payment) {
        throw walletError(410, 'WaystonePrepareExpired');
      }
      const { node, gone } = await this.coinsGone(manager, request.prepareId);
      requireNode(node);
      if (gone) {
        throw walletError(409, 'WaystonePrepareStale');
      }
      // The confirmation checked above (null while the feature is off, or for a payment that spends no stable address,
      // which the check under the locks above confirmed), used up in this transaction.
      await useTransactionConfirmation(manager, confirmed);
      const paymentId = randomUUID();
      const txid = txidOf(payment);
      await manager.query(
        `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx", "rules_version")
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [paymentId, request.prepareId, walletAccountId, txid, request.signedTx.toLowerCase(), WAYSTONE_RULES_VERSION],
      );
      await this.wakeSync(manager, 'payment', paymentId);
      return { rulesVersion: WAYSTONE_RULES_VERSION, paymentId, txid, status: 'queued' as const };
    });
  }

  /**
   * Whether an input of the prepare is no unspent output of this rules generation any more (the sync service removed or
   * changed it since), is a coinbase output with fewer than `COINBASE_MATURITY` confirmations at the height of the node
   * (a shorter chain after a reorganisation) or belongs to another payment that is queued or confirmed, of any account:
   * a block with such a payment would be invalid. Answers the node of the same statement with it (`NODE_STATE`).
   */
  private async coinsGone(manager: EntityManager, prepareId: string): Promise<{ node: LiveNodeState; gone: boolean }> {
    const [row] = (await manager.query(
      `SELECT n."node_status", n."node_height", n."node_fresh", EXISTS (
         SELECT 1 FROM "waystone_prepare_input" i WHERE i."prepare_id" = $3 AND (
           NOT EXISTS (
             SELECT 1 FROM "waystone_utxo" u
              WHERE u."rules_version" = $2 AND u."txid" = i."txid" AND u."vout" = i."vout"
                AND u."script_pubkey" = i."script_pubkey" AND u."amount_sats" = i."amount_sats"
                AND (NOT u."coinbase" OR coalesce(n."node_height", 0) - u."height" + 1 >= $4::int))
           OR EXISTS (
             SELECT 1 FROM "waystone_prepare_input" o JOIN "waystone_payment" pay ON pay."prepare_id" = o."prepare_id"
              WHERE o."txid" = i."txid" AND o."vout" = i."vout" AND o."prepare_id" <> i."prepare_id"
                AND pay."rules_version" = $2 AND pay."status" IN ('queued', 'confirmed')))
       ) AS "gone" FROM (SELECT 1) AS "one" LEFT JOIN (${NODE_STATE}) n ON true`,
      [...NODE_PARAMS, prepareId, COINBASE_MATURITY],
    )) as (NodeRow & { gone: boolean })[];
    return { node: nodeOf(row), gone: row.gone };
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

  /**
   * The prepared transaction once the request carries it with valid witnesses, else 400 `WaystoneRequestInvalid`,
   * `WaystoneTransactionMismatch` or `WaystoneWitnessInvalid`. Null, without a check, for a prepare that is unknown, used
   * or expired: `submit` refuses it under its locks. What is read here never changes once the prepare is stored.
   */
  private async signedPayment(
    walletAccountId: string,
    request: { prepareId: string; signedTx: string },
  ): Promise<Transaction | null> {
    const { manager } = this.dataSource;
    const [prepare] = (await manager.query(
      `SELECT p."unsigned_tx", p."leaf_script", p."control_block"
         FROM "waystone_prepare" p
        WHERE p."id" = $1 AND p."wallet_account_id" = $2 AND p."expires_at" > clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM "waystone_payment" pay WHERE pay."prepare_id" = p."id")`,
      [request.prepareId, walletAccountId],
    )) as { unsigned_tx: string; leaf_script: string; control_block: string }[];
    if (!prepare) {
      return null;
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
    // Every witness first by its form, then by its three signatures: the form is cheap and bounds the work.
    const witnesses = signed.witnesses as Bytes[][];
    if (!witnesses.every((witness) => isTripleWitness(witness, prepare.leaf_script, prepare.control_block))) {
      throw walletError(400, 'WaystoneWitnessInvalid');
    }
    const prevouts = (
      (await manager.query(
        `SELECT "amount_sats", "script_pubkey" FROM "waystone_prepare_input" WHERE "prepare_id" = $1
          ORDER BY "input_index"`,
        [request.prepareId],
      )) as { amount_sats: string; script_pubkey: string }[]
    ).map((row) => ({ amountSats: BigInt(row.amount_sats), scriptPubKey: fromHex(row.script_pubkey) }));
    const checks = witnesses.map((witness, index) => () => verifyP2mrInput(unsigned, index, prevouts, witness).valid);
    if (!(await this.signatures.everyValid(checks))) {
      throw walletError(400, 'WaystoneWitnessInvalid');
    }
    return unsigned;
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

  /** The live address when it is one of the current rules generation (README.md, "Rules generations"). */
  private usable(address: AddressRow | undefined): AddressRow | undefined {
    return address?.rules_version === WAYSTONE_RULES_VERSION ? address : undefined;
  }

  private async address(
    manager: Queryable,
    walletAccountId: string,
    forUpdate = false,
  ): Promise<AddressRow | undefined> {
    const [row] = (await manager.query(
      `SELECT "rules_version", "stable", "key_type", "address", "script_pubkey", "leaf_script", "control_block",
         "key_version" FROM "waystone_live_address" WHERE "wallet_account_id" = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [walletAccountId],
    )) as AddressRow[];
    return row;
  }

  /**
   * The node and, of the same statement (`NODE_STATE`), the UTXOs of a script (null: none), largest first, each with
   * whether a live prepare or an open payment holds it.
   */
  private async nodeAndUtxos(
    manager: Queryable,
    scriptPubKey: string | null,
  ): Promise<{ node: LiveNodeState; utxos: UtxoRow[] }> {
    // At least one row: without an output it has only the node, and without a node only nulls.
    const rows = (await manager.query(
      `SELECT n."node_status", n."node_height", n."node_fresh",
         u."txid", u."vout", u."amount_sats", u."height", u."coinbase",
         EXISTS (
           SELECT 1 FROM "waystone_prepare_input" i
             JOIN "waystone_prepare" p ON p."id" = i."prepare_id"
             LEFT JOIN "waystone_payment" pay ON pay."prepare_id" = p."id"
            WHERE i."txid" = u."txid" AND i."vout" = u."vout" AND p."rules_version" = u."rules_version"
              AND ((pay."id" IS NULL AND p."expires_at" > clock_timestamp()) OR pay."status" IN ('queued', 'confirmed'))
         ) AS "locked"
         FROM (SELECT 1) AS "one" LEFT JOIN (${NODE_STATE}) n ON true
         LEFT JOIN "waystone_utxo" u ON u."script_pubkey" = $3 AND u."rules_version" = $2
        ORDER BY u."amount_sats" DESC, u."txid", u."vout"`,
      [...NODE_PARAMS, scriptPubKey],
    )) as (NodeRow & (UtxoRow | { txid: null }))[];
    return { node: nodeOf(rows[0]), utxos: rows.filter((row): row is NodeRow & UtxoRow => row.txid !== null) };
  }

  /**
   * What is left of the faucet budgets in the last hour, and when the next request is possible when nothing is. It is
   * the state of this answer: the budget of all accounts also falls with a request of another account, which sends this
   * one no event, so `requestFaucet` judges it again (429 `WaystoneFaucetLimited`). Isolated mode only.
   */
  private async faucetWindow(manager: Queryable, walletAccountId: string): Promise<FaucetWindow> {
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
