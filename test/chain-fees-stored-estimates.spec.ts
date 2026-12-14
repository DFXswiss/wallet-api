import { storedEstimates } from '../src/bitcoin/bitcoin-send.service';
import { ChainService } from '../src/bitcoin/chain/chain.service';
import { ChainStore } from '../src/bitcoin/chain/chain.store';
import { feeRatesFromEstimates } from '../src/bitcoin/fee-estimates';
import { isolatedConfig, walletCodeAsync } from './bitcoin-fixtures';
import { allFamiliesOn } from './wallet-families.fixtures';

const SYNCED_AT = new Date('2026-12-01T10:00:05.000Z');

/** `ChainService` over one stored `btc_fee_estimate` row. */
function serviceWith(estimates: unknown): ChainService {
  const store = { fees: async () => ({ estimates, syncedAt: SYNCED_AT }) };
  return new ChainService(isolatedConfig({ ENVIRONMENT: 'loc' }), store as unknown as ChainStore, allFamiliesOn());
}

// `GET fees` shows the rates a prepare with `fast`, `normal`, or `slow` uses: both read the row through
// `storedEstimates`, which leaves out every entry that is no positive target with a positive rate. The sync service
// stores such an entry, for example 0 for an Electrum answer below 0.0005 sat/vB (it rounds to whole sat/kvB), or
// null for one too large for a number (JSON has no Infinity).
describe('GET fees reads the stored estimates as prepare does', () => {
  it.each([
    ['a rate of 0', { '1': 0, '2': 20, '6': 10, '144': 4 }, { fast: 20, normal: 10, slow: 4 }],
    ['a rate of null', { '1': null, '6': 7, '144': 3 }, { fast: 7, normal: 7, slow: 3 }],
    ['a negative rate', { '1': -5, '3': 12, '144': 2 }, { fast: 12, normal: 2, slow: 2 }],
    ['a rate that is text', { '1': '50', '6': 6, '144': 1 }, { fast: 6, normal: 6, slow: 1 }],
  ])('leaves out %s', async (_name, estimates, expected) => {
    const prepareRates = feeRatesFromEstimates(storedEstimates(estimates));
    expect(prepareRates).toEqual(expected);
    const fees = await serviceWith(estimates).fees('Bitcoin', SYNCED_AT);
    expect(fees).toEqual({
      blockchain: 'Bitcoin',
      source: 'sync',
      unit: 'sat/vB',
      rates: expected,
      syncedAt: SYNCED_AT.toISOString(),
      stale: false,
    });
  });

  it('answers as without estimates when no entry is usable, as prepare does', async () => {
    const estimates = { '1': 0, '6': null };
    expect(feeRatesFromEstimates(storedEstimates(estimates))).toBeUndefined();
    expect(await walletCodeAsync(() => serviceWith(estimates).fees('Bitcoin', SYNCED_AT))).toEqual({
      status: 503,
      code: 'FeeEstimatesUnavailable',
    });
    expect(await serviceWith(estimates).fees('BitcoinRegtest', SYNCED_AT)).toEqual({
      blockchain: 'BitcoinRegtest',
      source: 'fallback',
      unit: 'sat/vB',
      rates: { fast: 3, normal: 2, slow: 1 },
      syncedAt: SYNCED_AT.toISOString(),
      stale: false,
    });
  });
});
