import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../../database/read-snapshot';

/** `btc_chain_tip`: the tip of the Electrum index and the height of its node. */
export type TipRow = { height: number; hash: string; nodeHeight: number | null; syncedAt: Date };

export type FeeRow = { estimates: Record<string, number>; syncedAt: Date };

export type AddressRow = {
  address: string;
  status: 'pending' | 'synced' | 'error';
  syncedAt: Date | null;
  syncedTipHeight: number | null;
  confirmedBalance: number;
  unconfirmedBalance: number;
  txCount: number;
};

export type UtxoRow = { txid: string; vout: number; address: string; value: number; blockHeight: number | null };

/** One row per address and transaction, with the transaction's columns. */
export type HistoryRow = {
  txid: string;
  address: string;
  received: number;
  sent: number;
  blockHeight: number | null;
  blockTime: Date | null;
  fee: number | null;
  rawHex: string;
};

export type DescriptorRegistration = { id: string; walletAccountId: string | null; scannedAt: Date | null };

const number = (value: unknown): number => Number(value);
const nullableNumber = (value: unknown): number | null => (value === null ? null : Number(value));

/** The wallet's net change through one confirmed transaction; `time` is its block time, null while it is unknown. */
export type ConfirmedNetRow = { txid: string; time: number | null; net: number };

/**
 * The reads (and the request writes) of the Bitcoin routes on the tables the sync service fills
 * (docs/sync-migration-plan.md, 2.3). It reaches nothing but the database of wallet-api. Built on the DataSource for
 * the routes, or on the query runner of a read snapshot (`readSnapshot`).
 */
@Injectable()
export class ChainStore {
  constructor(@Inject(DataSource) private readonly db: Queryable) {}

  async tip(blockchain: string): Promise<TipRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "height", "hash", "node_height", "synced_at" FROM "btc_chain_tip" WHERE "blockchain" = $1`,
      [blockchain],
    );
    return row
      ? { height: row.height, hash: row.hash, nodeHeight: row.node_height, syncedAt: row.synced_at }
      : undefined;
  }

  async fees(blockchain: string): Promise<FeeRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "estimates", "synced_at" FROM "btc_fee_estimate" WHERE "blockchain" = $1`,
      [blockchain],
    );
    return row ? { estimates: row.estimates, syncedAt: row.synced_at } : undefined;
  }

  /**
   * Asks the sync service to watch the addresses: a new one is added as `pending` for the wallet account; a known one is
   * marked requested again. The only write of the account route.
   */
  async requestAddresses(blockchain: string, walletAccountId: string, addresses: readonly string[]): Promise<void> {
    await this.db.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "last_requested_at")
       SELECT $1, address, $2, now() FROM unnest($3::text[]) AS address
       ON CONFLICT ("blockchain", "address") DO UPDATE SET "last_requested_at" = now()`,
      [blockchain, walletAccountId, addresses],
    );
  }

  /** The addresses of the wallet account's registered descriptors, in derivation order. */
  async descriptorAddresses(blockchain: string, walletAccountId: string): Promise<string[]> {
    const rows = await this.db.query(
      `SELECT w."address" FROM "btc_watched_address" w
       JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
       WHERE d."blockchain" = $1 AND d."wallet_account_id" = $2
       ORDER BY w."chain", w."derivation_index"`,
      [blockchain, walletAccountId],
    );
    return rows.map((row: { address: string }) => row.address);
  }

  async countDescriptors(blockchain: string, walletAccountId: string): Promise<number> {
    const [row] = await this.db.query(
      `SELECT count(*) AS "count" FROM "btc_wallet_descriptor" WHERE "blockchain" = $1 AND "wallet_account_id" = $2`,
      [blockchain, walletAccountId],
    );
    return number(row.count);
  }

  async addresses(blockchain: string, addresses: readonly string[]): Promise<AddressRow[]> {
    const rows = await this.db.query(
      `SELECT w."address", w."status", w."synced_at", w."synced_tip_height", w."confirmed_balance",
         w."unconfirmed_balance",
         (SELECT count(*) FROM "btc_address_transaction" a
          WHERE a."blockchain" = w."blockchain" AND a."address" = w."address") AS "tx_count"
       FROM "btc_watched_address" w WHERE w."blockchain" = $1 AND w."address" = ANY($2::text[])`,
      [blockchain, addresses],
    );
    return rows.map((row: Record<string, unknown>) => ({
      address: row.address as string,
      status: row.status as AddressRow['status'],
      syncedAt: row.synced_at as Date | null,
      syncedTipHeight: row.synced_tip_height as number | null,
      confirmedBalance: number(row.confirmed_balance),
      unconfirmedBalance: number(row.unconfirmed_balance),
      txCount: number(row.tx_count),
    }));
  }

  /**
   * Unspent outputs. An output a mempool transaction spends already is left out, and so is an input of a queued or
   * broadcast outgoing transaction (step 6) until the chain sync shows its spend: it is reserved and cannot be spent.
   */
  async utxos(blockchain: string, addresses: readonly string[]): Promise<UtxoRow[]> {
    const rows = await this.db.query(
      `SELECT u."txid", u."vout", u."address", u."value", u."block_height" FROM "btc_utxo" u
       WHERE u."blockchain" = $1 AND u."address" = ANY($2::text[]) AND u."spent_by_txid" IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM "btc_outgoing_transaction" o, jsonb_array_elements(o."inputs") i
           WHERE o."blockchain" = u."blockchain" AND o."status" IN ('queued', 'broadcast')
             AND i->>'txid' = u."txid" AND (i->>'vout')::int = u."vout")`,
      [blockchain, addresses],
    );
    return rows.map((row: Record<string, unknown>) => ({
      txid: row.txid as string,
      vout: row.vout as number,
      address: row.address as string,
      value: number(row.value),
      blockHeight: row.block_height as number | null,
    }));
  }

  async history(blockchain: string, addresses: readonly string[]): Promise<HistoryRow[]> {
    const rows = await this.db.query(
      `SELECT a."txid", a."address", a."received", a."sent", t."block_height", t."block_time", t."fee", t."raw_hex"
       FROM "btc_address_transaction" a
       JOIN "btc_transaction" t ON t."blockchain" = a."blockchain" AND t."txid" = a."txid"
       WHERE a."blockchain" = $1 AND a."address" = ANY($2::text[])`,
      [blockchain, addresses],
    );
    return rows.map((row: Record<string, unknown>) => ({
      txid: row.txid as string,
      address: row.address as string,
      received: number(row.received),
      sent: number(row.sent),
      blockHeight: row.block_height as number | null,
      blockTime: row.block_time as Date | null,
      fee: nullableNumber(row.fee),
      rawHex: row.raw_hex as string,
    }));
  }

  /**
   * The net change of the given addresses together per confirmed transaction: a transaction between two of them counts
   * once, with the fee as its change.
   */
  async confirmedNets(blockchain: string, addresses: readonly string[]): Promise<ConfirmedNetRow[]> {
    const rows = await this.db.query(
      `SELECT "txid", sum("received" - "sent") AS "net", min(extract(epoch FROM "block_time"))::bigint AS "time"
       FROM "btc_address_transaction"
       WHERE "blockchain" = $1 AND "address" = ANY($2::text[]) AND "block_height" IS NOT NULL
       GROUP BY "txid"`,
      [blockchain, addresses],
    );
    return rows.map((row: Record<string, unknown>) => ({
      txid: row.txid as string,
      time: nullableNumber(row.time),
      net: number(row.net),
    }));
  }

  /**
   * Registers a descriptor for the wallet account; the sync service derives its addresses. A descriptor that is
   * registered already answers its row (`walletAccountId` tells whose it is).
   */
  async registerDescriptor(
    blockchain: string,
    walletAccountId: string,
    descriptor: string,
  ): Promise<DescriptorRegistration> {
    await this.db.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor") VALUES ($1, $2, $3)
       ON CONFLICT ("blockchain", "descriptor") DO NOTHING`,
      [blockchain, walletAccountId, descriptor],
    );
    return (await this.findDescriptor(blockchain, descriptor)) as DescriptorRegistration;
  }

  async findDescriptor(blockchain: string, descriptor: string): Promise<DescriptorRegistration | undefined> {
    const [row] = await this.db.query(
      `SELECT "id", "wallet_account_id", "scanned_at" FROM "btc_wallet_descriptor"
       WHERE "blockchain" = $1 AND "descriptor" = $2`,
      [blockchain, descriptor],
    );
    return row ? { id: row.id, walletAccountId: row.wallet_account_id, scannedAt: row.scanned_at } : undefined;
  }
}
