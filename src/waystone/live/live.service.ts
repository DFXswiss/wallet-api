import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { walletError } from '../../common/wallet-error';
import { Bytes, fromHex, toHex } from '../p2mr';
import { Transaction, parseTransaction, serializeTransaction } from '../p2mr-transaction';
import type { WaystoneMode } from './live-config';
import { LiveKeyType, isLiveKey, isLiveKeyType, liveOutput, p2mrScriptOfAddress, txidOf } from './live-keys';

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
/** Confirmations a coinbase output needs before it can be spent (consensus). */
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

export type LiveAddressAnswer = { address: string; scriptPubKey: string; keyType: LiveKeyType };

export type LiveAccountAnswer = {
  address: string | null;
  keyType: LiveKeyType | null;
  balanceSats: number;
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
    blockHash: string | null;
    height: number | null;
    reason: string | null;
    createdAt: string;
  }[];
  node: LiveNodeState;
  explorerUrl: string | null;
  /** `isolated` (the harness node) or `shared` (the shared DEV network: no faucet). */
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

/**
 * The live regtest path of the Waystone experiment on the side of wallet-api (README.md, "Live regtest path"): it
 * reads and writes only the database of this service. The sync service pays the faucet requests, mines the payments on
 * the patched regtest node and writes the UTXOs and the state of the node (src/sync/waystone/).
 */
@Injectable()
export class WaystoneLiveService {
  constructor(private readonly dataSource: DataSource) {}

  /** The node as the sync service last saw it; unavailable without a check within the last minute. */
  async nodeState(manager: EntityManager = this.dataSource.manager): Promise<LiveNodeState> {
    const [row] = (await manager.query(
      `SELECT "status", "height", "checked_at" > now() - make_interval(secs => $1) AS "fresh"
         FROM "waystone_node_state" WHERE "id" = 1`,
      [NODE_STATE_MAX_AGE_SECONDS],
    )) as { status: 'ok' | 'unavailable'; height: number | null; fresh: boolean }[];
    return row?.status === 'ok' && row.fresh
      ? { status: 'ok', height: row.height }
      : { status: 'unavailable', height: row?.height ?? null };
  }

  /** Stores the one live address of the account after recomputing it from the key (replaces an earlier one). */
  async registerAddress(
    walletAccountId: string,
    request: { keyType: string; publicKey: string; address: string },
  ): Promise<LiveAddressAnswer> {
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
    const scriptPubKey = toHex(output.scriptPubKey);
    await this.dataSource.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT ("wallet_account_id") DO UPDATE SET "key_type" = $2, "public_key" = $3, "address" = $4,
         "script_pubkey" = $5, "leaf_script" = $6, "control_block" = $7, "key_version" = $8, "updated_at" = now()`,
      [
        walletAccountId,
        request.keyType,
        request.publicKey,
        output.address,
        scriptPubKey,
        toHex(output.leafScript),
        toHex(output.controlBlock),
        output.flag,
      ],
    );
    return { address: output.address, scriptPubKey, keyType: request.keyType };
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

  /** The live account from the database: address, UTXOs, faucet, payments, and the node. */
  async account(
    walletAccountId: string,
    explorerUrl: string | null,
    mode: WaystoneMode = 'isolated',
  ): Promise<LiveAccountAnswer> {
    const manager = this.dataSource.manager;
    const node = await this.nodeState(manager);
    const address = await this.address(manager, walletAccountId);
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
      `SELECT "id", "txid", "status", "block_hash", "height", "reason", "created_at" FROM "waystone_payment"
        WHERE "wallet_account_id" = $1 ORDER BY "created_at" DESC, "id" LIMIT $2`,
      [walletAccountId, LIVE_LIST_LIMIT],
    )) as {
      id: string;
      txid: string;
      status: never;
      block_hash: string | null;
      height: number | null;
      reason: string | null;
      created_at: Date;
    }[];
    return {
      address: address?.address ?? null,
      keyType: address?.key_type ?? null,
      balanceSats: utxos.reduce((sum, utxo) => sum + Number(utxo.amount_sats), 0),
      utxos: utxos.map((utxo) => ({
        txid: utxo.txid,
        vout: utxo.vout,
        amountSats: Number(utxo.amount_sats),
        height: utxo.height,
        confirmations: node.height === null ? 0 : Math.max(0, node.height - utxo.height + 1),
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
        blockHash: row.block_hash,
        height: row.height,
        reason: row.reason,
        createdAt: row.created_at.toISOString(),
      })),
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
      const address = await this.address(manager, walletAccountId, true);
      if (!address) {
        throw walletError(409, 'WaystoneAddressMissing');
      }
      const node = await this.nodeState(manager);
      const tip = node.height ?? 0;
      const spendable = (await this.utxos(manager, address.script_pubkey)).filter(
        (utxo) => !utxo.coinbase || tip - utxo.height + 1 >= COINBASE_MATURITY,
      );
      const need = amount + LIVE_FEE_SATS;
      const chosen: UtxoRow[] = [];
      let total = 0;
      for (const utxo of spendable.filter((entry) => !entry.locked)) {
        if (total >= need || chosen.length === MAX_LIVE_INPUTS) {
          break;
        }
        chosen.push(utxo);
        total += Number(utxo.amount_sats);
      }
      if (total < need) {
        const all = spendable.reduce((sum, utxo) => sum + Number(utxo.amount_sats), 0);
        throw all >= need && spendable.some((utxo) => utxo.locked)
          ? walletError(409, 'WaystoneUtxoLocked')
          : walletError(422, 'WaystoneInsufficientFunds');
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
           "amount_sats", "fee_sats", "change_sats", "expires_at")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp() + make_interval(secs => $9)) RETURNING "expires_at"`,
        [
          prepareId,
          walletAccountId,
          unsignedTx,
          address.leaf_script,
          address.control_block,
          amount,
          LIVE_FEE_SATS,
          changeSats,
          PREPARE_TTL_SECONDS,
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
        feeSats: LIVE_FEE_SATS,
        changeSats,
        expiresAt: expiresAt.toISOString(),
      };
    });
  }

  /**
   * Queues the signed payment of a prepare for the sync service, once: its transaction without witnesses must be the
   * prepared one, and each witness exactly [signature, leaf script, control block] of the prepared leaf. Whether the
   * signatures are valid is judged by the node.
   */
  async submit(
    walletAccountId: string,
    request: { prepareId: string; signedTx: string },
  ): Promise<{ paymentId: string; txid: string; status: 'queued' }> {
    if (!UUID.test(request.prepareId)) {
      throw walletError(404, 'WaystonePrepareNotFound');
    }
    return this.dataSource.transaction(async (manager) => {
      // The lock of the account's prepares (`prepare` takes the same row): a submit and a prepare of the account never
      // overlap, so a prepare at the expiry either sees the payment or the submit sees the expiry. The expiry is judged
      // with the time after the lock, not the start of the transaction.
      await this.address(manager, walletAccountId, true);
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
      const witnessesValid = (signed.witnesses as Bytes[][]).every(
        (witness) =>
          witness.length === 3 &&
          witness[0].length > 0 &&
          witness[0].length <= MAX_LIVE_SIGNATURE_BYTES &&
          toHex(witness[1]) === toHex(leaf) &&
          toHex(witness[2]) === toHex(control),
      );
      if (!witnessesValid) {
        throw walletError(400, 'WaystoneWitnessInvalid');
      }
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

  private async address(
    manager: EntityManager,
    walletAccountId: string,
    forUpdate = false,
  ): Promise<AddressRow | undefined> {
    const [row] = (await manager.query(
      `SELECT "key_type", "address", "script_pubkey", "leaf_script", "control_block", "key_version"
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
