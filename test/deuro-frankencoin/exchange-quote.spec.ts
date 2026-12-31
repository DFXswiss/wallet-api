import { proceedsFor, sharesFor, spotPrice } from '../../src/deuro-frankencoin/equity-math';
import {
  ExchangeRoute,
  QuoteRefusal,
  SLIPPAGE_BPS,
  largestAmount,
  quoteExchange,
} from '../../src/deuro-frankencoin/exchange-quote';

const ONE = 10n ** 18n;

// Ethereum mainnet at block 26744281: equity() of ZCHF and totalSupply() of FPS, and what the contract answered there.
const STATE = { equity: 3749470758246899516121859n, totalSupply: 8495386643587633223381n };
const SHARES_FOR_1000_ZCHF = 752919581922014451n;
const PROCEEDS_FOR_1_FPS = 1319934151445070688290n;
const PRICE = 1324061251906770474102n;

describe('the arithmetic of the contract Equity', () => {
  it('gives the answers of the deployed contract', () => {
    expect(sharesFor(STATE, 1000n * ONE)).toBe(SHARES_FOR_1000_ZCHF);
    expect(proceedsFor(STATE, ONE)).toBe(PROCEEDS_FOR_1_FPS);
    expect(spotPrice(STATE)).toBe(PRICE);
  });

  it('gives 1000 FPS for the first deposit, at a price of 1', () => {
    expect(sharesFor({ equity: 0n, totalSupply: 0n }, 1000n * ONE)).toBe(1000n * ONE);
    expect(sharesFor({ equity: 999n * ONE, totalSupply: ONE }, ONE)).toBe(1000n * ONE);
    expect(spotPrice({ equity: 0n, totalSupply: 0n })).toBe(ONE);
  });

  it('takes the root also of a purchase far above the reserve', () => {
    // After the fee the reserve grows 27 times, so the supply triples; the root is exact to 12 digits.
    const shares = sharesFor({ equity: 997_000n * ONE, totalSupply: 1000n * ONE }, 26_000_000n * ONE);
    const difference = shares - 2000n * ONE;
    expect(difference < 0n ? -difference : difference).toBeLessThan(10n ** 10n);
  });

  it('sells no more FPS than fit in uint96', () => {
    // With almost that many FPS one ZCHF still fits; 30 % more reserve would need about 9 % more FPS.
    const state = { equity: 10_000n * ONE, totalSupply: 2n ** 96n - 10n ** 27n };
    expect(sharesFor(state, ONE)).toBeGreaterThan(0n);
    expect(sharesFor(state, 3_000n * ONE)).toBeNull();
  });

  it('always keeps more than one FPS', () => {
    expect(proceedsFor(STATE, STATE.totalSupply - ONE)).toBeNull();
    expect(proceedsFor(STATE, STATE.totalSupply - ONE - 1n)).toBeLessThan(STATE.equity);
  });
});

describe('the quote of an exchange', () => {
  it('of ZCHF to FPS names the result, the minimum, the fee and the price effect', () => {
    expect(quoteExchange('zchfToFps', 1000n * ONE, STATE)).toEqual({
      quote: {
        route: 'zchfToFps',
        amount: 1000n * ONE,
        expected: SHARES_FOR_1000_ZCHF,
        minimum: 749154984012404378n,
        fee: 3n * ONE,
        spotPrice: PRICE,
        priceEffectPpm: 3098n,
      },
      refusal: null,
    });
  });

  it.each<ExchangeRoute>(['fpsToZchf', 'wfpsToZchf'])('of %s is that of the sale of the FPS', (route) => {
    expect(quoteExchange(route, ONE, STATE)).toEqual({
      quote: {
        route,
        amount: ONE,
        expected: PROCEEDS_FOR_1_FPS,
        minimum: 1313334480687845334848n,
        fee: 3n * 10n ** 15n,
        spotPrice: PRICE,
        priceEffectPpm: 3118n,
      },
      refusal: null,
    });
  });

  it.each<ExchangeRoute>(['fpsToWfps', 'wfpsToFps'])('of %s is one to one, whatever the reserve', (route) => {
    expect(quoteExchange(route, 5n, { equity: 0n, totalSupply: 0n })).toEqual({
      quote: { route, amount: 5n, expected: 5n, minimum: 5n, fee: 0n, spotPrice: null, priceEffectPpm: 0n },
      refusal: null,
    });
  });

  it('has a largest amount for a sale only, which is still quoted', () => {
    const largest = largestAmount('fpsToZchf', STATE);
    expect(largest).toBe(largestAmount('wfpsToZchf', STATE));
    expect(quoteExchange('fpsToZchf', largest, STATE).refusal).toBeNull();
    expect(quoteExchange('fpsToZchf', largest + 1n, STATE).refusal).toBe('amountTooLarge');
    expect(largestAmount('fpsToZchf', { ...STATE, totalSupply: ONE })).toBe(0n);
    for (const route of ['zchfToFps', 'fpsToWfps', 'wfpsToFps'] as const) {
      expect(largestAmount(route, STATE)).toBeNull();
    }
  });

  it('shows a larger effect on the price for a larger order', () => {
    const effect = (route: ExchangeRoute, amount: bigint) => quoteExchange(route, amount, STATE).quote.priceEffectPpm;
    expect(effect('zchfToFps', 100_000n * ONE)).toBeGreaterThan(effect('zchfToFps', 1000n * ONE));
    expect(effect('fpsToZchf', 100n * ONE)).toBeGreaterThan(effect('fpsToZchf', ONE));
    // A sale of two units is rounded in favour of the seller.
    expect(effect('fpsToZchf', 2n)).toBe(0n);
  });

  it('keeps an effect on the price exact that no number of JavaScript holds', () => {
    const state = { equity: 1000n * ONE, totalSupply: ONE };
    const amount = 10n ** 40n;
    const { expected, priceEffectPpm } = quoteExchange('zchfToFps', amount, state).quote;
    expect(priceEffectPpm).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER));
    // The least integer that is not below the effect.
    const full = 3n * state.equity * expected;
    const excess = (amount * state.totalSupply - full) * 1_000_000n;
    expect(priceEffectPpm * full).toBeGreaterThanOrEqual(excess);
    expect((priceEffectPpm - 1n) * full).toBeLessThan(excess);
  });

  it('lowers the minimum by the slippage the request names', () => {
    const minimum = (bps: number) => quoteExchange('fpsToZchf', ONE, STATE, bps).quote.minimum;
    expect(minimum(SLIPPAGE_BPS.max)).toBe((PROCEEDS_FOR_1_FPS * 95n) / 100n);
    expect(minimum(SLIPPAGE_BPS.min)).toBe((PROCEEDS_FOR_1_FPS * 999n) / 1000n);
  });

  it.each([0, 9, 501, 10.5, NaN])('refuses a slippage of %s', (bps) => {
    expect(() => quoteExchange('fpsToZchf', ONE, STATE, bps)).toThrow('The slippage is out of its range');
  });

  it.each<[ExchangeRoute, bigint, typeof STATE, QuoteRefusal]>([
    ['zchfToFps', 0n, STATE, 'amountTooSmall'],
    ['fpsToWfps', 0n, STATE, 'amountTooSmall'],
    ['zchfToFps', 1n, STATE, 'amountTooSmall'],
    ['fpsToZchf', 1n, STATE, 'amountTooSmall'],
    ['fpsToZchf', STATE.totalSupply, STATE, 'amountTooLarge'],
    ['zchfToFps', 2n ** 256n - 1n, STATE, 'amountTooLarge'],
    ['zchfToFps', ONE, { ...STATE, equity: 1000n * ONE - 1n }, 'reserveTooLow'],
    ['zchfToFps', ONE, { ...STATE, totalSupply: 0n }, 'reserveTooLow'],
  ])('refuses %s of %s', (route, amount, state, refusal) => {
    expect(quoteExchange(route, amount, state)).toEqual({ quote: null, refusal });
  });
});
