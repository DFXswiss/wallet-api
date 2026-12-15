import {
  addressKey,
  coinAmount,
  dfxState,
  fingerprint,
  matchHistory,
  ownDfxRows,
} from '../../../src/sync/dfx/history-matcher';
import type { DfxRow } from '../../../src/sync/dfx/dfx-parser';
import { OTHER_ADDRESS, OWN_ADDRESS, TXID, chainTx, dfxRow, matchOwn } from './fixtures';

const T = (time: string) => new Date(`2026-12-01T${time}:00.000Z`);

describe('history matcher', () => {
  it('shows a buy as one business transaction: bank payment, fiat paid, BTC received, status, and its payout', () => {
    const entries = matchOwn(
      [chainTx({ txId: TXID(1), received: 1_000_000n, fee: 300n, blockTime: T('11:00') })],
      [
        dfxRow({
          uid: 'B1',
          kind: 'buy',
          state: 'Completed',
          inputAmount: '1000',
          inputAsset: 'CHF',
          inputPaymentMethod: 'Bank',
          outputAmount: '0.01',
          outputAsset: 'BTC',
          outputNetwork: 'Bitcoin',
          outputPaymentMethod: 'Crypto',
          // DFX may answer a txid in another case than the chain data
          outputTxId: TXID(1).toUpperCase(),
          outputDate: T('12:00'),
          exchangeRate: '98000.5',
          rate: '100000',
          fees: { dfx: '9.9', network: '0.5', bank: '0', platform: '0', total: '10.4' },
          createdAt: T('10:00'),
        }),
      ],
    );
    expect(entries).toEqual([
      {
        id: 'd-B1',
        kind: 'buy',
        state: 'completed',
        time: T('10:00'),
        dfxUid: 'B1',
        entry: {
          id: 'd-B1',
          kind: 'buy',
          state: 'completed',
          time: '2026-12-01T10:00:00.000Z',
          legs: [{ assetId: 'Bitcoin:BTC', amount: '0.01', direction: 'in' }],
          fiatLegs: [{ currency: 'CHF', amount: '1000', direction: 'out' }],
          chainTxIds: [{ networkId: 'Bitcoin', txId: TXID(1) }],
          dfxReference: 'B1',
        },
        detail: {
          fees: [
            { kind: 'dfx', amount: '9.9', currency: 'CHF' },
            { kind: 'payoutNetwork', amount: '0.5', currency: 'CHF' },
          ],
          rates: [
            { from: 'CHF', to: 'Bitcoin:BTC', rate: '98000.5', kind: 'exchange' },
            { from: 'CHF', to: 'Bitcoin:BTC', rate: '100000', kind: 'final' },
          ],
          paymentMethod: 'bank',
          times: {
            created: '2026-12-01T10:00:00.000Z',
            updated: '2026-12-01T12:00:00.000Z',
            completed: '2026-12-01T12:00:00.000Z',
          },
          chainTransactions: [
            {
              networkId: 'Bitcoin',
              txId: TXID(1),
              direction: 'in',
              assetId: 'Bitcoin:BTC',
              amount: '0.01',
              synced: true,
              confirmed: true,
              blockTime: '2026-12-01T11:00:00.000Z',
            },
          ],
          dfx: { uid: 'B1', state: 'Completed', reason: null },
        },
      },
    ]);
  });

  it('merges the outgoing chain transaction of a sell with the sale and the bank payout', () => {
    const [entry, ...rest] = matchOwn(
      [chainTx({ txId: TXID(2), sent: 20_000_000n, received: 9_990_000n, fee: 10_000n })],
      [
        dfxRow({
          uid: 'S1',
          kind: 'sell',
          state: 'Completed',
          inputAmount: '0.1',
          inputAsset: 'BTC',
          inputNetwork: 'Bitcoin',
          inputPaymentMethod: 'Crypto',
          inputTxId: TXID(2),
          outputAmount: '9000',
          outputAsset: 'EUR',
          outputPaymentMethod: 'Bank',
          exchangeRate: '0.0000111',
        }),
      ],
    );
    expect(rest).toEqual([]);
    expect(entry.kind).toBe('sell');
    expect(entry.entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.1', direction: 'out' }]);
    expect(entry.entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '9000', direction: 'in' }]);
    expect(entry.detail.paymentMethod).toBe('bank');
    expect(entry.detail.fees).toEqual([{ kind: 'network', amount: '0.0001', assetId: 'Bitcoin:BTC' }]);
    expect(entry.detail.rates).toEqual([{ from: 'Bitcoin:BTC', to: 'EUR', rate: '0.0000111', kind: 'exchange' }]);
    expect(entry.detail.chainTransactions[0]).toMatchObject({ direction: 'out', amount: '0.1', synced: true });
    // completed without a payout date: the time of the newest confirmed chain transaction
    expect(entry.detail.times.completed).toBe('2026-12-01T11:00:00.000Z');
  });

  it('shows a swap of 1 BTC to 22 ETH as exactly one entry', () => {
    const entries = matchOwn(
      [chainTx({ txId: TXID(3), sent: 100_020_000n, fee: 20_000n })],
      [
        dfxRow({
          uid: 'W1',
          kind: 'swap',
          state: 'Completed',
          inputAmount: '1',
          inputAsset: 'BTC',
          inputNetwork: 'Bitcoin',
          inputTxId: TXID(3),
          outputAmount: '22',
          outputAsset: 'ETH',
          outputNetwork: 'Ethereum',
          outputTxId: '0xabc',
        }),
      ],
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe('swap');
    expect(entries[0].entry.legs).toEqual([
      { assetId: 'Bitcoin:BTC', amount: '1', direction: 'out' },
      { assetId: 'Ethereum:ETH', amount: '22', direction: 'in' },
    ]);
    expect(entries[0].entry.fiatLegs).toEqual([]);
    expect(entries[0].detail.paymentMethod).toBe('crypto');
    expect(entries[0].detail.chainTransactions).toEqual([
      expect.objectContaining({ networkId: 'Bitcoin', txId: TXID(3), direction: 'out', amount: '1', synced: true }),
      {
        networkId: 'Ethereum',
        txId: '0xabc',
        direction: 'in',
        assetId: 'Ethereum:ETH',
        amount: '22',
        synced: false,
        confirmed: false,
        blockTime: null,
      },
    ]);
  });

  it('counts the payment of a sell or swap once: as a send until DFX names it, then in the business transaction', () => {
    const payment = chainTx({ txId: TXID(4), sent: 10_010_000n, fee: 10_000n });
    const sell = {
      uid: 'S2',
      kind: 'sell' as const,
      state: 'WaitingForPayment',
      inputAmount: '0.1',
      inputAsset: 'BTC',
      inputNetwork: 'Bitcoin',
      outputAmount: '9000',
      outputAsset: 'EUR',
    };
    // sent by the wallet, not yet named by DFX: the send and the waiting sell, the 0.1 BTC only once
    const before = matchOwn([payment], [dfxRow(sell)]);
    expect(before.map((entry) => entry.kind).sort()).toEqual(['sell', 'send']);
    const waiting = before.find((entry) => entry.kind === 'sell')!;
    expect(waiting.entry.legs).toEqual([]);
    expect(waiting.entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '9000', direction: 'in' }]);
    expect(before.find((entry) => entry.kind === 'send')!.entry.legs).toEqual([
      { assetId: 'Bitcoin:BTC', amount: '0.1', direction: 'out' },
    ]);
    // named by DFX: one entry with the 0.1 BTC
    const after = matchOwn([payment], [dfxRow({ ...sell, state: 'PayoutInProgress', inputTxId: TXID(4) })]);
    expect(after).toHaveLength(1);
    expect(after[0].entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.1', direction: 'out' }]);
    // a swap request that was never paid shows no coins leaving
    const [unpaid] = matchOwn(
      [],
      [dfxRow({ ...sell, uid: 'W2', kind: 'swap', outputAsset: 'ETH', outputNetwork: 'Ethereum', outputAmount: '2' })],
    );
    expect(unpaid.entry.legs).toEqual([{ assetId: 'Ethereum:ETH', amount: '2', direction: 'in' }]);
  });

  it('merges a payout that reached the wallet before DFX named it into its buy, and no other transaction', () => {
    const buy = (uid: string, fields: Partial<DfxRow> = {}) =>
      dfxRow({
        uid,
        kind: 'buy',
        state: 'PayoutInProgress',
        inputAmount: '1000',
        inputAsset: 'CHF',
        outputAmount: '0.1',
        outputAsset: 'BTC',
        outputNetwork: 'Bitcoin',
        ...fields,
      });
    const entries = matchOwn(
      [
        // the payout of B2, still unconfirmed
        chainTx({ txId: TXID(40), received: 10_000_000n, status: 'mempool', blockTime: null, seenAt: T('12:00') }),
        // the same amount, but before every buy: a receive of its own
        chainTx({ txId: TXID(41), received: 10_000_000n, blockTime: T('09:00') }),
        // the amount of B3 on another network: a receive of its own
        chainTx({ txId: TXID(43), networkId: 'BitcoinTestnet4', received: 100_000_000n, blockTime: T('13:00') }),
        // the payout of B3
        chainTx({ txId: TXID(42), received: 100_000_000n, blockTime: T('13:00') }),
        // named by B5
        chainTx({ txId: TXID(44), received: 10_000_000n, blockTime: T('14:00') }),
      ],
      [
        buy('B3', { outputAmount: '1', createdAt: T('11:00') }),
        buy('B2'),
        // the amount of B2, but its payout went to the older B2, the other one is named and the third came before it
        buy('B4', { createdAt: T('10:30') }),
        buy('B5', { state: 'Completed', outputTxId: TXID(44) }),
        // amounts that fit no chain transaction
        buy('B6', { outputAmount: '0.123456789' }),
        buy('B7', { outputAmount: '0' }),
        buy('B8', { outputAmount: null }),
      ],
    );
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const b2 = byId.get('d-B2')!;
    expect(b2.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(40) }]);
    expect(b2.entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.1', direction: 'in' }]);
    expect(b2.detail.chainTransactions).toEqual([
      expect.objectContaining({ txId: TXID(40), direction: 'in', amount: '0.1', synced: true, confirmed: false }),
    ]);
    expect(byId.get('d-B3')!.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(42) }]);
    expect(byId.get('d-B5')!.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(44) }]);
    for (const uid of ['B4', 'B6', 'B7', 'B8']) {
      expect(byId.get(`d-${uid}`)!.entry.chainTxIds).toEqual([]);
    }
    const own = entries.filter((entry) => entry.dfxUid === null);
    expect(own.map((entry) => [entry.kind, entry.entry.chainTxIds[0].txId])).toEqual([
      ['receive', TXID(43)],
      ['receive', TXID(41)],
    ]);
  });

  it('keeps the amount of a spend positive when the account paid only part of its inputs, without a share of the fee', () => {
    const entries = matchOwn(
      [
        // the account's input is smaller than the fee of the whole transaction
        chainTx({ txId: TXID(50), sent: 1_000n, fee: 2_000n, blockTime: T('12:00') }),
        // the account's input pays exactly the fee: still something it sent, of a fee share it cannot know
        chainTx({ txId: TXID(51), sent: 2_000n, fee: 2_000n, blockTime: T('11:00') }),
        // the account funded the transaction: its amount is the outflow without the fee
        chainTx({ txId: TXID(52), sent: 10_000n, fee: 2_000n, blockTime: T('10:00') }),
      ],
      [],
    );
    expect(entries.map((entry) => [entry.kind, entry.entry.legs, entry.detail.fees])).toEqual([
      ['send', [{ assetId: 'Bitcoin:BTC', amount: '0.00001', direction: 'out' }], []],
      ['send', [{ assetId: 'Bitcoin:BTC', amount: '0.00002', direction: 'out' }], []],
      [
        'send',
        [{ assetId: 'Bitcoin:BTC', amount: '0.00008', direction: 'out' }],
        [{ kind: 'network', amount: '0.00002', assetId: 'Bitcoin:BTC' }],
      ],
    ]);
    expect(entries[0].detail.chainTransactions[0]).toMatchObject({ direction: 'out', amount: '0.00001' });
  });

  it('shows a spend that returned exactly what the account put in as self without a fee, never as a receive of nothing', () => {
    const entries = matchOwn(
      [
        // another party paid the fee, known or not
        chainTx({ txId: TXID(53), sent: 5_000n, received: 5_000n, fee: 300n, blockTime: T('12:00') }),
        chainTx({ txId: TXID(54), sent: 5_000n, received: 5_000n, blockTime: T('11:00') }),
      ],
      [],
    );
    expect(entries.map((entry) => [entry.kind, entry.entry.legs, entry.detail.fees])).toEqual([
      ['self', [], []],
      ['self', [], []],
    ]);
    expect(entries.map((entry) => entry.detail.chainTransactions[0])).toEqual([
      expect.objectContaining({ direction: 'self', amount: '0' }),
      expect.objectContaining({ direction: 'self', amount: '0' }),
    ]);
  });

  it('gives unnamed payouts of the same amount to the buys in time order, whatever the order of the stored rows', () => {
    const buy = (uid: string, createdAt: Date) =>
      dfxRow({
        uid,
        kind: 'buy',
        state: 'Completed',
        outputAmount: '0.1',
        outputAsset: 'BTC',
        outputNetwork: 'Bitcoin',
        createdAt,
      });
    const entries = matchOwn(
      [
        chainTx({ txId: TXID(46), received: 10_000_000n, blockTime: T('11:30') }),
        chainTx({ txId: TXID(45), received: 10_000_000n, blockTime: T('10:30') }),
      ],
      [buy('L2', T('11:00')), buy('L1', T('10:00'))],
    );
    expect(entries.map((entry) => [entry.id, entry.entry.chainTxIds.map((ref) => ref.txId)])).toEqual([
      ['d-L2', [TXID(46)]],
      ['d-L1', [TXID(45)]],
    ]);
  });

  it('merges one unnamed payout of several buys into each of them, only when it pays them exactly', () => {
    const buy = (uid: string, outputAmount: string, createdAt: Date, outputNetwork = 'Bitcoin') =>
      dfxRow({
        uid,
        kind: 'buy',
        state: 'PayoutInProgress',
        outputAmount,
        outputAsset: 'BTC',
        outputNetwork,
        createdAt,
      });
    const entries = matchOwn(
      [
        // pays P1 and P2 (0.01 + 0.02)
        chainTx({ txId: TXID(50), received: 3_000_000n, blockTime: T('12:00') }),
        // P3 and P4 make 0.025 only, P5 is on another network, P6 came later
        chainTx({ txId: TXID(51), received: 3_000_000n, blockTime: T('14:00') }),
        // P3, P4 and P6 make 0.065
        chainTx({ txId: TXID(52), received: 9_000_000n, blockTime: T('15:00') }),
        chainTx({ txId: TXID(53), received: 6_000_000n, blockTime: T('16:00') }),
      ],
      [
        buy('P2', '0.02', T('10:00')),
        buy('P1', '0.01', T('10:00')),
        buy('P3', '0.02', T('11:00')),
        buy('P4', '0.005', T('11:00')),
        buy('P5', '0.05', T('13:00'), 'BitcoinTestnet4'),
        buy('P6', '0.04', T('14:30')),
      ],
    );
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    expect(byId.get('d-P1')!.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(50) }]);
    expect(byId.get('d-P2')!.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(50) }]);
    expect(byId.get('d-P1')!.entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.01', direction: 'in' }]);
    for (const uid of ['P3', 'P4', 'P5', 'P6']) {
      expect(byId.get(`d-${uid}`)!.entry.chainTxIds).toEqual([]);
    }
    expect(entries.filter((entry) => entry.dfxUid === null).map((entry) => entry.entry.chainTxIds[0].txId)).toEqual([
      TXID(53),
      TXID(52),
      TXID(51),
    ]);
  });

  it('shows a pending buy before any delivery, and an unassigned bank deposit on its own', () => {
    const entries = matchOwn(
      [],
      [
        dfxRow({
          uid: 'P1',
          kind: 'buy',
          state: 'WaitingForPayment',
          inputAmount: '500',
          inputAsset: 'CHF',
          inputPaymentMethod: 'Instant',
          outputAmount: '0.005',
          outputAsset: 'BTC',
          outputNetwork: 'Bitcoin',
          createdAt: T('09:00'),
        }),
        dfxRow({
          uid: 'U1',
          kind: 'deposit',
          state: 'Unassigned',
          inputAmount: '250',
          inputAsset: 'EUR',
          inputPaymentMethod: 'Bank',
          createdAt: T('08:00'),
        }),
      ],
    );
    expect(entries.map((entry) => [entry.id, entry.kind, entry.state])).toEqual([
      ['d-P1', 'buy', 'pending'],
      ['d-U1', 'deposit', 'unassigned'],
    ]);
    expect(entries[0].entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.005', direction: 'in' }]);
    expect(entries[0].entry.chainTxIds).toEqual([]);
    expect(entries[0].detail.paymentMethod).toBe('instant');
    expect(entries[0].detail.times.completed).toBeNull();
    expect(entries[1].entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '250', direction: 'in' }]);
    expect(entries[1].entry.legs).toEqual([]);
  });

  it('answers the chain transactions of no business transaction as receive, send, and self', () => {
    const entries = matchOwn(
      [
        chainTx({ txId: TXID(4), received: 50_000n, blockTime: T('14:00') }),
        chainTx({ txId: TXID(5), sent: 100_000n, received: 40_000n, fee: 1_000n, blockTime: T('13:00') }),
        chainTx({ txId: TXID(6), sent: 100_000n, received: 99_000n, fee: 1_000n, blockTime: T('12:00') }),
        chainTx({ txId: TXID(7), received: 7n, status: 'mempool', blockTime: null, seenAt: T('15:00') }),
        chainTx({ txId: TXID(8), sent: 5_000n, status: 'mempool', blockTime: null, seenAt: T('11:00') }),
      ],
      [],
    );
    expect(entries.map((entry) => [entry.id, entry.kind, entry.state, entry.entry.time, entry.entry.legs])).toEqual([
      [
        `c-Bitcoin-${TXID(7)}`,
        'receive',
        'pending',
        '2026-12-01T15:00:00.000Z',
        [{ assetId: 'Bitcoin:BTC', amount: '0.00000007', direction: 'in' }],
      ],
      [
        `c-Bitcoin-${TXID(4)}`,
        'receive',
        'completed',
        '2026-12-01T14:00:00.000Z',
        [{ assetId: 'Bitcoin:BTC', amount: '0.0005', direction: 'in' }],
      ],
      [
        `c-Bitcoin-${TXID(5)}`,
        'send',
        'completed',
        '2026-12-01T13:00:00.000Z',
        [{ assetId: 'Bitcoin:BTC', amount: '0.00059', direction: 'out' }],
      ],
      [`c-Bitcoin-${TXID(6)}`, 'self', 'completed', '2026-12-01T12:00:00.000Z', []],
      [
        `c-Bitcoin-${TXID(8)}`,
        'send',
        'pending',
        '2026-12-01T11:00:00.000Z',
        // the fee of a transaction the sync has not stored yet is unknown: the whole amount counts as sent
        [{ assetId: 'Bitcoin:BTC', amount: '0.00005', direction: 'out' }],
      ],
    ]);
    const send = entries[2];
    expect(send.detail).toEqual({
      fees: [{ kind: 'network', amount: '0.00001', assetId: 'Bitcoin:BTC' }],
      rates: [],
      paymentMethod: null,
      times: {
        created: '2026-12-01T13:00:00.000Z',
        updated: '2026-12-01T10:59:00.000Z',
        completed: '2026-12-01T13:00:00.000Z',
      },
      chainTransactions: [expect.objectContaining({ direction: 'out', amount: '0.00059', confirmed: true })],
      dfx: null,
    });
    expect(entries[3].detail.fees).toEqual([{ kind: 'network', amount: '0.00001', assetId: 'Bitcoin:BTC' }]);
    expect(entries[3].detail.chainTransactions[0]).toMatchObject({ direction: 'self', amount: '0' });
    expect(entries[0].detail.times.completed).toBeNull();
    expect(entries[0].detail.fees).toEqual([]);
    expect(entries[0].detail.chainTransactions[0].blockTime).toBeNull();
  });

  it('counts one payout of several buys once: each buy names it, none adds a chain entry', () => {
    const buy = (uid: string, amount: string) =>
      dfxRow({
        uid,
        kind: 'buy',
        state: 'Completed',
        outputAmount: amount,
        outputAsset: 'BTC',
        outputNetwork: 'Bitcoin',
        outputTxId: TXID(9),
      });
    const entries = matchOwn(
      [chainTx({ txId: TXID(9), received: 3_000_000n })],
      [buy('B6', '0.01'), buy('B7', '0.02')],
    );
    expect(entries.map((entry) => entry.id)).toEqual(['d-B7', 'd-B6']);
    expect(entries.map((entry) => entry.entry.legs[0].amount)).toEqual(['0.02', '0.01']);
    expect(entries.every((entry) => entry.entry.chainTxIds[0].txId === TXID(9))).toBe(true);
    // the buy has no input in its row: no fiat leg, no rate, no fee unit
    expect(entries[0].entry.fiatLegs).toEqual([]);
    expect(entries[0].detail.rates).toEqual([]);
    expect(entries[0].detail.paymentMethod).toBeNull();
  });

  it('shows what went back of a returned sell and of a returned deposit, and nothing of the target', () => {
    const entries = matchOwn(
      [
        chainTx({ txId: TXID(10), sent: 5_000_000n, fee: 0n }),
        chainTx({ txId: TXID(11), received: 4_990_000n, blockTime: T('16:00') }),
      ],
      [
        dfxRow({
          uid: 'R1',
          kind: 'sell',
          state: 'Returned',
          inputAmount: '0.05',
          inputAsset: 'BTC',
          inputNetwork: 'Bitcoin',
          inputTxId: TXID(10),
          outputAmount: '4000',
          outputAsset: 'EUR',
          chargebackAmount: '0.0499',
          chargebackAsset: 'BTC',
          chargebackTxId: TXID(11),
          chargebackDate: T('16:30'),
        }),
        dfxRow({
          uid: 'R2',
          kind: 'deposit',
          state: 'Returned',
          inputAmount: '100',
          inputAsset: 'EUR',
          chargebackAmount: '99',
          chargebackAsset: 'EUR',
          createdAt: T('09:00'),
        }),
        dfxRow({
          uid: 'R3',
          kind: 'buy',
          state: 'Returned',
          inputAmount: '200',
          inputAsset: 'CHF',
          outputAsset: 'BTC',
          outputNetwork: 'Bitcoin',
          outputAmount: '0.002',
          chargebackAmount: '198',
          chargebackAsset: 'CHF',
          createdAt: T('08:00'),
        }),
      ],
    );
    expect(entries).toHaveLength(3);
    const [sell, deposit, buy] = entries;
    expect(sell.state).toBe('returned');
    expect(sell.entry.legs).toEqual([
      { assetId: 'Bitcoin:BTC', amount: '0.05', direction: 'out' },
      { assetId: 'Bitcoin:BTC', amount: '0.0499', direction: 'in' },
    ]);
    expect(sell.entry.fiatLegs).toEqual([]);
    expect(sell.entry.chainTxIds.map((ref) => ref.txId)).toEqual([TXID(10), TXID(11)]);
    expect(sell.detail.times.completed).toBe('2026-12-01T16:30:00.000Z');
    expect(sell.detail.times.updated).toBe('2026-12-01T16:30:00.000Z');
    // a chain transaction without a fee adds no fee
    expect(sell.detail.fees).toEqual([]);
    expect(deposit.entry.fiatLegs).toEqual([
      { currency: 'EUR', amount: '100', direction: 'in' },
      { currency: 'EUR', amount: '99', direction: 'out' },
    ]);
    expect(buy.entry.legs).toEqual([]);
    expect(buy.entry.fiatLegs).toEqual([
      { currency: 'CHF', amount: '200', direction: 'out' },
      { currency: 'CHF', amount: '198', direction: 'in' },
    ]);
    expect(buy.detail.times.completed).toBeNull();
  });

  it('shows a referral reward and a payout DFX reported on a network the wallet does not sync', () => {
    const [entry] = matchOwn(
      [],
      [
        dfxRow({
          uid: 'F1',
          kind: 'referral',
          state: 'PayoutInProgress',
          reason: null,
          outputAmount: '0.001',
          outputAsset: 'BTC',
          outputNetwork: 'Bitcoin',
          outputTxId: TXID(12),
        }),
      ],
    );
    expect(entry.kind).toBe('referral');
    expect(entry.state).toBe('processing');
    expect(entry.entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.001', direction: 'in' }]);
    expect(entry.detail.paymentMethod).toBe('crypto');
    expect(entry.detail.chainTransactions).toEqual([
      expect.objectContaining({ txId: TXID(12), synced: false, amount: '0.001', direction: 'in' }),
    ]);
    expect(entry.detail.dfx).toEqual({ uid: 'F1', state: 'PayoutInProgress', reason: null });
  });

  it('keeps a failed buy to what was paid, and handles rows without assets', () => {
    const entries = matchOwn(
      [],
      [
        dfxRow({
          uid: 'X1',
          kind: 'buy',
          state: 'Failed',
          reason: 'KycRejected',
          inputAmount: '10',
          inputAsset: 'CHF',
          inputPaymentMethod: 'Teleport',
          outputAmount: '0.0001',
          outputAsset: 'BTC',
          outputNetwork: 'Bitcoin',
          // an unknown network of a chain reference without an asset
          outputTxId: 'tx-1',
          outputDate: new Date('2026-12-01T10:00:00.000Z'),
        }),
        dfxRow({ uid: 'X2', kind: 'sell', state: 'Created', inputTxId: 'tx-2', inputNetwork: 'Solana' }),
        dfxRow({ uid: 'X3', kind: 'swap', state: 'Stopped', inputAmount: '0', inputAsset: 'USDT' }),
      ],
    );
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const failed = byId.get('d-X1')!;
    expect(failed.state).toBe('failed');
    expect(failed.entry.legs).toEqual([]);
    expect(failed.entry.fiatLegs).toEqual([{ currency: 'CHF', amount: '10', direction: 'out' }]);
    expect(failed.detail.paymentMethod).toBeNull();
    expect(failed.detail.dfx?.reason).toBe('KycRejected');
    // a payout date that is not later than the creation keeps the creation as the last change
    expect(failed.detail.times.updated).toBe('2026-12-01T10:00:00.000Z');
    const created = byId.get('d-X2')!;
    expect(created.state).toBe('pending');
    expect(created.detail.chainTransactions).toEqual([
      expect.objectContaining({
        networkId: 'Solana',
        txId: 'tx-2',
        assetId: 'Solana:?',
        amount: null,
        direction: 'out',
      }),
    ]);
    expect(created.detail.paymentMethod).toBeNull();
    const stopped = byId.get('d-X3')!;
    expect(stopped.state).toBe('failed');
    // an input asset without a network is answered as a currency; a zero amount adds no leg
    expect(stopped.entry.fiatLegs).toEqual([]);
  });

  it('answers a confirmed transaction whose block time is not stored yet without a completion time', () => {
    const [entry] = matchOwn([chainTx({ txId: TXID(31), received: 1n, blockTime: null })], []);
    expect(entry.state).toBe('completed');
    expect(entry.detail.times.completed).toBeNull();
    expect(entry.entry.time).toBe('2026-12-01T10:59:00.000Z');
  });

  it('names a chain transaction a business transaction refers to twice only once', () => {
    const [entry] = matchOwn(
      [chainTx({ txId: TXID(30), sent: 2_000n, received: 1_000n, fee: 0n })],
      [
        dfxRow({
          uid: 'W2',
          kind: 'swap',
          state: 'Completed',
          inputNetwork: 'Bitcoin',
          inputTxId: TXID(30),
          outputNetwork: 'Bitcoin',
          outputTxId: TXID(30),
        }),
      ],
    );
    expect(entry.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(30) }]);
  });

  it('maps every DFX state', () => {
    expect(
      ['Completed', 'Failed', 'Stopped', 'Returned', 'Unassigned', 'Created', 'WaitingForPayment', 'KycRequired'].map(
        dfxState,
      ),
    ).toEqual(['completed', 'failed', 'failed', 'returned', 'unassigned', 'pending', 'pending', 'processing']);
  });

  it('writes satoshis as coin amounts', () => {
    expect(coinAmount(0n)).toBe('0');
    expect(coinAmount(100_000_000n)).toBe('1');
    expect(coinAmount(123_456_789n)).toBe('1.23456789');
    expect(coinAmount(-50n)).toBe('-0.0000005');
  });

  it('orders entries of the same time by id, and fingerprints their content', () => {
    const one = chainTx({ txId: TXID(20), received: 1n });
    const two = chainTx({ txId: TXID(21), received: 1n });
    const entries = matchOwn([one, two], []);
    expect(entries.map((entry) => entry.id)).toEqual([`c-Bitcoin-${TXID(21)}`, `c-Bitcoin-${TXID(20)}`]);
    expect(matchOwn([two, one], []).map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id));
    expect(fingerprint(entries)).toBe(fingerprint(matchOwn([two, one], [])));
    expect(fingerprint(entries)).not.toBe(fingerprint(matchOwn([one], [])));
  });
});

describe('history matcher: only the DFX transactions of the wallet', () => {
  // A BTC wallet whose DFX account also buys and sells XMR for another address (DFXswiss/wallet-api#166).
  const xmrBuy = dfxRow({
    uid: 'XMRBUY',
    kind: 'buy',
    state: 'Completed',
    inputAmount: '500',
    inputAsset: 'CHF',
    inputPaymentMethod: 'Bank',
    inputAddress: null,
    outputAmount: '2.5',
    outputAsset: 'XMR',
    outputNetwork: 'Monero',
    outputTxId: 'f'.repeat(64),
    outputAddress: OTHER_ADDRESS,
    createdAt: new Date('2026-12-01T09:00:00.000Z'),
  });
  const xmrSell = dfxRow({
    uid: 'XMRSELL',
    kind: 'sell',
    state: 'Completed',
    inputAmount: '1',
    inputAsset: 'XMR',
    inputNetwork: 'Monero',
    inputTxId: 'e'.repeat(64),
    inputAddress: OTHER_ADDRESS,
    outputAmount: '200',
    outputAsset: 'CHF',
    outputPaymentMethod: 'Bank',
    createdAt: new Date('2025-11-25T09:00:00.000Z'),
  });
  const btcBuy = dfxRow({
    uid: 'BTCBUY',
    kind: 'buy',
    state: 'Completed',
    inputAmount: '100',
    inputAsset: 'CHF',
    inputAddress: null,
    outputAmount: '0.001',
    outputAsset: 'BTC',
    outputNetwork: 'Bitcoin',
    outputAddress: OWN_ADDRESS,
  });

  it('leaves out the business transactions of other addresses of the DFX account', () => {
    const own = chainTx({ txId: TXID(40), received: 7n });
    const entries = matchHistory([own], [xmrBuy, xmrSell, btcBuy], [], [OWN_ADDRESS]);
    expect(entries.map((entry) => entry.id).sort()).toEqual(['c-Bitcoin-' + TXID(40), 'd-BTCBUY']);
  });

  it('keeps a DFX transaction that names a chain transaction of the wallet, whatever its addresses', () => {
    const sell = dfxRow({
      uid: 'S9',
      kind: 'sell',
      state: 'Completed',
      inputAsset: 'BTC',
      inputNetwork: 'Bitcoin',
      inputTxId: TXID(41),
      inputAddress: null,
    });
    const paid = chainTx({ txId: TXID(41), sent: 1_000n });
    expect(matchHistory([paid], [sell], [], []).map((entry) => entry.id)).toEqual(['d-S9']);
    // the same row without the wallet's chain transaction is not the wallet's
    expect(matchHistory([], [sell], [], [])).toEqual([]);
  });

  it('keeps a row whose list of sender addresses holds an address of the wallet', () => {
    const swap = (inputAddress: string) =>
      dfxRow({ uid: 'W', kind: 'swap', state: 'Completed', inputNetwork: 'Bitcoin', inputAddress });
    expect(ownDfxRows([swap(`${OTHER_ADDRESS}, ${OWN_ADDRESS.toUpperCase()}`)], [], [OWN_ADDRESS])).toHaveLength(1);
    expect(ownDfxRows([swap(`${OTHER_ADDRESS},${OWN_ADDRESS}x`)], [], [OWN_ADDRESS])).toEqual([]);
    expect(ownDfxRows([swap(' , ')], [], [OWN_ADDRESS])).toEqual([]);
  });

  it('leaves out a row without an address that names none of the wallet chain transactions', () => {
    const deposit = dfxRow({ uid: 'D1', kind: 'deposit', state: 'Unassigned', inputAddress: null });
    const stored = { ...btcBuy, uid: 'OLD', outputAddress: null };
    expect(matchHistory([], [deposit, stored], [], [OWN_ADDRESS])).toEqual([]);
  });

  it('never takes a chain transaction of the wallet as the payout of another address', () => {
    // An XMR-like buy of another address with the same native amount must not swallow the wallet's own receive.
    const foreign = { ...btcBuy, uid: 'FOREIGN', outputAddress: 'bc1qanotherwalletofthedfxaccount00000000000' };
    const receive = chainTx({ txId: TXID(42), received: 100_000n, seenAt: new Date('2026-12-01T10:30:00.000Z') });
    const entries = matchHistory([receive], [foreign], [], [OWN_ADDRESS]);
    expect(entries.map((entry) => [entry.id, entry.kind])).toEqual([[`c-Bitcoin-${TXID(42)}`, 'receive']]);
  });

  it('makes no entry for the fiat balance movements of a business transaction of another address', () => {
    const settled = {
      id: 'm1',
      type: 'BuySettled' as const,
      currency: 'CHF' as const,
      amount: -50_000n,
      orderId: 'o1',
      transactionUid: 'XMRBUY',
      created: new Date('2026-12-01T09:00:00.000Z'),
    };
    expect(matchHistory([], [xmrBuy], [settled], [OWN_ADDRESS])).toEqual([]);
  });

  it('keeps a bank deposit to the fiat balance that a movement of the balance names', () => {
    const deposit = dfxRow({
      uid: 'TX1',
      kind: 'deposit',
      state: 'Completed',
      inputAmount: '200',
      inputAsset: 'EUR',
      inputAddress: null,
    });
    const credited = {
      id: 'd1',
      type: 'DepositCredited' as const,
      currency: 'EUR' as const,
      amount: 20_000n,
      orderId: null,
      transactionUid: 'TX1',
      created: new Date('2026-12-01T10:00:00.000Z'),
    };
    const [entry, ...rest] = matchHistory([], [deposit], [credited], [OWN_ADDRESS]);
    expect(rest).toEqual([]);
    expect(entry.id).toBe('d-TX1');
    expect(entry.detail.fiatMovements?.map((movement) => movement.id)).toEqual(['d1']);
    // also when the movement names it as its order
    expect(
      matchHistory([], [deposit], [{ ...credited, orderId: 'TX1', transactionUid: null }], []).map((e) => e.id),
    ).toEqual(['d-TX1']);
    // without a movement that names it, a row of no address is still none of the wallet's
    expect(matchHistory([], [deposit], [{ ...credited, transactionUid: 'OTHER' }], [OWN_ADDRESS])).toEqual([
      expect.objectContaining({ kind: 'deposit', dfxUid: null }),
    ]);
    // a row with a crypto side needs an address or a chain transaction of the wallet, also when a movement names it
    const xmrFromBalance = { ...xmrBuy, uid: 'TX1' };
    expect(matchHistory([], [xmrFromBalance], [credited], [OWN_ADDRESS])).toEqual([]);
  });

  it('compares addresses by the rules of their chain', () => {
    const evm = '0x52908400098527886E0F7030069857D2E4169EE7';
    expect(addressKey(evm)).toBe(addressKey(evm.toLowerCase()));
    expect(addressKey('BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ')).toBe('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
    // a bech32 address in mixed case is no valid form and is compared as it is
    expect(addressKey('bc1QAR0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq')).toBe('bc1QAR0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
    // base58 (legacy Bitcoin, Monero): the case is part of the address
    expect(addressKey('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2')).toBe('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2');
    expect(addressKey(' 1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2 ')).toBe('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2');

    const row = (outputAddress: string) =>
      dfxRow({ uid: 'E', kind: 'buy', state: 'Completed', inputAddress: null, outputAddress });
    expect(ownDfxRows([row(evm.toLowerCase())], [], [evm])).toHaveLength(1);
    expect(ownDfxRows([row(OWN_ADDRESS.toUpperCase())], [], [OWN_ADDRESS])).toHaveLength(1);
    expect(ownDfxRows([row(OTHER_ADDRESS.toLowerCase())], [], [OTHER_ADDRESS])).toHaveLength(0);
    expect(ownDfxRows([row('1bvbmseystwetqtfn5au4m4gfg7xjanvn2')], [], ['1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'])).toEqual(
      [],
    );
  });
});
