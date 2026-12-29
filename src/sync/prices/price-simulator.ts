import type { WalletEnvironment } from '../../config/environment';
import { PRICE_CURRENCIES, PriceCurrency, isPriceCurrency } from '../../prices/price-periods';
import type { PriceSyncConfig } from './price-config';

/**
 * The price simulator of Develop and Staging (docs/sync-service.md, "Price simulator"): it answers the two questions
 * the price jobs ask in the format of CoinGecko, from a formula of the time alone. It opens no connection, keeps no
 * state and needs no variable. Its prices are invented and stay in a plausible range.
 */

/** The environments that run on the simulator while no price source is configured; never `prd`. */
export const SIMULATED_PRICE_ENVIRONMENTS: readonly WalletEnvironment[] = ['dev', 'stg'];

/** The price each currency moves around. */
const BASE_PRICE: Readonly<Record<PriceCurrency, number>> = Object.freeze({ chf: 70_000, eur: 75_000, usd: 88_000 });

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
  quoteUrl: new URL('/simple/price', SIMULATOR_ORIGIN),
  historyTemplate: `${SIMULATOR_ORIGIN}/market_chart?vs_currency={currency}&days={days}`,
  access: { hosts: new Set(), proxyOrigin: null },
};

/** The simulated price of one bitcoin at `time` (Unix seconds), in cents precision: the same for the same time. */
export function simulatedPrice(currency: PriceCurrency, time: number): number {
  const factor = WAVES.reduce((sum, { share, length }) => sum + share * Math.sin((2 * Math.PI * time) / length), 1);
  return Math.round(BASE_PRICE[currency] * factor * 100) / 100;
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
  constructor(private readonly now: () => number = Date.now) {}

  async getJson(url: URL): Promise<unknown> {
    const now = Math.floor(this.now() / 1000);
    return url.pathname === SIMULATED_PRICE_CONFIG.quoteUrl.pathname
      ? this.simplePrice(now)
      : this.marketChart(url.searchParams, now);
  }

  /** `simple/price`: the price of the current minute, so `price_tick` gets one row per minute and currency. */
  private simplePrice(now: number): unknown {
    const time = now - (now % MINUTE);
    const prices = PRICE_CURRENCIES.map((currency) => [currency, simulatedPrice(currency, time)]);
    return { bitcoin: { ...Object.fromEntries(prices), last_updated_at: time } };
  }

  /** `market_chart`: one point at the start of every step of the asked days, up to now. */
  private marketChart(query: URLSearchParams, now: number): unknown {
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
      return [time * 1000, simulatedPrice(currency, time)];
    });
    return { prices };
  }
}
