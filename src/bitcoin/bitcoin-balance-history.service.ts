import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { PERIOD_SECONDS, parseCurrency, parsePeriod } from '../prices/price-history';
import { PriceHistoryService } from '../prices/price-history.service';
import { ProxyService } from '../proxy/proxy.service';
import { AddressStats, EsploraTx, parseAddressStats, parseTransactions } from './account-view';
import {
  AddressChainHistory,
  BALANCE_HISTORY_MAX_PAGES_PER_ADDRESS,
  ESPLORA_CHAIN_PAGE_SIZE,
  buildBalanceTimeline,
} from './balance-history';
import { BitcoinBalanceHistoryRequestDto, BitcoinBalanceHistoryResponseDto } from './bitcoin-balance-history.dto';
import { ESPLORA_CONCURRENCY } from './bitcoin-limits';
import { decodeWalletAddresses, esploraJson, resolveBitcoinNetwork } from './bitcoin-request';
import { mapLimit } from './bitcoin.service';

/** The only network whose coins have a market value; every other one is valued with its price and flagged. */
const MAINNET_BLOCKCHAIN = 'Bitcoin';

/** Reads of one address's history before a chain state that keeps changing answers 502. */
const BALANCE_HISTORY_READ_ATTEMPTS = 2;

@Injectable()
export class BitcoinBalanceHistoryService {
  constructor(
    private readonly proxy: ProxyService,
    private readonly prices: PriceHistoryService,
  ) {}

  /**
   * Checks in this order: blockchain (404), addresses (400 `AddressInvalid`), currency (400 `CurrencyInvalid`),
   * period (400 `PeriodInvalid`), price history source (503 `PriceSourceNotConfigured`); only then Esplora and the
   * price source are asked, in parallel. A failure of either answers 502 and no points.
   */
  async balanceHistory(
    blockchain: string,
    dto: BitcoinBalanceHistoryRequestDto,
  ): Promise<BitcoinBalanceHistoryResponseDto> {
    const network = resolveBitcoinNetwork(this.proxy, blockchain);
    const addresses = decodeWalletAddresses(network, dto.addresses).map((decoded) => decoded.address);
    const currency = parseCurrency(dto.currency);
    const period = parsePeriod(dto.period);
    this.prices.assertConfigured(currency, period);

    const now = Math.floor(Date.now() / 1000);
    const periodSeconds = PERIOD_SECONDS[period];
    const periodStart = periodSeconds === null ? null : now - periodSeconds;
    const read = (address: string) => this.addressHistory(blockchain, address, periodStart, now);
    const [series, histories] = await Promise.all([
      this.prices.series(currency, period),
      mapLimit(addresses, ESPLORA_CONCURRENCY, read),
    ]);
    const timeline = buildBalanceTimeline({ now, periodStart, addresses: histories, prices: series.points });
    return {
      blockchain,
      currency,
      period,
      testValue: network.blockchain !== MAINNET_BLOCKCHAIN,
      complete: timeline.complete,
      points: timeline.points,
    };
  }

  /**
   * Reads the balance and the confirmed transactions of one address from one chain state. The address stats are read
   * again after the pages; when a block changed them in between, the pages are read once more against the new stats.
   * When the stats change again, the answer is 502, since a balance and transactions of different states would shift
   * every past point by the transactions the balance does not contain yet.
   */
  private async addressHistory(
    blockchain: string,
    address: string,
    periodStart: number | null,
    now: number,
  ): Promise<AddressChainHistory> {
    const readStats = async () => parseAddressStats(await esploraJson(this.proxy, blockchain, `address/${address}`));
    let stats = await readStats();
    for (let attempt = 1; attempt <= BALANCE_HISTORY_READ_ATTEMPTS; attempt += 1) {
      const history = await this.chainHistory(blockchain, address, stats, periodStart, now);
      if (stats.chainTxCount === 0) {
        // Nothing was paged, so the balance and the (empty) transactions come from the same read.
        return history;
      }
      const after = await readStats();
      if (after.chainTxCount === stats.chainTxCount && after.confirmed === stats.confirmed) {
        return history;
      }
      stats = after;
    }
    throw walletError(502, 'OutboundRequestFailed');
  }

  /**
   * Reads the confirmed transactions of one address, newest first, page by page until the period start is passed,
   * every transaction is read, or the page cap is reached.
   */
  private async chainHistory(
    blockchain: string,
    address: string,
    stats: AddressStats,
    periodStart: number | null,
    now: number,
  ): Promise<AddressChainHistory> {
    const history: AddressChainHistory = {
      address,
      confirmed: stats.confirmed,
      unconfirmed: stats.unconfirmed,
      transactions: [],
      knownFrom: null,
    };
    if (stats.chainTxCount === 0) {
      return history;
    }
    let path = `address/${address}/txs/chain`;
    for (let page = 1; ; page += 1) {
      const list = parseTransactions(await esploraJson(this.proxy, blockchain, path)).filter((tx) => tx.confirmed);
      list.forEach(requireBlockTime);
      history.transactions.push(...list);
      if (history.transactions.length >= stats.chainTxCount) {
        return history;
      }
      const oldest = history.transactions.reduce((min, tx) => Math.min(min, tx.time as number), now);
      if (periodStart !== null && oldest < periodStart) {
        return history;
      }
      if (list.length < ESPLORA_CHAIN_PAGE_SIZE || page >= BALANCE_HISTORY_MAX_PAGES_PER_ADDRESS) {
        // Older transactions inside the period exist but were not read (cap reached, or Esplora answered a short
        // page): the balance of this address is known exactly only from the oldest transaction read on.
        history.knownFrom = oldest;
        return history;
      }
      path = `address/${address}/txs/chain/${list[list.length - 1].txid}`;
    }
  }
}

/** A confirmed transaction without a block time cannot be placed on the chart. */
function requireBlockTime(tx: EsploraTx): void {
  if (tx.time === null) {
    throw walletError(502, 'OutboundRequestFailed');
  }
}
