import { ChainService } from '../src/bitcoin/chain/chain.service';
import { ChainStore, FeeRow } from '../src/bitcoin/chain/chain.store';
import {
  FEE_RATE_ROUNDING_TOLERANCE,
  MAX_FEE_RATE_SAT_PER_VB,
  MIN_CUSTOM_FEE_RATE,
  NEXT_BLOCK_DEPTH_VB,
  customFeeRateLimits,
  isFeeHistogram,
  nextBlockFeeRate,
  roundUpRate,
} from '../src/bitcoin/fee-estimates';
import { WalletFeatures } from '../src/config/wallet-features';
import { isolatedConfig, walletCodeAsync } from './bitcoin-fixtures';
import { ACCOUNT, CHANGE, DESTINATION, RECEIVE } from './bitcoin-service.fixtures';
import { sendSetup } from './send/send.fixtures';
import { allFamiliesOn } from './wallet-families.fixtures';
import { featuresWith } from './wallet-features.fixtures';

const REGTEST = 'BitcoinRegtest';

const ON = () => featuresWith({ customFeeRate: true, nextBlockFee: true });
const OFF = () => featuresWith({ customFeeRate: true, nextBlockFee: false });

// An answer of electrs 0.12 to mempool.get_fee_histogram: one pair per power-of-two band, labelled with its highest
// whole rate (63: 32 to below 64 sat/vB, ..., 1: 1 to below 2, 0: below 1), every band below the first one listed.
const ELECTRS = [
  [63, 2_000],
  [31, 3_000],
  [15, 4_000],
  [7, 6_000],
  [3, 400_000],
  [1, 900_000],
  [0, 30_000_000],
];

describe('the next-block fee rate', () => {
  it('pays more than every transaction of the band at which the depth is reached', () => {
    // 2k + 3k + 4k = 9k vB pay 8 sat/vB or more; the band from 4 to below 8 reaches 10k: 8 sat/vB.
    expect(NEXT_BLOCK_DEPTH_VB).toBe(10_000);
    expect(nextBlockFeeRate(ELECTRS, 2)).toBe(8);
    // Exactly at the depth: the band that reaches it.
    expect(
      nextBlockFeeRate(
        [
          [15, 6_000],
          [7, 4_000],
          [3, 1],
        ],
        2,
      ),
    ).toBe(8);
    // The highest band alone reaches it.
    expect(
      nextBlockFeeRate(
        [
          [127, NEXT_BLOCK_DEPTH_VB],
          [63, 10],
        ],
        3,
      ),
    ).toBe(128);
  });

  it('never answers less than fast, and rounds like every rate', () => {
    expect(nextBlockFeeRate(ELECTRS, 9)).toBe(9);
    // A server with fractional labels: one above the label, rounded up like every rate (roundUpRate decides the step,
    // whole sat/vB or a fraction), never below the label + 1 less the rounding tolerance.
    for (const label of [7.03, 7.4]) {
      const rate = nextBlockFeeRate(
        [
          [label, 20_000],
          [3.2, 100_000],
        ],
        2,
      );
      expect(rate).toBe(roundUpRate(label + 1));
      expect(rate).toBeGreaterThanOrEqual(label + 1 - FEE_RATE_ROUNDING_TOLERANCE);
    }
  });

  it('takes a fractional fast rate as it is', () => {
    // The whole mempool is smaller than the depth: fast, also below 1 sat/vB.
    expect(
      nextBlockFeeRate(
        [
          [1, 500],
          [0, 2_000],
        ],
        0.3,
      ),
    ).toBe(0.3);
    expect(nextBlockFeeRate([], 0.1)).toBe(0.1);
    // The depth is reached in the band below 1 sat/vB: 1 sat/vB pays more than every transaction of it.
    expect(
      nextBlockFeeRate(
        [
          [1, 100],
          [0, 50_000],
        ],
        0.4,
      ),
    ).toBe(1);
    // fast above the band's rate wins: 2.7 against 2 for the band from 1 to below 2.
    expect(
      nextBlockFeeRate(
        [
          [3, 5_000],
          [1, 900_000],
        ],
        2.7,
      ),
    ).toBe(2.7);
  });

  it('follows a fee spike into the high bands', () => {
    // A congested mempool: 9,000 vB pay 128 sat/vB or more, the band from 64 to below 128 reaches the depth.
    expect(
      nextBlockFeeRate(
        [
          [511, 4_000],
          [255, 5_000],
          [127, 300_000],
          [63, 2_000_000],
        ],
        90,
      ),
    ).toBe(128);
    // A sparse top: one large transaction alone reaches the depth in the band from 16 to below 32.
    expect(
      nextBlockFeeRate(
        [
          [31, 60_000],
          [1, 3_000_000],
        ],
        2,
      ),
    ).toBe(32);
  });

  it('answers fast when the whole mempool is smaller than the depth, or empty', () => {
    expect(
      nextBlockFeeRate(
        [
          [7, 1_000],
          [0, 2_000],
        ],
        3,
      ),
    ).toBe(3);
    expect(nextBlockFeeRate([], 1)).toBe(1);
  });

  it('answers 1 when the depth is reached below 1 sat/vB and fast is 1', () => {
    expect(
      nextBlockFeeRate(
        [
          [1, 100],
          [0, 50_000],
        ],
        1,
      ),
    ).toBe(1);
  });

  it('never answers more than the bound of an explicit rate', () => {
    expect(
      nextBlockFeeRate(
        [
          [4095, 100_000],
          [2047, 300_000],
        ],
        2,
      ),
    ).toBe(MAX_FEE_RATE_SAT_PER_VB);
    expect(nextBlockFeeRate([], 4000)).toBe(MAX_FEE_RATE_SAT_PER_VB);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['an object', { 10: 1 }],
    ['a pair of three', [[10, 1, 2]]],
    ['a pair that is no list', [5]],
    ['a text rate', [['10', 1]]],
    ['a missing size', [[10, null]]],
    ['an infinite rate', [[Number.POSITIVE_INFINITY, 1]]],
    ['a NaN size', [[10, Number.NaN]]],
    ['a negative rate', [[-1, 1]]],
    ['a negative size', [[10, -1]]],
    [
      'rising rates',
      [
        [1, 10],
        [2, 10],
      ],
    ],
    [
      'a repeated rate',
      [
        [2, 10],
        [2, 10],
      ],
    ],
  ])('answers nothing for %s', (_, histogram) => {
    expect(isFeeHistogram(histogram)).toBe(false);
    expect(nextBlockFeeRate(histogram, 2)).toBeUndefined();
  });
});

describe('the wide bound of a custom fee rate', () => {
  it.each([0.1, 1, 2, 12, 5000])('is the relay minimum to 1000 whatever fast (%p) is', (fast) => {
    expect(customFeeRateLimits({ fast, normal: 1, slow: 1 }, true)).toEqual({
      min: MIN_CUSTOM_FEE_RATE,
      max: MAX_FEE_RATE_SAT_PER_VB,
    });
  });

  it('keeps the narrow bound without it', () => {
    expect(customFeeRateLimits({ fast: 1, normal: 1, slow: 1 }, false)).toEqual({ min: MIN_CUSTOM_FEE_RATE, max: 10 });
    expect(customFeeRateLimits({ fast: 1, normal: 1, slow: 1 })).toEqual({ min: MIN_CUSTOM_FEE_RATE, max: 10 });
  });
});

describe('GET fees with the feature nextBlockFee', () => {
  function chain(row: FeeRow | undefined, features?: WalletFeatures) {
    return new ChainService(
      isolatedConfig({ ENVIRONMENT: 'loc' }),
      { fees: async () => row } as unknown as ChainStore,
      allFamiliesOn(),
      features,
    );
  }
  const now = new Date('2026-12-15T12:00:00Z');
  // The depth is reached in the band from 4 to below 8 sat/vB: 8 sat/vB.
  const row: FeeRow = {
    estimates: { '1': 2, '6': 1, '144': 1 },
    syncedAt: new Date(now.getTime() - 1_000),
    mempoolHistogram: ELECTRS,
  };
  const before = {
    blockchain: REGTEST,
    source: 'sync',
    unit: 'sat/vB',
    rates: { fast: 2, normal: 1, slow: 1 },
    syncedAt: row.syncedAt.toISOString(),
    stale: false,
  };

  it('adds nextBlock and the wide custom bound while it is on', async () => {
    await expect(chain(row, ON()).fees(REGTEST, now)).resolves.toEqual({
      ...before,
      custom: { min: MIN_CUSTOM_FEE_RATE, max: 1000 },
      nextBlock: 8,
    });
  });

  it('adds nextBlock without custom while customFeeRate is off', async () => {
    const answer = await chain(row, featuresWith({ customFeeRate: false, nextBlockFee: true })).fees(REGTEST, now);
    expect(answer).toEqual({ ...before, nextBlock: 8 });
  });

  it('leaves nextBlock out while the row holds no histogram or a damaged one', async () => {
    for (const mempoolHistogram of [
      null,
      undefined,
      [
        [1, 1],
        [2, 1],
      ],
    ]) {
      const answer = await chain({ ...row, mempoolHistogram }, ON()).fees(REGTEST, now);
      expect(answer).toEqual({ ...before, custom: { min: MIN_CUSTOM_FEE_RATE, max: 1000 } });
      expect(Object.keys(answer)).not.toContain('nextBlock');
    }
  });

  it('takes the fallback fast rate as the floor without estimates', async () => {
    const empty: FeeRow = { estimates: {}, syncedAt: row.syncedAt, mempoolHistogram: [[1, 10]] };
    await expect(chain(empty, ON()).fees(REGTEST, now)).resolves.toMatchObject({
      source: 'fallback',
      rates: { fast: 3, normal: 2, slow: 1 },
      nextBlock: 3,
    });
    // Without any row the fallback has no histogram.
    const answer = await chain(undefined, ON()).fees(REGTEST, now);
    expect(answer).toMatchObject({ source: 'fallback', custom: { min: MIN_CUSTOM_FEE_RATE, max: 1000 } });
    expect(Object.keys(answer)).not.toContain('nextBlock');
  });

  it('answers as before the feature while it is off, or without features', async () => {
    await expect(chain(row, OFF()).fees(REGTEST, now)).resolves.toEqual({
      ...before,
      custom: { min: MIN_CUSTOM_FEE_RATE, max: 10 },
    });
    const without = await chain(row, undefined).fees(REGTEST, now);
    expect(without).toEqual(before);
  });

  it('still answers 503 FeeEstimatesUnavailable without estimates and fallback while it is on', async () => {
    expect(await walletCodeAsync(() => chain(undefined, ON()).fees('Bitcoin', now))).toEqual({
      status: 503,
      code: 'FeeEstimatesUnavailable',
    });
  });
});

describe('POST prepare with the wide custom bound', () => {
  function funded(features: WalletFeatures) {
    const context = sendSetup({ features });
    context.store.fund(1_000_000, 'a');
    context.store.synced(CHANGE);
    return context;
  }
  const dto = (feeRateSatPerVb: number) => ({
    addresses: [RECEIVE, CHANGE],
    changeAddress: CHANGE,
    destination: DESTINATION,
    // Above the fee of 1000 sat/vB (141,000 sats): a fee above the amount is refused (FeeExceedsAmount).
    amount: '400000',
    feeRateSatPerVb,
  });

  // The memory store holds the estimates { 1: 3, 6: 2, 144: 1 }: the narrow bound would be the relay minimum to 15.
  it('accepts a rate up to 1000 while it is on and answers the wide bound', async () => {
    for (const rate of [16, 100, 1000]) {
      await expect(funded(ON()).service.prepare(ACCOUNT, REGTEST, dto(rate))).resolves.toMatchObject({
        feeRate: rate,
        fee: 141 * rate,
        feeRateLimits: { min: MIN_CUSTOM_FEE_RATE, max: 1000 },
      });
    }
  });

  it('accepts the relay minimum and fractional rates within the wide bound while it is on', async () => {
    // 0.1 sat/vB of 141 vB is 14.1 sats, paid as 15; 250.5 sat/vB is 35,320.5 sats, paid as 35,321.
    for (const [rate, fee] of [
      [MIN_CUSTOM_FEE_RATE, 15],
      [250.5, 35_321],
    ]) {
      await expect(funded(ON()).service.prepare(ACCOUNT, REGTEST, dto(rate))).resolves.toMatchObject({
        feeRate: rate,
        fee,
        feeRateLimits: { min: MIN_CUSTOM_FEE_RATE, max: 1000 },
      });
    }
  });

  it('keeps 400 FeeRateChoiceInvalid above 1000 and 503 with stale estimates while it is on', async () => {
    const { service, store } = funded(ON());
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto(1001)))).toEqual({
      status: 400,
      code: 'FeeRateChoiceInvalid',
    });
    store.fees = undefined;
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto(100)))).toEqual({
      status: 503,
      code: 'FeeEstimatesStale',
    });
  });

  it('keeps the narrow bound while it is off', async () => {
    expect(await walletCodeAsync(() => funded(OFF()).service.prepare(ACCOUNT, REGTEST, dto(100)))).toEqual({
      status: 422,
      code: 'FeeRateOutOfRange',
    });
  });
});
