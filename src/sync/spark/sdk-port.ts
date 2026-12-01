/**
 * The part of Breez SDK Spark 0.27.2 (Node build) that the sync service uses, as structural types: the SDK is loaded
 * with a dynamic import only when the spark family is on, so nothing here imports it. Field names follow the SDK's
 * TypeScript bindings.
 */

export type SdkSignerObject = Record<string, unknown>;

export type SdkConfig = { apiKey?: string; network: string; [key: string]: unknown };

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

export interface SdkInstance {
  getInfo(request: { ensureSynced?: boolean }): Promise<{ identityPubkey: string; balanceSats: bigint | number }>;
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
  disconnect(): Promise<void>;
}

export interface SdkBuilderLike {
  withStorageBackend(storage: unknown): SdkBuilderLike;
  withDefaultStorage(path: string): Promise<SdkBuilderLike>;
  build(): Promise<SdkInstance>;
}

export interface SdkModule {
  defaultServerConfig(network: 'mainnet'): SdkConfig;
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
