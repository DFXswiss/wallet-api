import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { WalletEnvironment, parseEnvironment } from '../config/environment';
import { readSnapshot } from '../database/read-snapshot';
import { checksumAddress } from './evm-address';
import { EvmAddressRequests } from './evm-address-requests';
import type { EvmAccount, EvmTransactionPage } from './evm-api.types';
import { EVM_NETWORKS, EvmNetworkId, evmChainId } from './evm-networks';
import { EvmPayments } from './evm-payments';
import { EvmMovementPosition, EvmReadStore } from './evm-read.store';

export const EVM_PAGE_DEFAULT = 50;

const YEAR = /^(?!0000)[0-9]{4}-/;

/** The opaque cursor of the next page: time and id of the last entry of a page, base64url JSON. */
export function encodeEvmCursor({ time, id }: EvmMovementPosition): string {
  return Buffer.from(JSON.stringify({ t: time, i: id })).toString('base64url');
}

/** The position a cursor names; null for a text that is no cursor. */
export function decodeEvmCursor(cursor: string): EvmMovementPosition | null {
  try {
    const { t, i } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { t?: unknown; i?: unknown };
    // Only a time that exists, written as the service writes it, and an id without anything a database refuses. The year
    // 0000 is a time for JavaScript and none for the database, as are the years of six digits with a sign.
    if (
      typeof t === 'string' &&
      YEAR.test(t) &&
      new Date(t).toISOString() === t &&
      typeof i === 'string' &&
      /^[!-~]{1,256}$/.test(i)
    ) {
      return { time: t, id: i };
    }
  } catch {
    // No JSON, or no time.
  }
  return null;
}

/** The account and history routes of an EVM network, from what the sync service stored. */
@Injectable()
export class EvmAccountService {
  private readonly environment: WalletEnvironment;

  constructor(
    private readonly store: EvmReadStore,
    private readonly requests: EvmAddressRequests,
    private readonly payments: EvmPayments,
    @Inject(DataSource) private readonly dataSource: DataSource,
    config: ConfigService,
  ) {
    this.environment = parseEnvironment(config.get('ENVIRONMENT'));
  }

  /**
   * The address and its balances as they are stored. With `refresh` the read is the user's reload: it first writes the
   * request of the address and wakes the sync service with a `NOTIFY` for a comparison with the newest block, read after
   * this moment (docs/evm-foundation.md, section 7). The answer says `refreshing` until that has ended, which reaches the
   * open app as the live event `chain`.
   */
  async account(walletAccountId: string, network: EvmNetworkId, refresh: boolean): Promise<EvmAccount> {
    if (refresh) {
      await this.requests.reloaded(walletAccountId);
    }
    // One snapshot: a block or a reorg stored between two reads would show a payment beside the balance without it.
    return readSnapshot(this.dataSource, async (db) => {
      const stored = await this.store.account(walletAccountId, network, db);
      if (stored === null) {
        throw walletError(409, 'AddressNotRegistered');
      }
      return {
        network,
        address: checksumAddress(stored.address),
        chainId: Number(evmChainId(EVM_NETWORKS[network], this.environment)),
        syncedAt: stored.syncedAt?.toISOString() ?? null,
        complete: stored.complete,
        refreshing: stored.refreshing,
        balances: stored.balances,
        outgoing: await this.payments.outgoing(walletAccountId, network, db),
        // Over all payments: `outgoing` has the newest only.
        unresolved: await this.payments.unresolved(walletAccountId, network, db),
      };
    });
  }

  /** One page of the history, newest first. */
  async transactions(
    walletAccountId: string,
    network: EvmNetworkId,
    query: { limit?: number; cursor?: string; assetId?: string },
  ): Promise<EvmTransactionPage> {
    const { limit = EVM_PAGE_DEFAULT, cursor, assetId = null } = query;
    if (assetId !== null && !assetId.startsWith(`${network}:`)) {
      throw new BadRequestException(['assetId must be an asset of the network']);
    }
    const after = cursor === undefined ? null : decodeEvmCursor(cursor);
    if (cursor !== undefined && after === null) {
      throw new BadRequestException(['cursor must be the nextCursor of an earlier page']);
    }
    const state = await this.store.history(walletAccountId, network, { after, assetId, limit: limit + 1 });
    if (state === null) {
      throw walletError(409, 'AddressNotRegistered');
    }
    const rows = state.movements;
    const entries = rows.slice(0, limit).map(({ counterparty, time, ...row }) => ({
      ...row,
      counterparty: counterparty === null ? null : checksumAddress(counterparty),
      time: time.toISOString(),
    }));
    return {
      entries,
      nextCursor: rows.length > limit ? encodeEvmCursor(entries[limit - 1]) : null,
      syncedAt: state.syncedAt?.toISOString() ?? null,
      complete: state.complete,
      refreshing: state.refreshing,
    };
  }
}
