import { Injectable } from '@nestjs/common';
import { FIAT_CURRENCIES, FIAT_STALE_AFTER_MS, FiatState, formatCents, toCents } from './fiat-model';
import { FiatAccountRows, FiatStore } from './fiat.store';

export type FiatBalanceAnswer = {
  currency: string;
  available: string;
  reserved: string;
  pending: string;
  /** `available + reserved`: what the balance is worth; `pending` is not part of it. */
  total: string;
  state: Extract<FiatState, 'ok' | 'stale'>;
  syncedAt: string;
};

export type FiatAnswer = { syncedAt: string | null; state: FiatState; balances: FiatBalanceAnswer[] };

const freshness = (syncedAt: Date, now: number): 'ok' | 'stale' =>
  now - syncedAt.getTime() <= FIAT_STALE_AFTER_MS ? 'ok' : 'stale';

/** Cents of a stored `numeric(20, 2)`; the column holds nothing else. */
const centsOf = (value: string): bigint => toCents(value) as bigint;

/**
 * `GET /v1/wallet/fiat` from the database only (docs/architecture-rule.md): the EUR and CHF balances that the sync
 * service read from the DFX API with the credential of the account's DFX link, with their age. Without an `active` DFX
 * link (none, or one that is `revoking`, `refused`, or `revoked`) the state is `notLinked`, before the first sync
 * `notSynced`, both without balances; afterwards `ok`, or `stale` once the last sync is older than five minutes, with
 * the last synced amounts.
 */
@Injectable()
export class FiatService {
  constructor(private readonly store: FiatStore) {}

  async balances(walletAccountId: string, now: number = Date.now()): Promise<FiatAnswer> {
    return answer(await this.store.account(walletAccountId), now);
  }
}

export function answer(rows: FiatAccountRows, now: number): FiatAnswer {
  if (rows.link === null || rows.link.state !== 'active') {
    return { syncedAt: null, state: 'notLinked', balances: [] };
  }
  const syncedAt = rows.link.syncedAt;
  if (syncedAt === null) {
    return { syncedAt: null, state: 'notSynced', balances: [] };
  }
  const balances = FIAT_CURRENCIES.flatMap((currency): FiatBalanceAnswer[] => {
    const row = rows.balances.find((balance) => balance.currency === currency);
    if (!row) {
      return [];
    }
    const total = centsOf(row.available) + centsOf(row.reserved);
    return [
      {
        currency,
        available: formatCents(centsOf(row.available)),
        reserved: formatCents(centsOf(row.reserved)),
        pending: formatCents(centsOf(row.pending)),
        total: formatCents(total),
        state: freshness(row.syncedAt, now),
        syncedAt: row.syncedAt.toISOString(),
      },
    ];
  });
  return { syncedAt: syncedAt.toISOString(), state: freshness(syncedAt, now), balances };
}
