import { evmAction } from '../../src/evm/actions';
import type { EvmActionCall } from '../../src/evm/actions/evm-action';
import { encodeCall } from '../../src/evm/evm-abi';
import { EvmStoredFees, gasLimitOf, paymentPrice, replacementPrice } from '../../src/evm/evm-fees';
import type { Hex } from '../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../src/evm/evm-networks';
import { EvmBalanceRow, fundsOf, fundsText } from '../../src/evm/evm-open-versions';
import {
  EvmBalanceUnread,
  EvmEstimateInput,
  EvmOpenVersion,
  MAX_ESTIMATE_ROUNDS,
  availableOf,
  estimatePayment,
  missingFunds,
  reservedBy,
} from '../../src/evm/evm-payment';
import { EvmVersion, MAX_EVM_VERSIONS, possibleOf } from '../../src/evm/evm-payment-states';
import { signingHash, unsignedBytes } from '../../src/evm/evm-transaction';
import { EvmWake } from '../../src/sync/evm/evm-wake';
import { recipientOf } from './support/evm.fixtures';

const GWEI = 1_000_000_000n;
const COIN = 'Base:ETH';
const TOKEN = 'Base:USDC';
const CONTRACT: Hex = `0x${'83'.repeat(20)}`;
const FROM: Hex = `0x${'a1'.repeat(20)}`;
const TO = recipientOf('aaaaaa');

const fees = (rest: Partial<EvmStoredFees> = {}): EvmStoredFees => ({
  baseFee: 10n * GWEI,
  slow: 1n * GWEI,
  normal: 2n * GWEI,
  fast: 4n * GWEI,
  transferL1Fee: 0n,
  syncedAt: new Date(0),
  ...rest,
});

const open = (rest: Partial<EvmOpenVersion> = {}): EvmOpenVersion => ({
  nonce: 1n,
  action: 'transfer',
  result: { assetId: TOKEN, recipient: TO, amount: '30' },
  value: 0n,
  feeCeiling: 5n,
  ...rest,
});

describe('the price of a payment', () => {
  it('is that of `GET fees` for the choice, and one gas price on the legacy network', () => {
    expect(paymentPrice(EVM_NETWORKS.Base, fees(), 'slow')).toEqual({ maxFee: 21n * GWEI, priorityFee: GWEI });
    expect(paymentPrice(EVM_NETWORKS.BinanceSmartChain, fees(), 'fast')).toEqual({
      maxFee: 4n * GWEI,
      priorityFee: null,
    });
  });

  it('of a replacement is 12.5 % above the version before, rounded up, and never below the one of now for `fast`', () => {
    const before = { maxFee: 1_000n * GWEI + 1n, priorityFee: 100n * GWEI };
    expect(replacementPrice(EVM_NETWORKS.Base, fees(), 'slow', before)).toEqual({
      maxFee: 1_125n * GWEI + 2n,
      priorityFee: 112_500_000_000n,
    });
    const low = { maxFee: 1n, priorityFee: 1n };
    const fast = { maxFee: 24n * GWEI, priorityFee: 4n * GWEI };
    for (const choice of ['slow', 'normal', 'fast'] as const) {
      expect(replacementPrice(EVM_NETWORKS.Base, fees(), choice, low)).toEqual(fast);
    }
    // The choice counts where its price is the higher one.
    expect(replacementPrice(EVM_NETWORKS.Base, fees({ normal: 9n * GWEI }), 'normal', low).priorityFee).toBe(9n * GWEI);
    expect(
      replacementPrice(EVM_NETWORKS.BinanceSmartChain, fees(), 'slow', { maxFee: 8n * GWEI, priorityFee: null }),
    ).toEqual({ maxFee: 9n * GWEI, priorityFee: null });
  });

  it('of a replacement rises by at least one wei, also where the tip is zero and nobody offers one', () => {
    const quiet = fees({ slow: 0n, normal: 0n, fast: 0n });
    const network = { ...EVM_NETWORKS.Base, minPriorityFee: 0n };
    expect(replacementPrice(network, quiet, 'normal', { maxFee: 20n * GWEI, priorityFee: 0n })).toEqual({
      maxFee: 22_500_000_000n,
      priorityFee: 1n,
    });
    expect(replacementPrice(network, { ...quiet, baseFee: 0n }, 'fast', { maxFee: 0n, priorityFee: 0n })).toEqual({
      maxFee: 1n,
      priorityFee: 1n,
    });
  });

  it('has 20 % more gas than the estimate, rounded up, but for a plain transfer', () => {
    expect([21_000n, 21_001n, 52_000n].map(gasLimitOf)).toEqual([21_000n, 25_202n, 62_400n]);
  });
});

describe('the funds of an address', () => {
  it('are without what open payments take, of each nonce the version that takes most', () => {
    const versions = [
      open(),
      open({ feeCeiling: 9n }),
      open({ nonce: 2n, result: { assetId: COIN, recipient: TO, amount: '100' }, value: 100n }),
      // Its cancellation moves nothing, and its fee alone is less.
      open({ nonce: 2n, value: 0n, feeCeiling: 50n, result: { assetId: COIN, recipient: TO, amount: '100' } }),
    ];
    expect(Object.fromEntries(reservedBy(versions, COIN))).toEqual({ [TOKEN]: 30n, [COIN]: 9n + 105n });
    const funds = fundsOf({ assets: [balance(TOKEN, '20'), balance(COIN, '200')], open: [] }, COIN);
    const available = availableOf({ ...funds, open: versions });
    expect([TOKEN, COIN, 'Base:ZCHF'].map(available)).toEqual([0n, 86n, 0n]);
  });

  const balance = (id: string, amount: string | null, unread = false): EvmBalanceRow => ({ id, amount, unread });

  it.each<[string, EvmBalanceRow[], string[], string[]]>([
    ['a token that did not answer', [balance(COIN, '9'), balance(TOKEN, '20', true)], [COIN, 'Base:ZCHF'], [TOKEN]],
    ['the native coin, for all', [balance(COIN, '9', true), balance(TOKEN, '20')], [], [COIN, TOKEN, 'Base:ZCHF']],
    ['an address that was never read', [balance(COIN, null), balance(TOKEN, null)], [], [COIN, TOKEN]],
    ['an address without any row', [], [], [COIN, TOKEN]],
  ])('are not known for %s: what is stored is no evidence', (_name, assets, known, unknown) => {
    const available = availableOf(fundsOf({ assets, open: [] }, COIN));
    known.forEach((id) => expect(available(id)).toBeGreaterThanOrEqual(0n));
    unknown.forEach((id) => expect(() => available(id)).toThrow(EvmBalanceUnread));
  });

  it('are the same text only while nothing of them changed, whatever the order of the rows', () => {
    const row = (nonce: string, feeCeiling = '5') => ({
      nonce,
      action: 'transfer',
      result: { assetId: TOKEN, recipient: TO, amount: '30' },
      value: '0',
      feeCeiling,
    });
    const text = (assets: EvmBalanceRow[], versions: ReturnType<typeof row>[]) =>
      fundsText(fundsOf({ assets, open: versions }, COIN));
    const [coin, token] = [balance(COIN, '9'), balance(TOKEN, '20')];
    const same = text([coin, token], [row('1'), row('2')]);
    expect(text([token, coin], [row('2'), row('1')])).toBe(same);
    for (const other of [
      text([coin, token], [row('1')]),
      text([coin, token], [row('1'), row('2', '6')]),
      text([coin, balance(TOKEN, '19')], [row('1'), row('2')]),
      text([coin, balance(TOKEN, '20', true)], [row('1'), row('2')]),
    ]) {
      expect(other).not.toBe(same);
    }
  });

  it('say which asset is missing and how much, the fee always in the native coin', () => {
    const context = { nativeAssetId: COIN, available: (id: string) => (id === COIN ? 10n : 7n) };
    expect(missingFunds([{ assetId: TOKEN, amount: 7n }], 10n, context)).toBeNull();
    expect(missingFunds([{ assetId: TOKEN, amount: 8n }], 99n, context)).toEqual({
      code: 'InsufficientFunds',
      assetId: TOKEN,
      required: '8',
      available: '7',
      missing: '1',
    });
    expect(missingFunds([{ assetId: TOKEN, amount: 7n }], 12n, context)).toEqual({
      code: 'InsufficientFundsForFee',
      assetId: COIN,
      required: '12',
      available: '10',
      missing: '2',
    });
    expect(missingFunds([{ assetId: COIN, amount: 9n }], 4n, context)).toMatchObject({
      code: 'InsufficientFundsForFee',
      required: '13',
      missing: '3',
    });
  });
});

describe('the estimate of a payment', () => {
  const balance = 10n ** 18n;
  const input = (rest: Partial<EvmEstimateInput> = {}): EvmEstimateInput => ({
    network: EVM_NETWORKS.Base,
    chainId: 900_008_453n,
    from: FROM,
    nonce: 4n,
    price: { maxFee: 24n * GWEI, priorityFee: 4n * GWEI },
    kind: 'payment',
    action: 'transfer',
    params: { assetId: COIN, recipient: TO, amount: '1000' },
    replaced: null,
    ...rest,
  });
  const context = (native = balance) => ({
    nativeAssetId: COIN,
    available: (id: string) => (id === COIN ? native : 500n),
    contractOf: (id: string) => (id === TOKEN ? CONTRACT : null),
  });
  const ask = (gas: bigint, l1Fee = 0n) => ({
    gas: jest.fn(async (_call: EvmActionCall & { from: Hex }) => ({ gas })),
    l1DataFee: jest.fn(async (_bytes: number, _gas: bigint) => l1Fee),
  });

  it('has the call, its gas, the L1 data fee and the hash the device signs', async () => {
    const chain = ask(21_000n, 800n);
    const estimate = await estimatePayment(input(), context(), chain);
    const fields = {
      type: 'eip1559' as const,
      chainId: 900_008_453n,
      nonce: 4n,
      maxFee: 24n * GWEI,
      priorityFee: 4n * GWEI,
      gasLimit: 21_000n,
      to: TO,
      value: 1_000n,
      data: '0x' as Hex,
    };
    expect(estimate).toEqual({
      refusal: null,
      gasLimit: 21_000n,
      l1Fee: 800n,
      call: { to: TO, value: 1_000n, data: '0x' },
      result: { assetId: COIN, recipient: TO, amount: '1000' },
      signingHash: signingHash(fields),
    });
    expect(chain.gas.mock.calls).toEqual([[{ from: FROM, to: TO, value: 1_000n, data: '0x' }]]);
    expect(chain.l1DataFee.mock.calls).toEqual([[unsignedBytes(fields).length, 21_000n]]);
  });

  it('of a token calls its contract, and the coin pays only the fee', async () => {
    const params = { assetId: TOKEN, recipient: TO, amount: '500' };
    const call = { to: CONTRACT, value: 0n, data: encodeCall('transfer(address,uint256)', [TO, 500n]) };
    expect(await estimatePayment(input({ params }), context(), ask(52_000n))).toMatchObject({
      refusal: null,
      gasLimit: 62_400n,
      call,
    });
    const poor = await estimatePayment(input({ params }), context(5n), ask(52_000n));
    expect(poor).toEqual({
      refusal: {
        code: 'InsufficientFundsForFee',
        assetId: COIN,
        required: (62_400n * 24n * GWEI).toString(),
        available: '5',
        missing: (62_400n * 24n * GWEI - 5n).toString(),
      },
      gasLimit: 62_400n,
      l1Fee: 0n,
    });
  });

  it('of everything there is leaves the fee ceiling, or says what is missing for it', async () => {
    const params = { assetId: COIN, recipient: TO, amount: null as string | null };
    // The L1 data fee counts with 25 % on top.
    const ceiling = 21_000n * 24n * GWEI + 1_000n;
    const all = await estimatePayment(input({ params }), context(), ask(21_000n, 800n));
    expect(all).toMatchObject({ refusal: null, call: { value: balance - ceiling } });
    expect(await estimatePayment(input({ params }), context(ceiling), ask(21_000n, 800n))).toMatchObject({
      refusal: { code: 'InsufficientFundsForFee', required: (ceiling + 1n).toString(), missing: '1' },
    });
    const token = { assetId: TOKEN, recipient: TO, amount: null as string | null };
    expect(await estimatePayment(input({ params: token }), context(), ask(52_000n))).toMatchObject({
      result: { amount: '500' },
    });
  });

  describe('of everything there is, to a receiver that looks at the amount', () => {
    const params = { assetId: COIN, recipient: TO, amount: null as string | null };
    const PRICE = 24n * GWEI;
    /** A chain whose answer depends on the value of the call, and what it was asked. */
    const chain = (gasOf: (value: bigint) => { gas: bigint } | { refused: string }, l1Of = (_gas: bigint) => 0n) => {
      const values: bigint[] = [];
      return {
        values,
        gas: async ({ value }: EvmActionCall) => {
          values.push(value);
          return gasOf(value);
        },
        l1DataFee: async (_bytes: number, gas: bigint) => l1Of(gas),
      };
    };
    const estimate = (asked: ReturnType<typeof chain>) => estimatePayment(input({ params }), context(), asked);

    /** What the fee of a plain transfer leaves, the first amount the chain is asked about. */
    const isFirst = (value: bigint) => value > balance - 30_000n * PRICE;

    it('signs the gas the final amount needs, not that of the first one', async () => {
      const asked = chain((value) => ({ gas: isFirst(value) ? 30_000n : 60_000n }));
      const { refusal, gasLimit, call } = await estimate(asked);
      expect({ refusal, gasLimit }).toEqual({ refusal: null, gasLimit: 72_000n });
      expect(call.value).toBe(balance - 72_000n * PRICE);
      // What is signed is what the chain was asked about last.
      expect(asked.values).toEqual([balance - 21_000n * PRICE, balance - 36_000n * PRICE, call.value]);
    });

    it('never asks about the whole balance, which a receiver may refuse and nobody can send', async () => {
      const asked = chain((value) => (value === balance ? { refused: 'reverted' } : { gas: 21_000n }));
      expect(await estimate(asked)).toMatchObject({ refusal: null, call: { value: balance - 21_000n * PRICE } });
      // A plain transfer is settled with the first answer.
      expect(asked.values).toEqual([balance - 21_000n * PRICE]);
    });

    it('is refused when the receiver takes the first amount and not the final one', async () => {
      const asked = chain((value) => (isFirst(value) ? { gas: 30_000n } : { refused: 'reverted' }));
      expect(await estimate(asked)).toEqual({ refusal: { code: 'WouldRevert' }, gasLimit: null, l1Fee: null });
    });

    it('says that the fee is missing, not that it reverts, where not even the least fee is there', async () => {
      const poor = estimatePayment(
        input({ params }),
        context(21_000n * PRICE),
        chain(() => ({ refused: 'reverted' })),
      );
      expect(await poor).toMatchObject({ refusal: { code: 'InsufficientFundsForFee', missing: '1' }, gasLimit: null });
    });

    it('pays the higher fee of a speed-up from the amount, and never sends more than was confirmed', async () => {
      const amount = balance - 21_000n * 20n * GWEI;
      const replaced = {
        call: { to: TO, value: amount, data: '0x' as Hex },
        result: { ...params, amount: amount.toString() },
      };
      const speedUp = (native: bigint, gas: bigint) =>
        estimatePayment(
          input({ kind: 'speedUp', params, replaced }),
          context(native),
          chain(() => ({ gas })),
        );
      const less = balance - 21_000n * PRICE;
      expect(await speedUp(balance, 21_000n)).toMatchObject({
        refusal: null,
        call: { to: TO, value: less, data: '0x' },
        result: { amount: less.toString() },
      });
      // More came in since.
      for (const gas of [21_000n, 50_000n]) {
        expect(await speedUp(2n * balance, gas)).toMatchObject({ refusal: null, call: replaced.call });
      }
      expect(await speedUp(21_000n * PRICE, 21_000n)).toMatchObject({ refusal: { code: 'InsufficientFundsForFee' } });
    });

    it('is refused when amount and fee do not settle', async () => {
      // Each smaller amount needs more gas than the one before.
      let gas = 30_000n;
      const asked = chain(() => ({ gas: (gas += 10_000n) }));
      expect(await estimate(asked)).toMatchObject({ refusal: { code: 'WouldRevert' } });
      expect(asked.values).toHaveLength(MAX_ESTIMATE_ROUNDS);
    });

    it('covers the L1 data fee of the final gas limit, and keeps the larger limit when less is needed', async () => {
      const dearer = chain(
        (value) => ({ gas: isFirst(value) ? 30_000n : 60_000n }),
        (limit) => limit,
      );
      expect(await estimate(dearer)).toMatchObject({ refusal: null, gasLimit: 72_000n, l1Fee: 72_000n });
      const cheaper = chain((value) => ({ gas: isFirst(value) ? 60_000n : 30_000n }));
      expect(await estimate(cheaper)).toMatchObject({
        refusal: null,
        gasLimit: 72_000n,
        call: { value: balance - 72_000n * PRICE },
      });
      expect(cheaper.values).toHaveLength(2);
    });

    it('asks once about an amount that the fee does not change', async () => {
      const asked = chain(() => ({ gas: 30_000n }));
      await estimatePayment(input(), context(), asked);
      await estimatePayment(input({ params: { ...params, assetId: TOKEN } }), context(), asked);
      expect(asked.values).toEqual([1_000n, 0n]);
    });
  });

  it('holds the L1 share of Arbitrum, which is gas of the transaction itself', async () => {
    const arbitrum = (native: bigint) =>
      estimatePayment(
        input({ network: EVM_NETWORKS.Arbitrum, chainId: 900_042_161n }),
        context(native),
        // 21,000 to run it and the rest for its data on L1, as the nodes answer.
        ask(21_000n + 300_000n),
      );
    const ceiling = 385_200n * 24n * GWEI;
    expect(await arbitrum(ceiling + 1_000n)).toMatchObject({ refusal: null, gasLimit: 385_200n });
    expect(await arbitrum(ceiling + 999n)).toMatchObject({
      refusal: { code: 'InsufficientFundsForFee', required: (ceiling + 1_000n).toString(), missing: '1' },
    });
  });

  it('refuses what the balance does not cover before the chain is asked, and what would revert', async () => {
    const chain = ask(21_000n);
    expect(await estimatePayment(input(), context(999n), chain)).toMatchObject({
      refusal: { code: 'InsufficientFunds', missing: '1' },
      gasLimit: null,
    });
    expect(chain.gas).not.toHaveBeenCalled();
    const refused = { ...chain, gas: async () => ({ refused: 'reverted' }) };
    expect(await estimatePayment(input(), context(), refused)).toEqual({
      refusal: { code: 'WouldRevert' },
      gasLimit: null,
      l1Fee: null,
    });
    expect(chain.l1DataFee).not.toHaveBeenCalled();
  });

  it('of a speed-up keeps the call, and of a cancellation pays nothing to the own address', async () => {
    const result = { assetId: COIN, recipient: TO, amount: '777' };
    const replaced = { call: { to: TO, value: 777n, data: '0x' as Hex }, result };
    expect(await estimatePayment(input({ kind: 'speedUp', replaced }), context(), ask(21_000n))).toMatchObject({
      call: replaced.call,
      result,
    });
    const cancel = { call: { to: FROM, value: 0n, data: '0x' }, result };
    // Only its fee has to be there.
    const needed = 21_000n * 24n * GWEI;
    expect(await estimatePayment(input({ kind: 'cancel', replaced }), context(needed), ask(21_000n))).toMatchObject(
      cancel,
    );
  });
});

describe('the action of a payment', () => {
  it('is a transfer, and nothing else yet', () => {
    expect(evmAction('transfer').type).toBe('transfer');
    expect(() => evmAction('swap')).toThrow('the action swap of a payment is unknown');
  });

  it.each([
    { assetId: 5, recipient: TO, amount: '1' },
    { assetId: COIN, recipient: TO, amount: '-1' },
    { assetId: COIN, recipient: TO },
    { assetId: COIN, recipient: 'nobody', amount: '1' },
  ])('refuses stored parameters that are none: %j', (params) => {
    expect(() => evmAction('transfer').parse(params)).toThrow();
  });

  it('has an amount the fee decides only for everything there is of the native coin', () => {
    const leavesFee = (assetId: string, amount: string | null) =>
      evmAction('transfer').leavesFee({ assetId, recipient: TO, amount }, COIN);
    expect([leavesFee(COIN, null), leavesFee(COIN, '1'), leavesFee(TOKEN, null)]).toEqual([true, false, false]);
  });

  it('is proven for a token by its transfer, and for the coin by the success alone', () => {
    const result = { assetId: TOKEN, recipient: TO, amount: '5' };
    const call = { to: CONTRACT, value: 0n, data: '0xa9' as Hex };
    expect(evmAction('transfer').proof(result, call, FROM)).toEqual({
      contract: CONTRACT,
      from: FROM,
      to: TO,
      value: 5n,
    });
    expect(evmAction('transfer').proof(result, { to: TO, value: 5n, data: '0x' }, FROM)).toBeNull();
  });
});

describe('what can be done with a payment', () => {
  const version = (at: number, rest: Partial<EvmVersion> = {}): EvmVersion => ({
    version: at,
    kind: at === 0 ? 'payment' : 'speedUp',
    status: 'broadcast',
    height: null,
    ...rest,
  });
  const yes = { possible: true };
  const no = (reason: string) => ({ possible: false, reason });
  const both = (reason: string) => ({ speedUp: no(reason), cancel: no(reason) });
  const never = { speedUp: no('SpeedUpNotPossible'), cancel: no('PaymentNotCancellable') };
  const confirmed = { speedUp: no('PaymentAlreadyConfirmed'), cancel: no('PaymentConfirmed') };
  const many = Array.from({ length: MAX_EVM_VERSIONS }, (_, at) => version(at));

  it.each<[string, EvmVersion[], boolean, object]>([
    ['sent', [version(0)], false, { speedUp: yes, cancel: yes }],
    ['not signed yet', [], false, both('PaymentNotBroadcast')],
    ['queued', [version(0, { status: 'queued' })], false, both('PaymentNotBroadcast')],
    ['with a queued replacement', [version(0), version(1, { status: 'queued' })], false, both('PaymentNotBroadcast')],
    [
      'being cancelled',
      [version(0), version(1, { kind: 'cancel' })],
      false,
      { speedUp: no('CancelPending'), cancel: yes },
    ],
    ['being checked', [version(0, { nonceUsed: true }), version(1)], false, both('PaymentBeingChecked')],
    ['in a block', [version(0, { height: 5 }), version(1)], false, both('PaymentInBlock')],
    ['confirmed', [version(0, { status: 'confirmed' })], false, confirmed],
    ['reverted', [version(0, { status: 'reverted' })], false, both('PaymentReverted')],
    ['replaced', [version(0, { status: 'replaced' })], false, never],
    ['rejected', [], true, never],
    ['with a version missing', [version(0), version(2)], false, never],
    ['with as many versions as there can be', many, false, never],
    ['with one less', many.slice(1).map((one, at) => ({ ...one, version: at })), false, { speedUp: yes, cancel: yes }],
  ])('%s', (_name, versions, isRejected, expected) => {
    expect(possibleOf(versions, isRejected)).toEqual(expected);
  });
});

describe('the wake-up of a job', () => {
  afterEach(() => jest.useRealTimers());

  it('comes once, at the earliest moment named, and not after the stop', () => {
    jest.useFakeTimers();
    const wake = jest.fn();
    const timer = new EvmWake(wake);
    timer.in(5_000);
    timer.in(1_000);
    timer.in(3_000);
    jest.advanceTimersByTime(999);
    expect(wake).not.toHaveBeenCalled();
    jest.advanceTimersByTime(60_000);
    expect(wake).toHaveBeenCalledTimes(1);
    timer.in(-5);
    jest.advanceTimersByTime(0);
    expect(wake).toHaveBeenCalledTimes(2);
    timer.in(10);
    timer.stop();
    jest.advanceTimersByTime(60_000);
    expect(wake).toHaveBeenCalledTimes(2);
    timer.in(10);
    jest.advanceTimersByTime(10);
    expect(wake).toHaveBeenCalledTimes(3);
  });
});
