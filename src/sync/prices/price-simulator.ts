import type { WalletEnvironment } from '../../config/environment';
import { PRICE_CURRENCIES, PriceCurrency, isPriceCurrency } from '../../prices/price-periods';
import { BITCOIN_MARKET_ID, PriceSyncConfig } from './price-config';

/**
 * The price simulator of Develop and Staging (docs/sync-service.md, "Price simulator"): it answers the two questions
 * the price jobs ask in the format of CoinGecko, for every asset from its base price (`price_source.simulated_usd`) and
 * a formula of the time alone. It opens no connection, keeps no state and needs no variable. Its prices are invented
 * and stay in a plausible range.
 */

/** The environments that run on the simulator while no price source is configured; never `prd`. */
export const SIMULATED_PRICE_ENVIRONMENTS: readonly WalletEnvironment[] = ['dev', 'stg'];

/** The price of one bitcoin each currency moves around. The other assets have the same ratio between the currencies. */
const BASE_PRICE: Readonly<Record<PriceCurrency, number>> = Object.freeze({ chf: 70_000, eur: 75_000, usd: 88_000 });

/** A coin as the simulator knows it. */
type SimulatedCoin = { marketId: string; simulatedUsd: number };
const BITCOIN: SimulatedCoin = { marketId: BITCOIN_MARKET_ID, simulatedUsd: BASE_PRICE.usd };
/** Bitcoin alone: the coins of the simulator while `price_source` is not there yet (`PriceSchema`). */
export const SIMULATED_BITCOIN_ONLY: readonly SimulatedCoin[] = [BITCOIN];

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The waves of the price: a share of the base price and a length in seconds, so that every chart period moves. */
const WAVES: readonly { share: number; length: number }[] = [
  { share: 0.15, length: 400 * DAY },
  { share: 0.03, length: 9 * DAY },
  { share: 0.005, length: 7 * HOUR },
];

/** The length of the series asked with `days=max`. */
export const SIMULATED_MAX_DAYS = 5 * 365;

/** The host names no server: `.invalid` is reserved (RFC 2606), and the empty access list allows no request to it. */
const SIMULATOR_ORIGIN = 'https://price-simulator.invalid';

/** The configuration of the price jobs on the simulator, in the place of `readPriceSyncConfig`. */
export const SIMULATED_PRICE_CONFIG: PriceSyncConfig = {
  quoteUrl: new URL(`/simple/price?ids=${BITCOIN_MARKET_ID}`, SIMULATOR_ORIGIN),
  historyTemplate: `${SIMULATOR_ORIGIN}/coins/${BITCOIN_MARKET_ID}/market_chart?vs_currency={currency}&days={days}`,
  access: { hosts: new Set(), proxyOrigin: null },
};

/** How far the waves of a coin are ahead of those of Bitcoin, in seconds, so that no two charts look the same. */
function waveShift(marketId: string): number {
  if (marketId === BITCOIN_MARKET_ID) {
    return 0;
  }
  const hash = [...marketId].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 9973, 7);
  return hash * HOUR;
}

/**
 * The simulated price of one unit of `coin` at `time` (Unix seconds): the same for the same time. In cents from a base
 * price of 1,000 USD on, with 6 decimals below, so a coin of a few cents moves as well.
 */
export function simulatedPrice(currency: PriceCurrency, time: number, coin: SimulatedCoin = BITCOIN): number {
  const at = time + waveShift(coin.marketId);
  const factor = WAVES.reduce((sum, { share, length }) => sum + share * Math.sin((2 * Math.PI * at) / length), 1);
  const precision = coin.simulatedUsd >= 1000 ? 100 : 1_000_000;
  const base = BASE_PRICE[currency] * (coin.simulatedUsd / BASE_PRICE.usd);
  return Math.round(base * factor * precision) / precision;
}

/** The spacing of a series of `days` days, as CoinGecko answers it (`PERIOD_STEP_SECONDS`). */
function stepOfDays(days: number): number {
  if (days <= 1) {
    return 5 * MINUTE;
  }
  return days <= 90 ? HOUR : DAY;
}

/** Answers the price jobs in the place of `HttpJsonClient`. */
export class PriceSimulator {
  /** `coins`: the coins it knows, with their base prices (`PriceWriter.sources`). */
  constructor(
    private readonly coins: () => Promise<readonly SimulatedCoin[]>,
    private readonly now: () => number = Date.now,
  ) {}

  async getJson(url: URL): Promise<unknown> {
    const now = Math.floor(this.now() / 1000);
    const coins = new Map((await this.coins()).map((coin) => [coin.marketId, coin]));
    if (url.pathname === SIMULATED_PRICE_CONFIG.quoteUrl.pathname) {
      const asked = String(url.searchParams.get('ids'))
        .split(',')
        .flatMap((id) => coins.get(id) ?? []);
      return this.simplePrice(asked, now);
    }
    const coin = coins.get(url.pathname.split('/')[2]);
    if (!coin) {
      throw new Error('the price simulator knows no such coin');
    }
    return this.marketChart(coin, url.searchParams, now);
  }

  /** `simple/price`: the prices of the current minute, so `price_tick` gets one row of Bitcoin per minute. */
  private simplePrice(coins: readonly SimulatedCoin[], now: number): unknown {
    const time = now - (now % MINUTE);
    return Object.fromEntries(
      coins.map((coin) => {
        const prices = PRICE_CURRENCIES.map((currency) => [currency, simulatedPrice(currency, time, coin)]);
        return [coin.marketId, { ...Object.fromEntries(prices), last_updated_at: time }];
      }),
    );
  }

  /** `market_chart`: one point at the start of every step of the asked days, up to now. */
  private marketChart(coin: SimulatedCoin, query: URLSearchParams, now: number): unknown {
    const currency = query.get('vs_currency');
    if (!isPriceCurrency(currency)) {
      throw new Error('the price simulator knows no such currency');
    }
    const asked = query.get('days');
    const days = asked === 'max' ? SIMULATED_MAX_DAYS : Number(asked);
    const step = stepOfDays(days);
    const newest = now - (now % step);
    const steps = Math.floor((days * DAY) / step);
    const prices = Array.from({ length: steps + 1 }, (_, index) => {
      const time = newest - (steps - index) * step;
      return [time * 1000, simulatedPrice(currency, time, coin)];
    });
    return { prices };
  }
}
