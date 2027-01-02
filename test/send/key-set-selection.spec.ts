import { HttpException } from '@nestjs/common';
import { DUST_THRESHOLD } from '../../src/bitcoin/bitcoin-network';
import type { BudgetedUtxo } from '../../src/bitcoin/bitcoin-send.service';
import { MAX_MULTISIG_INPUTS } from '../../src/bitcoin/coin-selection';
import { P2WSH_MULTISIG_SPEND } from '../../src/bitcoin/ultra/ultra-psbt';
import {
  ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES,
  selectForKeySet,
  selectFromLargest,
} from '../../src/bitcoin/ultra/ultra.service';

const coins = (count: number, value: number, previousBytes = 300, first = 0): BudgetedUtxo[] =>
  Array.from({ length: count }, (_value, index) => ({
    txid: (first + index).toString(16).padStart(64, '0'),
    vout: 0,
    value,
    address: `address-${first + index}`,
    confirmed: true,
    previousBytes,
  }));

const request = (amount: number | 'max') => ({
  amount,
  feeRate: 1,
  destinationScriptLength: 22,
  destinationDust: DUST_THRESHOLD.wpkh,
  spend: P2WSH_MULTISIG_SPEND,
  maxInputs: MAX_MULTISIG_INPUTS,
});

const select = (utxos: BudgetedUtxo[], amount: number | 'max') => selectForKeySet(utxos, request(amount));

function refusal(run: () => unknown): { code?: string; max?: number } {
  try {
    run();
  } catch (error) {
    return (error as HttpException).getResponse() as { code: string; max?: number };
  }
  return {};
}

// API-9: a payment spends at most as many outputs as `combine` verifies in one request.
describe('the coins of a payment of a key set', () => {
  it('spends as many outputs as one payment may have, and no more', () => {
    expect(select(coins(MAX_MULTISIG_INPUTS, 10_000), 'max').inputs).toHaveLength(MAX_MULTISIG_INPUTS);
    expect(refusal(() => select(coins(MAX_MULTISIG_INPUTS + 1, 10_000), 'max')).code).toBe('TooManyInputs');
  });

  it.each<[string, BudgetedUtxo[]]>([
    ['outputs of one size', coins(300, 10_000)],
    ['the largest outputs', [...coins(150, 5_000), ...coins(80, 50_000, 300, 150)]],
    // The largest ones have large previous transactions: the bytes end before the number of inputs.
    ['large previous transactions', coins(300, 10_000, ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES / 50)],
    [
      'the outputs with the small previous transactions',
      [...coins(60, 11_000, ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES / 20), ...coins(200, 10_000, 300, 60)],
    ],
  ])('names the highest amount one payment can send as max: %s', (_name, utxos) => {
    const all = utxos.reduce((sum, coin) => sum + coin.value, 0);
    const { code, max } = refusal(() => select(utxos, all - 100_000));
    expect(code).toBe('TooManyInputs');
    expect(max).toBeGreaterThan(0);
    expect(max).toBeLessThan(all);
    // A payment of exactly this amount goes through, one of much more does not.
    const selection = select(utxos, max as number);
    expect(selection.amount).toBe(max);
    expect(selection.inputs.length).toBeLessThanOrEqual(MAX_MULTISIG_INPUTS);
    expect(refusal(() => select(utxos, (max as number) + 60_000))).toMatchObject({ code: 'TooManyInputs', max });
  });

  it('names max also when everything is to be sent and too many outputs have small previous transactions', () => {
    const utxos = [...coins(60, 11_000, ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES / 20), ...coins(200, 10_000, 300, 60)];
    const { code, max } = refusal(() => select(utxos, 'max'));
    expect(code).toBe('TooManyInputs');
    expect(select(utxos, max as number).amount).toBe(max);
  });

  it('names no max when no payment goes through', () => {
    const { code, max } = refusal(() => select(coins(200, 10_000, ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES + 1), 'max'));
    expect(code).toBe('PsbtTooLarge');
    expect(max).toBeUndefined();
  });

  it('leaves every other refusal as it is', () => {
    expect(refusal(() => select(coins(2, 10_000), 1_000_000)).code).toBe('InsufficientFunds');
    expect(refusal(() => select(coins(2, 10_000), 10)).code).toBe('AmountBelowDust');
  });

  describe('from the largest outputs', () => {
    const LARGEST = MAX_MULTISIG_INPUTS + 1;
    // Largest first, as the database answers them.
    const falling = (count: number, previousBytes = 300): BudgetedUtxo[] =>
      coins(count, 0, previousBytes).map((coin, index) => ({ ...coin, value: 1_000_000 - index * 1_000 }));

    it.each([5_000, 1_500_000, 40_000_000, 90_000_000])('is the selection from all outputs: %d', (amount) => {
      const all = falling(600);
      const selection = selectFromLargest(all.slice(0, LARGEST), request(amount));
      expect(selection).toBeDefined();
      expect(selection).toEqual(select(all, amount));
    });

    it('is the selection of everything when the rest is not worth its fee', () => {
      const all = [...falling(60), ...coins(200, 20, 300, 60)];
      const selection = selectFromLargest(all.slice(0, LARGEST), request('max'));
      expect(selection?.inputs).toHaveLength(60);
      expect(selection?.inputs).toEqual(select(all, 'max').inputs);
      expect(selection?.amount).toBe(select(all, 'max').amount);
    });

    it.each<[string, BudgetedUtxo[], number | 'max']>([
      ['more outputs than one payment may have', falling(LARGEST), 'max'],
      ['an amount they do not cover', falling(LARGEST), 200_000_000],
      [
        'an output left out for its previous transaction',
        [...coins(1, 2_000_000, ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES + 1), ...coins(100, 1_000_000, 300, 1)],
        1_500_000,
      ],
    ])('leaves the decision to all outputs: %s', (_name, largest, amount) => {
      expect(selectFromLargest(largest, request(amount))).toBeUndefined();
    });

    it('hides no other error', () => {
      const broken = {
        ...coins(1, 10_000)[0],
        get previousBytes(): number {
          throw new Error('broken');
        },
      };
      expect(() => selectFromLargest([broken], request(1_000))).toThrow('broken');
    });
  });
});
