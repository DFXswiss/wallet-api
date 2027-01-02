import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../../common/wallet-error';
import { WalletFamilies } from '../../config/wallet-families';
import { isPublicEsploraPath, isValidEsploraPath, isValidEsploraQuery } from '../../proxy/proxy-config';
import { Queryable } from '../../database/read-snapshot';
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT, MAX_UTXO_LIMIT } from '../account-view';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../bitcoin-limits';
import { storedEstimates } from '../bitcoin-send.service';
import { decodeWalletAddresses } from '../bitcoin-network';
import { WalletFeatures } from '../../config/wallet-features';
import {
  FeeRateLimits,
  FeeRates,
  customFeeRateLimits,
  feeRatesFromEstimates,
  nextBlockFeeRate,
} from '../fee-estimates';
import { ChainAccountView, buildChainAccountView } from './chain-account';
import { chainNetwork } from './chain-networks';
import { ChainStore, FeeRow, PASSKEY_WALLET, WalletReads, WalletSelector } from './chain.store';
import { ReceiveState, nextUnused, receiveState, receiveWindow } from './receive-scan';
import { decodeUtxoCursor, encodeUtxoCursor } from './utxo-cursor';
import { parseImportId, parseWalletSelector } from './wallet-selector';
import { AccountWallet, accountWallet, walletReads } from './xpub-wallet';
import {
  DESCRIPTOR_SCRIPT_TYPES,
  WalletDescriptor,
  descriptorAccountKey,
  normalizedDescriptor,
  parseWalletDescriptor,
} from './wallet-descriptor';

/** Fee estimates older than this are answered with `stale: true` (docs/sync-migration-plan.md, 1.4). */
export const FEE_STALE_AFTER_MS = 2 * 60 * 1000;

/** Descriptors the passkey wallet of one wallet account may register per blockchain. */
export const MAX_DESCRIPTORS_PER_ACCOUNT = 5;

/** Descriptors one imported seed may register per blockchain: one of each script type (M-03 part B). */
export const MAX_DESCRIPTORS_PER_IMPORT = DESCRIPTOR_SCRIPT_TYPES.length;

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
  /** Feature `customFeeRate`: the bounds of a custom fee rate, from `rates`; absent while it is off. */
  custom?: FeeRateLimits;
  /**
   * Feature `nextBlockFee`: the rate that puts a payment within the top of the projected next block
   * (`nextBlockFeeRate`), at least `fast`; absent while it is off or while the row holds no histogram.
   */
  nextBlock?: number;
};

/** An Esplora answer from the database; `syncedAt` is when the sync service wrote the row (`Last-Modified`). */
export type EsploraAnswer = { contentType: 'text/plain' | 'application/json'; body: string; syncedAt: Date };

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
    // Required by the application (WalletConfigModule provides it); a service built without it has every feature off.
    private readonly features?: WalletFeatures,
  ) {}

  private get environment(): string | undefined {
    return this.config.get<string>('ENVIRONMENT');
  }

  /**
   * The account of the given addresses, or, without addresses, of the wallet account's registered descriptors. Given
   * addresses the sync service does not watch yet are added for it and answered as `syncing` (409
   * `TooManyAddresses` beyond the cap of the account or the waiting-request cap, `MAX_WAITING_REQUESTS`; see
   * `requestWatchedAddresses`). Everything is read in one read-only snapshot, so balances,
   * outputs, history, and tip are of one moment; `alongside` reads more on the same snapshot (the outbox of step 6),
   * with the view read so far and the reads of the wallet.
   *
   * The outputs come in pages: at most {@link MAX_UTXO_LIMIT} per answer, the largest first, and `utxosNextCursor` names
   * the place of the next page (null after the last one). The balance is the one of the addresses and never the sum of a
   * page.
   */
  async account<T = undefined>(
    walletAccountId: string,
    blockchain: string,
    request: {
      addresses?: unknown;
      receiveAddresses?: unknown;
      historyLimit?: number;
      utxoLimit?: number;
      utxoCursor?: unknown;
      importId?: unknown;
      scriptType?: unknown;
    },
    alongside?: (db: Queryable, wallet: WalletSelector, view: ChainAccountView, reads: WalletReads) => Promise<T>,
    now: number = Date.now(),
  ): Promise<
    ChainAccountView & { utxosNextCursor: string | null; alongside: T | undefined; receive?: ReceiveState }
  > {
    const network = chainNetwork(this.environment, blockchain);
    const historyLimit = request.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(historyLimit) || historyLimit < 1 || historyLimit > MAX_HISTORY_LIMIT) {
      throw walletError(400, 'HistoryLimitInvalid');
    }
    const utxoLimit = request.utxoLimit ?? MAX_UTXO_LIMIT;
    if (!Number.isInteger(utxoLimit) || utxoLimit < 1 || utxoLimit > MAX_UTXO_LIMIT) {
      throw walletError(400, 'UtxoLimitInvalid');
    }
    const after = request.utxoCursor === undefined ? null : decodeUtxoCursor(request.utxoCursor);
    if (after === undefined) {
      throw walletError(400, 'UtxoCursorInvalid');
    }
    const wallet = parseWalletSelector(request);
    const hasAddresses = request.addresses !== undefined && request.addresses !== null;
    const hasReceive = request.receiveAddresses !== undefined && request.receiveAddresses !== null;
    if (hasAddresses && hasReceive) {
      throw walletError(400, 'AddressInvalid');
    }
    // Given addresses, and the receive scan, are the passkey wallet's: an imported seed answers from its descriptors.
    if ((hasAddresses || hasReceive) && wallet !== PASSKEY_WALLET) {
      throw walletError(400, 'WalletSelectorInvalid');
    }
    let given: string[] | null = null;
    let fresh = new Set<string>();
    let ordered: string[] | null = null;
    let stored: AccountWallet | null = null;
    if (hasReceive) {
      // The gap-limit scan: only the receive addresses up to the gap after the last one the account sees as used are
      // watched and answered; the others are neither stored nor counted.
      ordered = decodeWalletAddresses(network, request.receiveAddresses).map((decoded) => decoded.address);
      const used = await this.store.visibleUsed(blockchain, walletAccountId, ordered);
      given = ordered.slice(0, receiveWindow(ordered.length, nextUnused(ordered, used)));
      fresh = await this.requestAddresses(blockchain, walletAccountId, given);
    } else if (hasAddresses) {
      given = decodeWalletAddresses(network, request.addresses).map((decoded) => decoded.address);
      fresh = await this.requestAddresses(blockchain, walletAccountId, given);
    } else {
      // A wallet of `account_wallet` (README, "Wallets") answers from its addresses; those of an address or
      // private-key wallet are requested like given ones.
      stored = await accountWallet(this.store, blockchain, walletAccountId, wallet);
      if (stored && 'fixed' in stored) {
        given = stored.fixed;
        fresh = await this.requestAddresses(blockchain, walletAccountId, given);
      }
    }
    const view = await this.store.snapshot(async (chain, db) => {
      const reads = await walletReads(chain, blockchain, walletAccountId, wallet, { stored, given, fresh });
      const { addresses, rows } = reads;
      const tip = await chain.tip(blockchain);
      // One more than the page, which tells whether another one follows.
      const found = await reads.utxos({ after, limit: utxoLimit + 1 });
      const utxos = found.slice(0, utxoLimit);
      const utxosNextCursor = found.length > utxoLimit ? encodeUtxoCursor(utxos[utxoLimit - 1]) : null;
      const history = await reads.history(historyLimit + 1);
      const view = buildChainAccountView({ blockchain, addresses, tip, rows, utxos, history, historyLimit, now });
      const extra = alongside ? await alongside(db, wallet, view, reads) : undefined;
      return { ...view, utxosNextCursor, alongside: extra };
    });
    if (!ordered) {
      return view;
    }
    const used = new Set(view.addresses.filter((entry) => entry.used).map((entry) => entry.address));
    const receive = receiveState(ordered, view.addresses.length, used);
    // A used address at the end of the window (found since the window was chosen) needs a wider one: ask again.
    return { ...view, complete: view.complete && receive.windowComplete, receive };
  }

  /**
   * Asks the sync service to watch the addresses and answers the ones not synced since the account first asked for them; 409
   * `TooManyAddresses` beyond the cap of the wallet account or the waiting-request cap (`MAX_WAITING_REQUESTS`; see
   * `requestWatchedAddresses`).
   */
  async requestAddresses(
    blockchain: string,
    walletAccountId: string,
    addresses: readonly string[],
  ): Promise<Set<string>> {
    const fresh = await this.store.requestAddresses(
      blockchain,
      walletAccountId,
      addresses,
      MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
    );
    if (!fresh) {
      throw walletError(409, 'TooManyAddresses');
    }
    return fresh;
  }

  /**
   * Fast, normal, and slow fee rates from `btc_fee_estimate`. Estimates older than 2 minutes are answered with
   * `stale: true`; without estimates the fallback rates of a test network answer, in every environment alike, else 503
   * `FeeEstimatesUnavailable`. While the feature `customFeeRate` is on, `custom` adds the bounds of a custom fee rate
   * from the same rates ({@link customFeeRateLimits}); while it is off, the answer is as before the feature.
   */
  async fees(blockchain: string, now = new Date()): Promise<ChainFees> {
    const network = chainNetwork(this.environment, blockchain);
    const row = await this.store.fees(blockchain);
    // The same entries as prepare and Ultra take, so the rates shown are the rates a prepare uses.
    const rates = feeRatesFromEstimates(storedEstimates(row?.estimates));
    const syncedAt = row ? row.syncedAt.toISOString() : null;
    if (rates && row) {
      const stale = now.getTime() - row.syncedAt.getTime() > FEE_STALE_AFTER_MS;
      return this.withFeatures({ blockchain, source: 'sync', unit: 'sat/vB', rates, syncedAt, stale }, row);
    }
    if (network.feeFallback) {
      return this.withFeatures(
        { blockchain, source: 'fallback', unit: 'sat/vB', rates: { ...network.feeFallback }, syncedAt, stale: false },
        row,
      );
    }
    throw walletError(503, 'FeeEstimatesUnavailable');
  }

  /**
   * `fees` with `custom` while the feature `customFeeRate` is on (the wide bound while `nextBlockFee` is on as well),
   * and with `nextBlock` from the row's histogram while `nextBlockFee` is on.
   */
  private withFeatures(fees: ChainFees, row: FeeRow | undefined): ChainFees {
    const nextBlockOn = this.features?.isEnabled('nextBlockFee') === true;
    const answer =
      this.features?.isEnabled('customFeeRate') === true
        ? { ...fees, custom: customFeeRateLimits(fees.rates, nextBlockOn) }
        : fees;
    const nextBlock = nextBlockOn ? nextBlockFeeRate(row?.mempoolHistogram, fees.rates.fast) : undefined;
    return nextBlock === undefined ? answer : { ...answer, nextBlock };
  }

  /**
   * `GET /v1/wallet/esplora/:blockchain/*` from the database: `blocks/tip/height`, `blocks/tip/hash` (plain text), and
   * `fee-estimates` (JSON, target blocks to sat/vB), in Esplora's format. Checks in the order of the former proxy: family
   * (403 `WalletFamilyDisabled`), blockchain (404 `EsploraNotConfigured`), path and query shape (400
   * `EsploraPathInvalid`), allowlist (403 `EsploraPathNotAllowed`), no query (400). Without synced rows 503
   * `ChainNotSynced`. The body keeps Esplora's format, so the age of the row goes into `Last-Modified`.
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
      return { contentType: 'application/json', body: JSON.stringify(fees.estimates), syncedAt: fees.syncedAt };
    }
    const tip = await this.store.tip(blockchain);
    if (!tip) {
      throw walletError(503, 'ChainNotSynced');
    }
    const body = path === 'blocks/tip/height' ? String(tip.height) : tip.hash;
    return { contentType: 'text/plain', body, syncedAt: tip.syncedAt };
  }

  /**
   * Registers the wallet's public BIP-84 account descriptor (`wpkh([fp/84h/..]xpub/<0;1>/*)`, receive and change). The
   * sync service derives the addresses and keeps the gap limit; `POST account` without addresses answers from them.
   * 400 `DescriptorInvalid`, 409 `DescriptorRegisteredElsewhere`, 409 `TooManyDescriptors`. A descriptor is identified
   * by the chain code and public key of its account key: registering it again, also with another spelling of its
   * origin or another encoding of the key, answers the stored registration.
   */
  async registerDescriptor(
    walletAccountId: string,
    blockchain: string,
    raw: unknown,
    rawImportId?: unknown,
  ): Promise<DescriptorRegistered> {
    const network = chainNetwork(this.environment, blockchain);
    const importId = parseImportId(rawImportId);
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_DESCRIPTOR_LENGTH) {
      throw walletError(400, 'DescriptorInvalid');
    }
    let parsed: WalletDescriptor;
    try {
      // The passkey wallet registers BIP-84 only; an imported seed one descriptor of each script type (M-03 part B).
      parsed = parseWalletDescriptor(raw, network, importId === null ? ['wpkh'] : DESCRIPTOR_SCRIPT_TYPES);
    } catch {
      throw walletError(400, 'DescriptorInvalid');
    }
    const row = await this.store.registerDescriptor(
      blockchain,
      walletAccountId,
      normalizedDescriptor(raw),
      descriptorAccountKey(parsed),
      importId === null ? MAX_DESCRIPTORS_PER_ACCOUNT : MAX_DESCRIPTORS_PER_IMPORT,
      importId,
      parsed.scriptType,
    );
    if (row === 'import-not-found') {
      throw walletError(404, 'ImportedSeedNotFound');
    }
    if (row === 'type-registered') {
      throw walletError(409, 'DescriptorTypeRegistered');
    }
    if (row === 'watched-in-account') {
      // The key is an xpub wallet of this account (README, "Wallets").
      throw walletError(409, 'DescriptorRegisteredInAccount');
    }
    if (!row) {
      throw walletError(409, 'TooManyDescriptors');
    }
    if (row.walletAccountId !== walletAccountId) {
      throw walletError(409, 'DescriptorRegisteredElsewhere');
    }
    if (row.importId !== importId) {
      // The same seed is a wallet of this account already: the passkey wallet or another import.
      throw walletError(409, 'DescriptorRegisteredInAccount');
    }
    return {
      descriptorId: row.id,
      descriptor: row.descriptor,
      scannedAt: row.scannedAt ? row.scannedAt.toISOString() : null,
    };
  }
}
