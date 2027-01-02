/**
 * The part of Breez SDK Spark 0.28.3 (Node build) that the sync service uses, as structural types: the SDK is loaded
 * with a dynamic import only when the spark family is on, so nothing here imports it. Field names follow the SDK's
 * TypeScript bindings.
 */

export type SdkSignerObject = Record<string, unknown>;

export type SdkConfig = {
  apiKey?: string;
  network: string;
  /** The domain of the LNURL server that holds the wallet's Lightning address; without it the SDK has no such server. */
  lnurlDomain?: string;
  useDefaultExternalInputParsers?: boolean;
  externalInputParsers?: unknown[];
  [key: string]: unknown;
};

export type SdkRecommendedFees = {
  fastestFee: number;
  halfHourFee: number;
  hourFee: number;
  economyFee: number;
  minimumFee: number;
};

/** The SDK's `BitcoinChainService`: the chain data the SDK reads for deposits, withdrawals and fee estimates. */
export type SdkChainService = {
  getAddressUtxos(address: string): Promise<unknown[]>;
  getAddressTxos(address: string): Promise<unknown[]>;
  getTransactionStatus(txid: string): Promise<unknown>;
  tipHeight(): Promise<number>;
  getTransactionHex(txid: string): Promise<string>;
  getOutspend(txid: string, vout: number): Promise<unknown>;
  broadcastTransaction(tx: string): Promise<void>;
  recommendedFees(): Promise<SdkRecommendedFees>;
};

/** The SDK's `FiatService` (fiat currencies and rates). */
export type SdkFiatService = { fetchFiatCurrencies(): Promise<unknown[]>; fetchFiatRates(): Promise<unknown[]> };

/** The SDK's `RestClient`, used for LNURL and Lightning addresses. */
export type SdkRestClient = {
  getRequest(url: string, headers?: Record<string, string>): Promise<unknown>;
  postRequest(url: string, headers?: Record<string, string>, body?: string): Promise<unknown>;
  deleteRequest(url: string, headers?: Record<string, string>, body?: string): Promise<unknown>;
};

export type SdkPayment = {
  id: string;
  paymentType: 'send' | 'receive';
  status: 'completed' | 'pending' | 'failed';
  amount: bigint | number;
  fees: bigint | number;
  /** Seconds since the epoch. */
  timestamp: number;
  method: string;
  details?: Record<string, unknown> & { type?: string };
};

export type SdkUnsignedPackage = Record<string, unknown> & {
  type: string;
  prepareTransfer?: unknown;
  amountSat?: number;
  feeSat?: number;
  target?: unknown;
};

/** The SDK's events, of which the sync service reads `paymentSucceeded` and `paymentFailed`; both carry the payment. */
export type SdkEvent = { type: string; payment?: SdkPayment };

export interface SdkInstance {
  /** Tells `listener` every event of this instance until it disconnects. */
  addEventListener(listener: { onEvent: (event: SdkEvent) => void }): Promise<string>;
  getInfo(request: { ensureSynced?: boolean }): Promise<{ identityPubkey: string; balanceSats: bigint | number }>;
  /** An error of the sync's reads is answered in `lastSyncError`, not thrown (SDK 0.28.3, `SyncWalletResponse`). */
  syncWallet(request: Record<string, never>): Promise<unknown>;
  listPayments(request: {
    offset?: number;
    limit?: number;
    sortAscending?: boolean;
  }): Promise<{ payments: SdkPayment[] }>;
  receivePayment(request: { paymentMethod: Record<string, unknown> }): Promise<{ paymentRequest: string }>;
  prepareSendPayment(request: { paymentRequest: { type: 'input'; input: string }; amount?: bigint }): Promise<unknown>;
  buildUnsignedTransferPackage(request: { prepareResponse: unknown }): Promise<SdkUnsignedPackage>;
  publishSignedTransferPackage(request: {
    signedPackage: { unsigned: SdkUnsignedPackage; signature: unknown };
  }): Promise<{ type: string; payment?: SdkPayment; payments?: SdkPayment[] }>;
  updateUserSettings(request: { sparkPrivateModeEnabled?: boolean }): Promise<void>;
  /**
   * Registers `username` with the LNURL server of `Config.lnurlDomain` (docs/lightning-address.md, section 3): one
   * `signMessage` of the register message, then `POST /lnurlpay/<identity>`.
   */
  registerLightningAddress(request: { username: string; description?: string }): Promise<{ lightningAddress: string }>;
  disconnect(): Promise<void>;
}

export interface SdkBuilderLike {
  withStorageBackend(storage: unknown): SdkBuilderLike;
  withChainService(chainService: SdkChainService): SdkBuilderLike;
  withFiatService(fiatService: SdkFiatService): SdkBuilderLike;
  withLnurlClient(client: SdkRestClient): SdkBuilderLike;
  withDefaultStorage(path: string): Promise<SdkBuilderLike>;
  build(): Promise<SdkInstance>;
}

export interface SdkModule {
  defaultServerConfig(network: string): SdkConfig;
  defaultPostgresStorageConfig(connectionString: string): unknown;
  postgresStorage(config: unknown): unknown;
  SdkBuilder: {
    newWithSigner(config: SdkConfig, breezSigner: SdkSignerObject, sparkSigner: SdkSignerObject): SdkBuilderLike;
  };
}

/** Spark runs on mainnet in every DFX environment (D28); there is no Spark testnet. */
export const SPARK_NETWORK = 'mainnet';

export type SdkImport = () => Promise<unknown>;

/** The one place the SDK is loaded (`@breeztech/breez-sdk-spark`, pinned in package.json). */
export const importSparkSdk: SdkImport = () => import('@breeztech/breez-sdk-spark/nodejs');

/** Loads the SDK once; refuses a module of another shape. A failed load is not cached. */
export class SparkSdkLoader {
  private loading?: Promise<SdkModule>;

  constructor(private readonly importSdk: SdkImport = importSparkSdk) {}

  load(): Promise<SdkModule> {
    if (!this.loading) {
      const loading = this.importSdk().then((module) => {
        const sdk = module as Partial<SdkModule>;
        if (
          typeof sdk.defaultServerConfig !== 'function' ||
          typeof sdk.postgresStorage !== 'function' ||
          typeof sdk.SdkBuilder?.newWithSigner !== 'function'
        ) {
          throw new Error('unexpected Breez SDK module');
        }
        return sdk as SdkModule;
      });
      loading.catch(() => {
        if (this.loading === loading) {
          this.loading = undefined;
        }
      });
      this.loading = loading;
    }
    return this.loading;
  }
}
