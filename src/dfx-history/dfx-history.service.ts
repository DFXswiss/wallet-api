import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { KeyObject } from 'node:crypto';
import { walletError } from '../common/wallet-error';
import { WalletNetworks } from '../config/wallet-networks';
import { DFX_CREDENTIAL_PATTERN, credentialKeyId, parseX25519PublicKey, sealCredential } from './credential-seal';
import { DfxHistoryStore, HistoryCursor, LinkView } from './dfx-history.store';
import type { HistoryEntry, HistoryEntryDetail } from './history-entry';
import { HistoryIds } from './history-ids';

export const HISTORY_PAGE_DEFAULT = 50;
export const HISTORY_PAGE_MAX = 100;
const ENTRY_ID = /^[a-z]-[A-Za-z0-9_-]{1,200}$/;
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export type HistoryPage = { entries: HistoryEntry[]; nextCursor: string | null; matchedAt: string | null };

/** The opaque cursor of the next page: the time and id of the last entry of a page, base64url JSON. */
export function encodeCursor(entry: Pick<HistoryEntry, 'time' | 'id'>): string {
  return Buffer.from(JSON.stringify({ t: entry.time, i: entry.id })).toString('base64url');
}

export function decodeCursor(cursor: string): HistoryCursor | undefined {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { t?: unknown; i?: unknown };
    if (
      typeof value.t === 'string' &&
      CURSOR_TIME.test(value.t) &&
      typeof value.i === 'string' &&
      ENTRY_ID.test(value.i)
    ) {
      return { time: value.t, id: value.i };
    }
  } catch {
    // malformed below
  }
  return undefined;
}

/** The query value of `limit`: absent is the default, else an integer of 1 to {@link HISTORY_PAGE_MAX}. */
export function parseLimit(raw: unknown): number | undefined {
  if (raw === undefined) {
    return HISTORY_PAGE_DEFAULT;
  }
  const value = typeof raw === 'string' && /^[0-9]{1,3}$/.test(raw) ? Number(raw) : NaN;
  return value >= 1 && value <= HISTORY_PAGE_MAX ? value : undefined;
}

/**
 * The DFX account link and the merged history (README.md, "DFX history"). Everything is read from and written to the
 * database of this service; the sync service reads the DFX API with the stored credential and computes the history.
 */
@Injectable()
export class DfxHistoryService {
  private readonly recipient: KeyObject | undefined;
  private readonly keyId: string | undefined;

  constructor(
    private readonly store: DfxHistoryStore,
    config: ConfigService,
    // Provided by the module (HistoryIdModule); a service built without it answers the ids of the sync service.
    @Optional() private readonly historyIds?: HistoryIds,
    // Provided by WalletConfigModule; a service built without it answers every entry.
    @Optional() private readonly networks?: WalletNetworks,
  ) {
    const encoded = config.get<string>('WALLET_DFX_CREDENTIAL_PUBLIC_KEY')?.trim();
    this.recipient = encoded ? parseX25519PublicKey(encoded, 'WALLET_DFX_CREDENTIAL_PUBLIC_KEY') : undefined;
    this.keyId = this.recipient && credentialKeyId(this.recipient);
  }

  link(walletAccountId: string): Promise<LinkView> {
    return this.store.link(walletAccountId);
  }

  /**
   * Stores the history credential the DFX API issued to the user, sealed to the sync service's key: 400
   * `DfxCredentialInvalid` for anything that is not such a credential, 409 `DfxLinkActive` while a link is active or
   * being revoked (unlink first), 503 `DfxLinkNotConfigured` without the sync service's key.
   */
  async saveLink(walletAccountId: string, credential: unknown): Promise<LinkView> {
    if (typeof credential !== 'string' || !DFX_CREDENTIAL_PATTERN.test(credential)) {
      throw walletError(400, 'DfxCredentialInvalid');
    }
    if (!this.recipient || !this.keyId) {
      throw walletError(503, 'DfxLinkNotConfigured');
    }
    const sealed = sealCredential(credential, walletAccountId, this.recipient);
    const saved = await this.store.saveLink(walletAccountId, sealed, this.keyId);
    if (!saved) {
      throw walletError(409, 'DfxLinkActive');
    }
    return saved;
  }

  async unlink(walletAccountId: string): Promise<void> {
    await this.store.unlink(walletAccountId);
  }

  /** The opaque ids, while the feature `opaqueHistoryIds` is on; undefined while it is off. */
  private get opaque(): HistoryIds | undefined {
    return this.historyIds?.enabled ? this.historyIds : undefined;
  }

  /**
   * One page of the history. While `opaqueHistoryIds` is on, every entry carries its opaque id, and the cursor names
   * the last entry by it as well, so no part of the answer carries the id of the sync service.
   */
  async page(walletAccountId: string, rawLimit: unknown, rawCursor: unknown): Promise<HistoryPage> {
    const limit = parseLimit(rawLimit);
    if (limit === undefined) {
      throw walletError(400, 'HistoryLimitInvalid');
    }
    const opaque = this.opaque;
    let cursor: HistoryCursor | null = null;
    if (rawCursor !== undefined) {
      const decoded = typeof rawCursor === 'string' ? decodeCursor(rawCursor) : undefined;
      const id = decoded && opaque ? await opaque.key(walletAccountId, decoded.id) : decoded?.id;
      if (!decoded || id === undefined) {
        throw walletError(400, 'HistoryCursorInvalid');
      }
      cursor = { time: decoded.time, id };
    }
    const { entries, matchedAt } = await this.store.page(walletAccountId, cursor, limit + 1);
    let page = entries.slice(0, limit);
    if (opaque) {
      const ids = await opaque.ids(
        walletAccountId,
        page.map((entry) => entry.id),
      );
      page = page.map((entry) => ({ ...entry, id: ids.get(entry.id) as string }));
    }
    // The cursor names the last entry read, also when it is left out below, so the next page goes on after it.
    return {
      entries: page.filter((entry) => this.answered(entry)),
      nextCursor: entries.length > limit ? encodeCursor(page[page.length - 1]) : null,
      matchedAt,
    };
  }

  /**
   * Whether an entry is answered: not when it has chain transactions and every one of them is on a network of the
   * wallet that is not effective (README.md, "Wallet networks"). An entry without a chain transaction (a business
   * transaction still open, a movement of the fiat balance) belongs to no network and stays.
   */
  private answered(entry: Pick<HistoryEntry, 'chainTxIds'>): boolean {
    if (!this.networks || entry.chainTxIds.length === 0) {
      return true;
    }
    return entry.chainTxIds.some((tx) => this.networks?.answers(tx.networkId));
  }

  /**
   * The entry and its detail. While `opaqueHistoryIds` is on, only an opaque id of the account names an entry (the
   * id of the sync service answers 404 like an unknown one), and the entry carries its opaque id.
   */
  async entry(walletAccountId: string, id: string): Promise<HistoryEntryDetail> {
    const opaque = this.opaque;
    const entryId = opaque ? await opaque.entryId(walletAccountId, id) : ENTRY_ID.test(id) ? id : undefined;
    const entry = entryId === undefined ? undefined : await this.store.entry(walletAccountId, entryId);
    if (!entry) {
      throw walletError(404, 'HistoryEntryNotFound');
    }
    if (!this.answered(entry)) {
      throw walletError(403, 'WalletNetworkDisabled');
    }
    if (!opaque) {
      return entry;
    }
    const ids = await opaque.ids(walletAccountId, [entry.id]);
    return { ...entry, id: ids.get(entry.id) as string };
  }
}
