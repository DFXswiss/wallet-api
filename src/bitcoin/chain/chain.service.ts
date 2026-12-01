import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../../common/wallet-error';
import { WalletFamilies } from '../../config/wallet-families';
import { isPublicEsploraPath, isValidEsploraPath, isValidEsploraQuery } from '../../proxy/proxy-config';
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from '../account-view';
import { decodeWalletAddresses } from '../bitcoin-network';
import { FeeRates, feeRatesFromEstimates } from '../fee-estimates';
import { ChainAccountView, buildChainAccountView } from './chain-account';
import { chainNetwork } from './chain-networks';
import { ChainStore } from './chain.store';
import { normalizedDescriptor, parseWalletDescriptor } from './wallet-descriptor';

/** Fee estimates older than this are answered with `stale: true` (docs/sync-migration-plan.md, 1.4). */
export const FEE_STALE_AFTER_MS = 2 * 60 * 1000;

/** Descriptors one wallet account may register per blockchain. */
export const MAX_DESCRIPTORS_PER_ACCOUNT = 5;

/** Longest descriptor text accepted (a BIP-84 account descriptor has about 150 characters). */
export const MAX_DESCRIPTOR_LENGTH = 300;

export type ChainFees = {
  blockchain: string;
  source: 'sync' | 'fallback';
  unit: 'sat/vB';
  rates: FeeRates;
  /** When the sync service stored the estimates, ISO; null without a row. */
  syncedAt: string | null;
  /** True when the estimates are older than 2 minutes. */
  stale: boolean;
};

export type EsploraAnswer = { contentType: 'text/plain' | 'application/json'; body: string };

export type DescriptorRegistered = { descriptorId: string; descriptor: string; scannedAt: string | null };

/**
 * The Bitcoin read routes from the database (docs/sync-migration-plan.md, step 3): the account view, the fee rates,
 * the public Esplora paths, and the registration of the wallet's public account descriptors. Nothing here reaches
 * anything but the database of wallet-api; the sync service fills the rows.
 */
@Injectable()
export class ChainService {
  constructor(
    private readonly config: ConfigService,
    private readonly store: ChainStore,
    private readonly families: WalletFamilies,
  ) {}

  private get environment(): string | undefined {
    return this.config.get<string>('ENVIRONMENT');
  }

  /**
   * The account of the given addresses, or, without addresses, of the wallet account's registered descriptors. Given
   * addresses the sync service does not watch yet are added for it and answered as `syncing`.
   */
  async account(
    walletAccountId: string,
    blockchain: string,
    request: { addresses?: unknown; historyLimit?: number },
  ): Promise<ChainAccountView> {
    const network = chainNetwork(this.environment, blockchain);
    const historyLimit = request.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(historyLimit) || historyLimit < 1 || historyLimit > MAX_HISTORY_LIMIT) {
      throw walletError(400, 'HistoryLimitInvalid');
    }
    let addresses: string[];
    if (request.addresses === undefined || request.addresses === null) {
      if ((await this.store.countDescriptors(blockchain, walletAccountId)) === 0) {
        throw walletError(404, 'DescriptorNotRegistered');
      }
      addresses = await this.store.descriptorAddresses(blockchain, walletAccountId);
    } else {
      addresses = decodeWalletAddresses(network, request.addresses).map((decoded) => decoded.address);
      await this.store.requestAddresses(blockchain, walletAccountId, addresses);
    }
    const [tip, rows, utxos, history] = await Promise.all([
      this.store.tip(blockchain),
      this.store.addresses(blockchain, addresses),
      this.store.utxos(blockchain, addresses),
      this.store.history(blockchain, addresses),
    ]);
    return buildChainAccountView({ blockchain, addresses, tip, rows, utxos, history, historyLimit });
  }

  /**
   * Fast, normal, and slow fee rates from `btc_fee_estimate`. Estimates older than 2 minutes are answered with
   * `stale: true`; without estimates the testnet and regtest fallback rates answer outside prd, else 503
   * `FeeEstimatesUnavailable`.
   */
  async fees(blockchain: string, now = new Date()): Promise<ChainFees> {
    const network = chainNetwork(this.environment, blockchain);
    const row = await this.store.fees(blockchain);
    const estimates = new Map(Object.entries(row?.estimates ?? {}).map(([target, rate]) => [Number(target), rate]));
    const rates = feeRatesFromEstimates(estimates);
    const syncedAt = row ? row.syncedAt.toISOString() : null;
    if (rates && row) {
      const stale = now.getTime() - row.syncedAt.getTime() > FEE_STALE_AFTER_MS;
      return { blockchain, source: 'sync', unit: 'sat/vB', rates, syncedAt, stale };
    }
    if (network.feeFallback && this.environment !== undefined && this.environment !== 'prd') {
      return {
        blockchain,
        source: 'fallback',
        unit: 'sat/vB',
        rates: { ...network.feeFallback },
        syncedAt,
        stale: false,
      };
    }
    throw walletError(503, 'FeeEstimatesUnavailable');
  }

  /**
   * `GET /v1/wallet/esplora/:blockchain/*` from the database: `blocks/tip/height`, `blocks/tip/hash` (plain text), and
   * `fee-estimates` (JSON, target blocks to sat/vB), in Esplora's format. Checks in the order of the former proxy: family
   * (403 `WalletFamilyDisabled`), blockchain (404 `EsploraNotConfigured`), path and query shape (400
   * `EsploraPathInvalid`), allowlist (403 `EsploraPathNotAllowed`), no query (400). Without synced rows 503
   * `ChainNotSynced`.
   */
  async esplora(blockchain: string, path: string, query = ''): Promise<EsploraAnswer> {
    this.families.assertEnabled('bitcoin');
    chainNetwork(this.environment, blockchain);
    if (!isValidEsploraPath(path) || !isValidEsploraQuery(query)) {
      throw walletError(400, 'EsploraPathInvalid');
    }
    if (!isPublicEsploraPath(path)) {
      throw walletError(403, 'EsploraPathNotAllowed');
    }
    if (query) {
      throw walletError(400, 'EsploraPathInvalid');
    }
    if (path === 'fee-estimates') {
      const fees = await this.store.fees(blockchain);
      if (!fees) {
        throw walletError(503, 'ChainNotSynced');
      }
      return { contentType: 'application/json', body: JSON.stringify(fees.estimates) };
    }
    const tip = await this.store.tip(blockchain);
    if (!tip) {
      throw walletError(503, 'ChainNotSynced');
    }
    return { contentType: 'text/plain', body: path === 'blocks/tip/height' ? String(tip.height) : tip.hash };
  }

  /**
   * Registers the wallet's public BIP-84 account descriptor (`wpkh([fp/84h/..]xpub/<0;1>/*)`, receive and change). The
   * sync service derives the addresses and keeps the gap limit; `POST account` without addresses answers from them.
   * 400 `DescriptorInvalid`, 409 `DescriptorRegisteredElsewhere`, 409 `TooManyDescriptors`. Registering the same
   * descriptor again answers its registration.
   */
  async registerDescriptor(walletAccountId: string, blockchain: string, raw: unknown): Promise<DescriptorRegistered> {
    const network = chainNetwork(this.environment, blockchain);
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_DESCRIPTOR_LENGTH) {
      throw walletError(400, 'DescriptorInvalid');
    }
    try {
      parseWalletDescriptor(raw, network);
    } catch {
      throw walletError(400, 'DescriptorInvalid');
    }
    const descriptor = normalizedDescriptor(raw);
    if ((await this.store.countDescriptors(blockchain, walletAccountId)) >= MAX_DESCRIPTORS_PER_ACCOUNT) {
      const existing = await this.store.findDescriptor(blockchain, descriptor);
      if (!existing || existing.walletAccountId !== walletAccountId) {
        throw walletError(409, 'TooManyDescriptors');
      }
    }
    const row = await this.store.registerDescriptor(blockchain, walletAccountId, descriptor);
    if (row.walletAccountId !== walletAccountId) {
      throw walletError(409, 'DescriptorRegisteredElsewhere');
    }
    return { descriptorId: row.id, descriptor, scannedAt: row.scannedAt ? row.scannedAt.toISOString() : null };
  }
}
