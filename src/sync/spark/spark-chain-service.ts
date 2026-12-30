import type { Queryable } from '../database';
import type { SdkChainService, SdkFiatService, SdkRecommendedFees, SdkRestClient } from './sdk-port';

/** The Bitcoin mainnet rows of the sync service's own chain data (Electrum on DFX nodes). */
export const SPARK_CHAIN_BLOCKCHAIN = 'Bitcoin';

/** Fee estimates older than this are not handed to the SDK. */
export const SPARK_MAX_FEE_AGE_MS = 30 * 60_000;

/** The confirmation targets (blocks) of `btc_fee_estimate` behind each rate the SDK asks for. */
const FEE_TARGETS: Record<keyof SdkRecommendedFees, number> = {
  fastestFee: 1,
  halfHourFee: 3,
  hourFee: 6,
  economyFee: 144,
  minimumFee: 1008,
};

/** Thrown for every outside lookup the SDK would make on its own: the sync service has none for Spark. */
export class SparkLookupUnavailableError extends Error {
  constructor(what: string) {
    super(`${what} is not available to the Spark SDK`);
  }
}

const unavailable =
  (what: string) =>
  (..._args: unknown[]): Promise<never> =>
    Promise.reject(new SparkLookupUnavailableError(what));

/**
 * The SDK's chain service, so the SDK never asks a third-party chain API (its default is Breez's mempool.space
 * endpoint). Tip and fee rates come from the rows the Bitcoin part of the sync service keeps; everything else
 * (addresses, transactions, broadcasts) is refused: Spark's on-chain deposits and withdrawals stay off, so a wallet
 * never needs it. Switching them on needs these methods served from the sync service's own Electrum first.
 */
export class SparkChainService implements SdkChainService {
  readonly getAddressUtxos = unavailable('address lookup');
  readonly getAddressTxos = unavailable('address lookup');
  readonly getTransactionStatus = unavailable('transaction lookup');
  readonly getTransactionHex = unavailable('transaction lookup');
  readonly getOutspend = unavailable('outspend lookup');
  readonly broadcastTransaction = unavailable('broadcast');

  constructor(private readonly db: Queryable) {}

  async tipHeight(): Promise<number> {
    const [row] = await this.db.query<{ height: number }>(
      `SELECT "height" FROM "btc_chain_tip" WHERE "blockchain" = $1`,
      [SPARK_CHAIN_BLOCKCHAIN],
    );
    if (!row) {
      throw new SparkLookupUnavailableError('chain tip');
    }
    return row.height;
  }

  async recommendedFees(): Promise<SdkRecommendedFees> {
    const [row] = await this.db.query<{ estimates: Record<string, number>; age_ms: number }>(
      `SELECT "estimates", (extract(epoch FROM now() - "synced_at") * 1000)::double precision AS "age_ms"
       FROM "btc_fee_estimate" WHERE "blockchain" = $1`,
      [SPARK_CHAIN_BLOCKCHAIN],
    );
    if (!row || row.age_ms > SPARK_MAX_FEE_AGE_MS) {
      throw new SparkLookupUnavailableError('fee estimate');
    }
    const targets = Object.keys(row.estimates)
      .map(Number)
      .sort((a, b) => a - b);
    const rate = (target: number): number => {
      // The node may not estimate every target yet: the next longer one it does estimate is used.
      const found = targets.find((known) => known >= target) ?? targets[targets.length - 1];
      if (found === undefined) {
        throw new SparkLookupUnavailableError('fee estimate');
      }
      return Math.max(1, Math.ceil(row.estimates[String(found)]));
    };
    return {
      fastestFee: rate(FEE_TARGETS.fastestFee),
      halfHourFee: rate(FEE_TARGETS.halfHourFee),
      hourFee: rate(FEE_TARGETS.hourFee),
      economyFee: rate(FEE_TARGETS.economyFee),
      minimumFee: rate(FEE_TARGETS.minimumFee),
    };
  }
}

/**
 * The SDK's fiat service: refused. In server mode SDK 0.28.3 calls it only from its two calls that list fiat rates
 * and currencies and from its cross-chain flows, and the sync service makes none of them (docs/spark-spike.md,
 * section 7; test/sync/spark/spark-chain-service.spec.ts fails when code under `src/` names one of the two calls). Fiat
 * values of Spark amounts come from the endpoints out of `price_quote` (`GET /v1/wallet/prices`).
 */
export const sparkFiatService: SdkFiatService = {
  fetchFiatCurrencies: unavailable('fiat currency list'),
  fetchFiatRates: unavailable('fiat rate'),
};

/**
 * The SDK's REST client for LNURL and Lightning addresses: refused. wallet-api accepts only Spark addresses and BOLT11
 * invoices, so the SDK never needs it; this keeps it from reaching a third-party server if it tried.
 */
export const sparkLnurlClient: SdkRestClient = {
  getRequest: unavailable('LNURL request'),
  postRequest: unavailable('LNURL request'),
  deleteRequest: unavailable('LNURL request'),
};
