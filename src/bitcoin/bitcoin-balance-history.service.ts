import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { PERIOD_SECONDS, parseCurrency, parsePeriod } from '../prices/price-history';
import { PriceHistoryService } from '../prices/price-history.service';
import { ProxyService } from '../proxy/proxy.service';
import { AddressStats, EsploraTx, parseAddressStats, parseTransactions } from './account-view';
import {
  AddressChainHistory,
  BALANCE_HISTORY_MAX_PAGES_PER_ADDRESS,
  BLOCK_TIME_SKEW_SECONDS,
  ESPLORA_CHAIN_PAGE_SIZE,
  buildBalanceTimeline,
} from './balance-history';
import { BitcoinBalanceHistoryRequestDto, BitcoinBalanceHistoryResponseDto } from './bitcoin-balance-history.dto';
import { ESPLORA_CONCURRENCY } from './bitcoin-limits';
import { decodeWalletAddresses, esploraJson, esploraTipHash, resolveBitcoinNetwork } from './bitcoin-request';
import { mapLimit } from './bitcoin.service';

/** The only network whose coins have a market value; every other one is valued with its price and flagged. */
const MAINNET_BLOCKCHAIN = 'Bitcoin';

/** Reads of the whole wallet before a chain tip or address stats that keep changing answer 502. */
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
    const [series, histories] = await Promise.all([
      this.prices.series(currency, period),
      this.walletHistory(blockchain, addresses, periodStart, now),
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
   * Reads the balances and the confirmed transactions of every address from one wallet state. Addresses read before
   * and after a change would mix two states: a transfer between two wallet addresses would then be in no balance or
   * in both. For confirmed transfers every past point would shift by it; for unconfirmed ones (which leave the chain
   * tip as it is) the current point would. So after all addresses, the stats of every address (confirmed and mempool
   * part) are read again, and the chain tip is read before and after all of it. Only when the tip and every address
   * are unchanged is the read used: each address then held its first-read stats from its first read until its second
   * one, and all first reads end before any second read starts, so there is a moment at which the wallet held exactly
   * the stats read. Otherwise every address is read again; when the wallet changes again, the answer is 502.
   */
  private async walletHistory(
    blockchain: string,
    addresses: string[],
    periodStart: number | null,
    now: number,
  ): Promise<AddressChainHistory[]> {
    let tip = await esploraTipHash(this.proxy, blockchain);
    const read = (address: string) => this.addressHistory(blockchain, address, periodStart, now);
    const reread = (address: string) => this.addressStats(blockchain, address);
    for (let attempt = 1; attempt <= BALANCE_HISTORY_READ_ATTEMPTS; attempt += 1) {
      const histories = await mapLimit(addresses, ESPLORA_CONCURRENCY, read);
      const again = await mapLimit(addresses, ESPLORA_CONCURRENCY, reread);
      const after = await esploraTipHash(this.proxy, blockchain);
      if (after === tip && histories.every((entry, index) => sameStats(entry.stats, again[index]))) {
        return histories.map((entry) => entry.history);
      }
      tip = after;
    }
    throw walletError(502, 'OutboundRequestFailed');
  }

  private async addressStats(blockchain: string, address: string): Promise<AddressStats> {
    return parseAddressStats(await esploraJson(this.proxy, blockchain, `address/${address}`));
  }

  /**
   * Reads the balance of one address and its confirmed transactions, newest first (by height), page by page until
   * every transaction is read or the page cap is reached. Block times are not ordered by height, so an older page can
   * still hold a transaction inside the period; paging therefore never stops at a block time. The stats read are
   * returned as well, to be compared with a second read.
   */
  private async addressHistory(
    blockchain: string,
    address: string,
    periodStart: number | null,
    now: number,
  ): Promise<{ stats: AddressStats; history: AddressChainHistory }> {
    const stats = await this.addressStats(blockchain, address);
    const history = await this.chainHistory(blockchain, address, stats, periodStart, now);
    return { stats, history };
  }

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
      if (list.length < ESPLORA_CHAIN_PAGE_SIZE || page >= BALANCE_HISTORY_MAX_PAGES_PER_ADDRESS) {
        // Older transactions exist but were not read (cap reached, or Esplora answered a short page). They lie in
        // blocks not above the last transaction read (the oldest by height, since Esplora pages newest first), whose
        // times can still be up to the skew later than its block time. Block times are not ordered by height, so the
        // earliest block time read can be in a newer block and must not be the anchor. The balance of this address is
        // known exactly only from there on, and the period is covered only when that is not after its start.
        const oldestByHeight = history.transactions[history.transactions.length - 1]?.time ?? now;
        const knownFrom = oldestByHeight + BLOCK_TIME_SKEW_SECONDS;
        history.knownFrom = periodStart !== null && knownFrom <= periodStart ? null : knownFrom;
        return history;
      }
      path = `address/${address}/txs/chain/${list[list.length - 1].txid}`;
    }
  }
}

/** Both the confirmed (chain) and the unconfirmed (mempool) part of two reads of one address agree. */
function sameStats(first: AddressStats, second: AddressStats): boolean {
  return (
    first.confirmed === second.confirmed &&
    first.unconfirmed === second.unconfirmed &&
    first.chainTxCount === second.chainTxCount &&
    first.mempoolTxCount === second.mempoolTxCount
  );
}

/** A confirmed transaction without a block time cannot be placed on the chart. */
function requireBlockTime(tx: EsploraTx): void {
  if (tx.time === null) {
    throw walletError(502, 'OutboundRequestFailed');
  }
}
