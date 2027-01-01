import {
  assertSwapOffered,
  historyWithSwaps,
  parsePaymentSwap,
  sameSwap,
  storedSwap,
} from '../../src/swap/payment-swap';
import { walletCodeAsync } from '../bitcoin-fixtures';

// README.md "Swap": the swap a payment pays, as the prepare and the send take it and the answers give it back.
const SWAP = { orderUid: 'Q0000000000000201', targetAssetId: 'Ethereum:ETH', targetAmount: '0.0123' };

describe('the swap of a payment', () => {
  it('takes the three fields of a swap', () => {
    expect(parsePaymentSwap(SWAP, 'Bitcoin:BTC')).toEqual(SWAP);
    for (const targetAmount of ['1', '0.000000000000000001', '1000000']) {
      expect(parsePaymentSwap({ ...SWAP, targetAmount }, 'Bitcoin:BTC')).toEqual({ ...SWAP, targetAmount });
    }
  });

  it('takes a target DFX offers now with at most the decimals it has', async () => {
    const targets = { targetDecimals: async (id: string) => ({ 'Ethereum:ETH': 18, 'Spark:BTC': 8, 'T:0': 0 })[id] };
    const offered = (targetAssetId: string, targetAmount: string) => () =>
      assertSwapOffered({ ...SWAP, targetAssetId, targetAmount }, targets);
    const refused = { status: 400, code: 'SwapInvalid' };
    await expect(offered('Ethereum:ETH', '0.000000000000000001')()).resolves.toBeUndefined();
    await expect(offered('Spark:BTC', '0.00000001')()).resolves.toBeUndefined();
    await expect(offered('T:0', '7')()).resolves.toBeUndefined();
    expect(await walletCodeAsync(offered('Spark:BTC', '0.000000010'))).toEqual(refused);
    expect(await walletCodeAsync(offered('T:0', '7.0'))).toEqual(refused);
    expect(await walletCodeAsync(offered('Ethereum:NONE', '1'))).toEqual(refused);
    // Without the offer of the swap module no target is offered.
    expect(await walletCodeAsync(() => assertSwapOffered(SWAP, undefined))).toEqual(refused);
  });

  it.each([
    ['no object', 'Q1'],
    ['null', null],
    ['a list', [SWAP]],
    ['another key', { ...SWAP, amount: '1' }],
    ['no order', { targetAssetId: SWAP.targetAssetId, targetAmount: SWAP.targetAmount }],
    ['an order that is no uid', { ...SWAP, orderUid: 'a b' }],
    ['an order that is no string', { ...SWAP, orderUid: 7 }],
    ['a target that is no asset id', { ...SWAP, targetAssetId: 'ETH' }],
    ['the paid asset as target', { ...SWAP, targetAssetId: 'Bitcoin:BTC' }],
    ['an amount as number', { ...SWAP, targetAmount: 0.0123 }],
    ['an amount of zero', { ...SWAP, targetAmount: '0.000' }],
    ['a leading zero', { ...SWAP, targetAmount: '01' }],
    ['nineteen decimals', { ...SWAP, targetAmount: '0.0000000000000000001' }],
  ])('refuses %s with 400 SwapInvalid', async (_label, value) => {
    expect(await walletCodeAsync(async () => parsePaymentSwap(value, 'Bitcoin:BTC'))).toEqual({
      status: 400,
      code: 'SwapInvalid',
    });
  });

  it('reads a stored swap back, and none for nothing or a broken row', () => {
    expect(storedSwap(SWAP)).toEqual(SWAP);
    expect(storedSwap(null)).toBeNull();
    expect(storedSwap(undefined)).toBeNull();
    expect(storedSwap({ orderUid: 'Q1' })).toBeNull();
  });

  it('compares two swaps by every field', () => {
    expect(sameSwap(null, null)).toBe(true);
    expect(sameSwap(SWAP, { ...SWAP })).toBe(true);
    expect(sameSwap(SWAP, null)).toBe(false);
    for (const other of [{ orderUid: 'Q2' }, { targetAssetId: 'Bitcoin:BTC' }, { targetAmount: '1' }]) {
      expect(sameSwap(SWAP, { ...SWAP, ...other })).toBe(false);
    }
  });

  it('names the swap on the history rows of its payment only', () => {
    const rows = [
      { txid: 'a', netAmount: -26_043 },
      { txid: 'b', netAmount: 5_000 },
    ];
    expect(historyWithSwaps(rows, new Map([['a', SWAP]]))).toEqual([{ ...rows[0], swap: SWAP }, rows[1]]);
    expect(historyWithSwaps(rows, new Map())).toEqual(rows);
  });
});
