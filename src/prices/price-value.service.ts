import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { chainNetwork } from '../bitcoin/chain/chain-networks';
import { walletError } from '../common/wallet-error';
import { fiatValue, parseSats } from './fiat-value';
import { parseCurrency } from './price-history';
import { PriceFreshness, priceFreshness } from './price-freshness';
import { PRICE_CURRENCIES, PriceCurrency, QUOTE_FRESH_MS } from './price-periods';
import { PriceQuoteRow, PriceStore } from './price.store';

/** The blockchain whose coins have a market value; every other Bitcoin network is a test network. */
export const MAINNET_BLOCKCHAIN = 'Bitcoin';

/**
 * Whether values of coins of `blockchain` are test values: coins of a test network (`BitcoinMutinynet`,
 * `BitcoinTestnet4`, `BitcoinRegtest`) have no market value and are valued at the BTC mainnet price, as in
 * `balance-history` and the portfolio.
 */
export function isTestValue(blockchain: string): boolean {
  return blockchain !== MAINNET_BLOCKCHAIN;
}

export type BtcValueResponse = {
  /** The sats asked for, as given. */
  sats: string;
  currency: PriceCurrency;
  /** The value in `currency`, 2 decimals, rounded half-up. */
  value: string;
  /** The source time of the price, ISO 8601. */
  sourceTime: string;
  /** True once the price is older than 120 seconds (as `GET /v1/wallet/prices`); it is still answered. */
  stale: boolean;
  /** True for a test network named in `blockchain`: the value uses the BTC mainnet price. */
  testValue: boolean;
};

export type BtcValueResult = { body: BtcValueResponse; freshness: PriceFreshness };

/** The fiat values of a prepared payment in one currency: the amount reaching the destination and the fee. */
export type PaymentFiatValue = { amount: string; fee: string };

/**
 * `fiat` of `POST prepare`: the currencies with a stored price, with the freshness of the oldest of them, and whether
 * the payment is on a test network.
 */
export type PaymentFiat = Partial<Record<PriceCurrency, PaymentFiatValue>> & {
  sourceTime: string;
  stale: boolean;
  testValue: boolean;
};

type UsableQuote = PriceQuoteRow & { currency: PriceCurrency };

/**
 * The stored prices that can value an amount: of a known currency, finite and positive. A simulated price values only
 * coins of a test network: the app turns a fiat amount into sats with the value of one bitcoin, so for real bitcoin an
 * invented price is no price.
 */
function usable(quotes: readonly PriceQuoteRow[], testValue: boolean): UsableQuote[] {
  return quotes.filter(
    (quote): quote is UsableQuote =>
      (PRICE_CURRENCIES as readonly string[]).includes(quote.currency) &&
      Number.isFinite(quote.price) &&
      quote.price > 0 &&
      (testValue || !quote.simulated),
  );
}

/**
 * The fiat values of the feature `fiatValues` from `price_quote` only (the same rows, source time, and staleness rule
 * as `GET /v1/wallet/prices`). The sync service keeps the rows; this service reaches nothing outside the database
 * (docs/architecture-rule.md).
 */
@Injectable()
export class PriceValueService {
  constructor(
    private readonly store: PriceStore,
    // The environment decides which blockchains are known (chainNetwork); without it, mainnet and Mutinynet.
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * `GET /v1/wallet/prices/btc/value`: checks `currency` (400 `CurrencyInvalid`), then `sats` (400 `SatsInvalid`), then
   * the optional `blockchain` like the `:blockchain` of the Bitcoin routes (404 `EsploraNotConfigured`), then reads the
   * price; 503 `PricesNotSynced` while the currency has no stored price, or only a simulated one and the sats are not
   * named as those of a test network.
   */
  async btcValue(
    rawSats: unknown,
    rawCurrency: unknown,
    rawBlockchain: unknown = undefined,
    now: number = Date.now(),
  ): Promise<BtcValueResult> {
    const currency = parseCurrency(rawCurrency);
    const sats = parseSats(rawSats);
    const testValue = rawBlockchain === undefined ? false : isTestValue(this.blockchain(rawBlockchain));
    const quote = usable(await this.store.quotes(), testValue).find((row) => row.currency === currency);
    if (!quote) {
      throw walletError(503, 'PricesNotSynced');
    }
    const freshness = priceFreshness(quote.syncedAt, QUOTE_FRESH_MS, now);
    return {
      body: {
        sats: sats.toString(),
        currency,
        value: fiatValue(sats, quote.price),
        sourceTime: quote.sourceTime.toISOString(),
        stale: freshness.stale,
        testValue,
      },
      freshness,
    };
  }

  /**
   * The fiat values of a prepared payment on `blockchain` (`fiat` of `POST prepare`): `amount` and `fee` in every
   * currency with a stored price, `sourceTime` and `stale` of the oldest of them as `GET /v1/wallet/prices` names them,
   * and `testValue` for a test network. Undefined without a stored price; a simulated one values only a payment on a
   * test network.
   */
  async paymentFiat(
    amountSats: number,
    feeSats: number,
    blockchain: string,
    now: number = Date.now(),
  ): Promise<PaymentFiat | undefined> {
    const testValue = isTestValue(blockchain);
    const quotes = usable(await this.store.quotes(), testValue);
    if (quotes.length === 0) {
      return undefined;
    }
    const fiat: Partial<Record<PriceCurrency, PaymentFiatValue>> = {};
    for (const quote of quotes) {
      fiat[quote.currency] = {
        amount: fiatValue(BigInt(amountSats), quote.price),
        fee: fiatValue(BigInt(feeSats), quote.price),
      };
    }
    const oldest = (pick: (quote: PriceQuoteRow) => Date) =>
      new Date(Math.min(...quotes.map((quote) => pick(quote).getTime())));
    return {
      ...fiat,
      sourceTime: oldest((quote) => quote.sourceTime).toISOString(),
      stale: priceFreshness(
        oldest((quote) => quote.syncedAt),
        QUOTE_FRESH_MS,
        now,
      ).stale,
      testValue,
    };
  }

  /** A known Bitcoin blockchain of this environment, as the `:blockchain` of the Bitcoin routes takes it. */
  private blockchain(raw: unknown): string {
    if (typeof raw !== 'string') {
      throw walletError(404, 'EsploraNotConfigured');
    }
    return chainNetwork(this.config?.get<string>('ENVIRONMENT'), raw).blockchain;
  }
}
