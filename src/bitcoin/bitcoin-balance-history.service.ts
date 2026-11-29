import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { PERIOD_SECONDS, parseCurrency, parsePeriod } from '../prices/price-history';
import { PriceHistoryService } from '../prices/price-history.service';
import { ProxyService } from '../proxy/proxy.service';
import { EsploraTx, parseAddressStats, parseTransactions } from './account-view';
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

/** Reads of the whole wallet before a chain tip that keeps changing answers 502. */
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
   * Reads the balances and the confirmed transactions of every address from one chain state. The chain tip is read
   * before and after all addresses; when a block arrived in between (or replaced the tip), every address is read
   * again, since addresses read before and after the block would mix two states: a transfer between two wallet
   * addresses would then be in no balance or in both, and every past point would shift by it. When the tip changes
   * again, the answer is 502.
   */
  private async walletHistory(
    blockchain: string,
    addresses: string[],
    periodStart: number | null,
    now: number,
  ): Promise<AddressChainHistory[]> {
    let tip = await esploraTipHash(this.proxy, blockchain);
    for (let attempt = 1; attempt <= BALANCE_HISTORY_READ_ATTEMPTS; attempt += 1) {
      const read = (address: string) => this.addressHistory(blockchain, address, periodStart, now);
      const histories = await mapLimit(addresses, ESPLORA_CONCURRENCY, read);
      const after = await esploraTipHash(this.proxy, blockchain);
      if (after === tip) {
        return histories;
      }
      tip = after;
    }
    throw walletError(502, 'OutboundRequestFailed');
  }

  /**
   * Reads the balance of one address and its confirmed transactions, newest first (by height), page by page until
   * every transaction is read or the page cap is reached. Block times are not ordered by height, so an older page can
   * still hold a transaction inside the period; paging therefore never stops at a block time.
   */
  private async addressHistory(
    blockchain: string,
    address: string,
    periodStart: number | null,
    now: number,
  ): Promise<AddressChainHistory> {
    const stats = parseAddressStats(await esploraJson(this.proxy, blockchain, `address/${address}`));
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

/** A confirmed transaction without a block time cannot be placed on the chart. */
function requireBlockTime(tx: EsploraTx): void {
  if (tx.time === null) {
    throw walletError(502, 'OutboundRequestFailed');
  }
}
