import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../common/wallet-error';
import { ProxyService } from '../proxy/proxy.service';
import {
  AccountView,
  AddressData,
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  buildAccountView,
  parseAddressStats,
  parseTipHeight,
  parseTransactions,
  parseUtxos,
} from './account-view';
import { BitcoinAccountRequestDto } from './bitcoin-account.dto';
import { BitcoinFeesResponseDto } from './bitcoin-fees.dto';
import { ESPLORA_CONCURRENCY } from './bitcoin-limits';
import { BitcoinNetwork, DecodedAddress } from './bitcoin-network';
import { decodeWalletAddresses, esploraJson as readEsploraJson, resolveBitcoinNetwork } from './bitcoin-request';
import { FeeRates, feeRatesFromEstimates, parseFeeEstimates } from './fee-estimates';

export async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * The account view and the fee rates of the Bitcoin routes, still read from Esplora until step 3 of
 * docs/sync-migration-plan.md. Sending (`prepare`, `submit`) reads and writes only the database: BitcoinSendService.
 */
@Injectable()
export class BitcoinService {
  constructor(
    private readonly config: ConfigService,
    private readonly proxy: ProxyService,
  ) {}

  async account(blockchain: string, dto: BitcoinAccountRequestDto): Promise<AccountView> {
    const network = this.network(blockchain);
    const addresses = this.walletAddresses(network, dto.addresses).map((decoded) => decoded.address);
    const historyLimit = dto.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(historyLimit) || historyLimit < 1 || historyLimit > MAX_HISTORY_LIMIT) {
      throw walletError(400, 'HistoryLimitInvalid');
    }
    const tipHeight = parseTipHeight(await this.esploraJson(blockchain, 'blocks/tip/height'));
    const data = await mapLimit(addresses, ESPLORA_CONCURRENCY, async (address): Promise<AddressData> => {
      const stats = parseAddressStats(await this.esploraJson(blockchain, `address/${address}`));
      if (stats.chainTxCount + stats.mempoolTxCount === 0) {
        return { address, stats, utxos: [], transactions: [] };
      }
      const utxos = parseUtxos(await this.esploraJson(blockchain, `address/${address}/utxo`));
      const transactions = parseTransactions(await this.esploraJson(blockchain, `address/${address}/txs`));
      return { address, stats, utxos, transactions };
    });
    return buildAccountView(blockchain, tipHeight, data, historyLimit);
  }

  async fees(blockchain: string): Promise<BitcoinFeesResponseDto> {
    const network = this.network(blockchain);
    const { rates, source } = await this.feeRates(network);
    return { blockchain, source, unit: 'sat/vB', rates };
  }

  private get environment(): string | undefined {
    return this.config.get<string>('ENVIRONMENT');
  }

  /** Unknown ids and ids without an Esplora upstream (always `BitcoinRegtest` on prd) answer 404. */
  private network(blockchain: string): BitcoinNetwork {
    return resolveBitcoinNetwork(this.proxy, blockchain);
  }

  private walletAddresses(network: BitcoinNetwork, raw: unknown): DecodedAddress[] {
    return decodeWalletAddresses(network, raw);
  }

  private async feeRates(network: BitcoinNetwork): Promise<{ rates: FeeRates; source: 'esplora' | 'fallback' }> {
    const estimates = parseFeeEstimates(await this.esploraJson(network.blockchain, 'fee-estimates'));
    const rates = feeRatesFromEstimates(estimates);
    if (rates) {
      return { rates, source: 'esplora' };
    }
    if (network.feeFallback && this.environment !== undefined && this.environment !== 'prd') {
      return { rates: { ...network.feeFallback }, source: 'fallback' };
    }
    throw walletError(503, 'FeeEstimatesUnavailable');
  }

  private esploraJson(blockchain: string, path: string): Promise<unknown> {
    return readEsploraJson(this.proxy, blockchain, path);
  }
}
