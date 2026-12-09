import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../../common/wallet-error';
import {
  PERIOD_SECONDS,
  PriceHistoryCurrency,
  PriceHistoryPeriod,
  parseCurrency,
  parsePeriod,
} from '../../prices/price-history';
import { priceFreshness } from '../../prices/price-freshness';
import { PERIOD_FRESH_MS } from '../../prices/price-periods';
import { PriceStore } from '../../prices/price.store';
import { BalancePoint, buildBalanceTimeline } from '../balance-history';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../bitcoin-limits';
import { decodeWalletAddresses } from '../bitcoin-network';
import { syncState } from './chain-account';
import { chainNetwork } from './chain-networks';
import { parseWalletSelector } from './wallet-selector';
import { ChainStore, PASSKEY_WALLET } from './chain.store';
import { walletFixedAddresses } from './xpub-wallet';

/** The only network whose coins have a market value; every other one is valued with its price and flagged. */
const MAINNET_BLOCKCHAIN = 'Bitcoin';

export type ChainBalanceHistory = {
  blockchain: string;
  currency: PriceHistoryCurrency;
  period: PriceHistoryPeriod;
  testValue: boolean;
  /** As in `account` (`SyncState`). */
  syncedAt: string | null;
  /**
   * As in `account` (`SyncState`: every address synced, a fresh tip, the index at most 2 blocks behind its node), and
   * false while a confirmed transaction has no block time yet.
   */
  complete: boolean;
  /**
   * Write time of the newest point of the price series (ISO; a point filled from the source counts at its own time), as
   * `freshness.syncedAt` of `prices/btc/history`.
   */
  pricesSyncedAt: string;
  /** True once the price series is older than its limit for the period; the points are still valued with it. */
  pricesStale: boolean;
  points: BalancePoint[];
};

/**
 * `POST balance-history` from the database (docs/sync-migration-plan.md, step 5, E9): the balance series of the
 * wallet from `btc_watched_address` and `btc_address_transaction`, valued with `price_point`. Everything is read in
 * one read-only snapshot, so the balances, the transactions, and the prices are of one moment; nothing reaches
 * anything but the database of wallet-api.
 */
@Injectable()
export class ChainBalanceHistoryService {
  constructor(
    private readonly config: ConfigService,
    private readonly store: ChainStore,
  ) {}

  /**
   * Checks in this order: blockchain (404 `EsploraNotConfigured`), addresses when given (400 `AddressInvalid`),
   * currency (400 `CurrencyInvalid`), period (400 `PeriodInvalid`). Given addresses the sync service does not watch
   * yet are added for it (as in `account`); without addresses the answer is of the registered descriptors of the
   * passkey wallet or an imported seed, or of the fixed addresses of a wallet of `account_wallet` (README, "Wallets";
   * 404 `DescriptorNotRegistered` without one). 503 `PricesNotSynced` while the price series is not stored.
   */
  async balanceHistory(
    walletAccountId: string,
    blockchain: string,
    request: { addresses?: unknown; currency: unknown; period: unknown; importId?: unknown; scriptType?: unknown },
    now: number = Date.now(),
  ): Promise<ChainBalanceHistory> {
    const network = chainNetwork(this.config.get<string>('ENVIRONMENT'), blockchain);
    const wallet = parseWalletSelector(request);
    const withAddresses = request.addresses !== undefined && request.addresses !== null;
    if (withAddresses && wallet !== PASSKEY_WALLET) {
      throw walletError(400, 'WalletSelectorInvalid');
    }
    let given = withAddresses
      ? decodeWalletAddresses(network, request.addresses).map((decoded) => decoded.address)
      : null;
    const currency = parseCurrency(request.currency);
    const period = parsePeriod(request.period);
    if (!withAddresses) {
      // A wallet of `account_wallet` (README, "Wallets") answers from its fixed addresses, requested as in `account`.
      given = await walletFixedAddresses(this.store, blockchain, walletAccountId, wallet);
    }
    const fresh = given
      ? await this.store.requestAddresses(blockchain, walletAccountId, given, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT)
      : new Set<string>();
    if (!fresh) {
      throw walletError(409, 'TooManyAddresses');
    }

    const nowSeconds = Math.floor(now / 1000);
    const periodSeconds = PERIOD_SECONDS[period];
    return this.store.snapshot(async (chain, db) => {
      let addresses: string[];
      if (given) {
        addresses = given;
      } else if ((await chain.countDescriptors(blockchain, walletAccountId, wallet)) === 0) {
        throw walletError(404, 'DescriptorNotRegistered');
      } else {
        addresses = await chain.descriptorAddresses(blockchain, walletAccountId, wallet);
      }
      const series = await new PriceStore(db).series(currency, period);
      if (!series) {
        throw walletError(503, 'PricesNotSynced');
      }
      // As in `account`: an address not synced since the account first asked for it is answered as not synced.
      const read = addresses.filter((address) => !fresh.has(address));
      const tip = await chain.tip(blockchain);
      const rows = await chain.addresses(blockchain, read);
      const nets = await chain.confirmedNets(blockchain, read);

      const timed = nets.filter((row) => row.time !== null).map((row) => ({ time: row.time as number, net: row.net }));
      const confirmed = rows.reduce((sum, row) => sum + row.confirmedBalance, 0);
      const unconfirmed = rows.reduce((sum, row) => sum + row.unconfirmedBalance, 0);
      const state = syncState(tip, addresses, rows, now);
      const prices = priceFreshness(series.syncedAt, PERIOD_FRESH_MS[period], now);
      return {
        blockchain,
        currency,
        period,
        testValue: network.blockchain !== MAINNET_BLOCKCHAIN,
        syncedAt: state.syncedAt,
        complete: state.complete && timed.length === nets.length,
        pricesSyncedAt: prices.syncedAt,
        pricesStale: prices.stale,
        points: buildBalanceTimeline({
          now: nowSeconds,
          periodStart: periodSeconds === null ? null : nowSeconds - periodSeconds,
          confirmed,
          total: confirmed + unconfirmed,
          nets: timed,
          prices: series.points,
        }),
      };
    });
  }
}
