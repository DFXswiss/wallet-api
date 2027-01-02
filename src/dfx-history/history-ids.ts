import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { WalletFeatures } from '../config/wallet-features';
import { historyEntries } from './history-source';

/** An opaque history id: `h-` and 16 random bytes in base64url (README.md, "History ids"). */
export const OPAQUE_HISTORY_ID = /^h-[A-Za-z0-9_-]{22}$/;

/** Rounds of drawing new ids for the keys that still have none (a drawn id that another key holds is drawn again). */
export const HISTORY_ID_ATTEMPTS = 3;

/** A new opaque history id: random, never derived from the entry, its txid, or any other public value. */
export function newHistoryId(): string {
  return `h-${randomBytes(16).toString('base64url')}`;
}

/**
 * The internal key of the entry of a chain transaction: the id the sync service gives it while it is an entry of its
 * own (src/sync/dfx/history-matcher.ts). The Bitcoin routes name a transaction by it as well, before the sync service
 * matched it and after it became part of a DFX entry.
 */
export function chainEntryKey(networkId: string, txid: string): string {
  return `c-${networkId}-${txid}`;
}

/** A row of an answer that names a chain transaction, with its opaque history id once the feature is on. */
export type WithHistoryId<T> = T & { historyId?: string };

/**
 * The opaque ids of the merged history (feature `opaqueHistoryIds`, README.md "History ids"), in `wallet_history_id`
 * of this service's database only: per account and internal key one random id, added the first time a route answers the
 * key and never changed, so an entry keeps its id across reads, and two accounts never share one. Every method reads or
 * writes only while the feature is on; while it is off nothing is read or written.
 */
@Injectable()
export class HistoryIds {
  /** Draws a new id; a test replaces it to force a collision. */
  protected draw: () => string = newHistoryId;

  constructor(
    @Inject(DataSource) private readonly db: DataSource,
    private readonly features: WalletFeatures,
  ) {}

  get enabled(): boolean {
    return this.features.isEnabled('opaqueHistoryIds');
  }

  /** The opaque id of every key, adding a random one for each key that has none yet. */
  async ids(walletAccountId: string, keys: readonly string[]): Promise<Map<string, string>> {
    const wanted = [...new Set(keys)];
    const ids = await this.read(walletAccountId, wanted);
    for (let attempt = 0; attempt < HISTORY_ID_ATTEMPTS && ids.size < wanted.length; attempt += 1) {
      const missing = wanted.filter((key) => !ids.has(key)).sort();
      // A key another request added meanwhile, or an id another key holds, is skipped; the read below tells which. The
      // rows go in in key order, whatever order the route names its keys in, so two concurrent first reads of the same
      // keys never wait for each other's rows in opposite orders (a deadlock).
      await this.db.query(
        `INSERT INTO "wallet_history_id" ("wallet_account_id", "entry_key", "id")
         SELECT $1, "key", "id" FROM unnest($2::text[], $3::text[]) AS "drawn" ("key", "id") ORDER BY "key"
         ON CONFLICT DO NOTHING`,
        [walletAccountId, missing, missing.map(() => this.draw())],
      );
      for (const [key, id] of await this.read(walletAccountId, missing)) {
        ids.set(key, id);
      }
    }
    if (ids.size < wanted.length) {
      throw new Error('No free history id after repeated draws');
    }
    return ids;
  }

  /** The internal key of an opaque id of the account; undefined for any other text and for another account's id. */
  async key(walletAccountId: string, id: string): Promise<string | undefined> {
    if (!OPAQUE_HISTORY_ID.test(id)) {
      return undefined;
    }
    const [row]: { entry_key: string }[] = await this.db.query(
      `SELECT "entry_key" FROM "wallet_history_id" WHERE "wallet_account_id" = $1 AND "id" = $2`,
      [walletAccountId, id],
    );
    return row?.entry_key;
  }

  /**
   * The id among the stored entries ({@link historyEntries}) of the entry an opaque id of the account names, or
   * undefined for an unknown id. A chain transaction that is part of a DFX entry (or of an entry of the fiat balance)
   * has no entry of its own: its id names the entry that holds it. So does the id of a payment of the Spark wallet that
   * became part of a swap (`joined`, only while the feature `dfxSwap` is on: without it every payment has its own entry).
   * A known id without an entry (a transaction the sync service has not matched yet) answers its key, which no entry has.
   */
  async entryId(walletAccountId: string, id: string): Promise<string | undefined> {
    const key = await this.key(walletAccountId, id);
    if (key?.startsWith('s-') && this.features.isEnabled('dfxSwap')) {
      const [swap]: { id: string }[] = await this.db.query(
        `SELECT "id" FROM "wallet_history_swap_entry" WHERE "wallet_account_id" = $1 AND $2 = ANY("joined")
         ORDER BY "time" DESC, "id" DESC LIMIT 1`,
        [walletAccountId, key],
      );
      return swap?.id ?? key;
    }
    const chain = key === undefined ? null : /^c-([A-Za-z0-9_]+)-([A-Za-z0-9_-]+)$/.exec(key);
    if (!chain) {
      return key;
    }
    const [row]: { id: string }[] = await this.db.query(
      `SELECT "id" FROM ${historyEntries(this.features.isEnabled('dfxSwap'))} "history"
       WHERE "wallet_account_id" = $1 AND ("id" = $2 OR "entry" -> 'chainTxIds' @> $3::jsonb)
       ORDER BY ("id" = $2) DESC, "time" DESC, "id" DESC LIMIT 1`,
      [walletAccountId, key, JSON.stringify([{ networkId: chain[1], txId: chain[2] }])],
    );
    return row?.id ?? key;
  }

  /**
   * Adds `historyId` to every row of the groups, each a chain transaction of `networkId` named by its `txid`, while the
   * feature is on; answers the groups unchanged while it is off.
   */
  async withChainIds<T extends { txid: string }>(
    walletAccountId: string,
    networkId: string,
    groups: readonly (readonly T[])[],
  ): Promise<WithHistoryId<T>[][]> {
    if (!this.enabled) {
      return groups.map((rows) => [...rows]);
    }
    const ids = await this.ids(
      walletAccountId,
      groups.flatMap((rows) => rows.map((row) => chainEntryKey(networkId, row.txid))),
    );
    return groups.map((rows) =>
      rows.map((row) => ({ ...row, historyId: ids.get(chainEntryKey(networkId, row.txid)) as string })),
    );
  }

  /**
   * The answer of an account route (`POST /v1/wallet/bitcoin/:blockchain/account`, and each wallet of the Ultra
   * account route) with `historyId` on every history row, every submitted outgoing payment, and the unresolved payment,
   * while the feature is on; unchanged while it is off. A payment that is only prepared may never be a transaction, so it
   * gets no id.
   */
  async withAccountIds<
    A extends {
      history: { txid: string }[];
      outgoing: { txid: string; status?: string }[];
      unresolvedPayment: { txid: string } | null;
    },
  >(walletAccountId: string, networkId: string, answer: A): Promise<A> {
    if (!this.enabled) {
      return answer;
    }
    const submitted = answer.outgoing.filter((row) => row.status !== 'prepared');
    const unresolved = answer.unresolvedPayment ? [answer.unresolvedPayment] : [];
    const [history, named, [unresolvedPayment = null]] = await this.withChainIds(walletAccountId, networkId, [
      answer.history,
      submitted,
      unresolved,
    ]);
    const outgoing = answer.outgoing.map((row) => named[submitted.indexOf(row)] ?? row);
    return { ...answer, history, outgoing, unresolvedPayment };
  }

  private async read(walletAccountId: string, keys: readonly string[]): Promise<Map<string, string>> {
    if (keys.length === 0) {
      return new Map();
    }
    const rows: { entry_key: string; id: string }[] = await this.db.query(
      `SELECT "entry_key", "id" FROM "wallet_history_id" WHERE "wallet_account_id" = $1 AND "entry_key" = ANY($2::text[])`,
      [walletAccountId, keys],
    );
    return new Map(rows.map((row) => [row.entry_key, row.id]));
  }
}
