import { createHash } from 'node:crypto';
import { SPARK_ASSET_ID, StoredSparkPayment, matchHistory, sparkEntryId } from '../../../src/sync/dfx/history-matcher';
import { TXID, chainTx } from './fixtures';

// The payments of the Spark wallet in the merged history (README.md, "DFX history"): one entry each, in the same list
// as the chain and DFX entries, in time order; a send carries its fee, a failed payment shows nothing that moved.

const T = (time: string) => new Date(`2026-12-01T${time}:00.000Z`);

function payment(patch: Partial<StoredSparkPayment> = {}): StoredSparkPayment {
  return {
    id: 'p1',
    direction: 'receive',
    method: 'lightning',
    status: 'completed',
    amountSats: 1000n,
    feeSats: 0n,
    paidAt: T('10:00'),
    updatedAt: T('10:01'),
    invoice: 'lnbc10u1pexample',
    address: null,
    description: 'Coffee',
    ...patch,
  };
}

describe('Spark payments in the history matcher', () => {
  it('lists a received Lightning payment as a receive of BTC on Spark, with what it names', () => {
    expect(matchHistory([], [], [], [], [payment()])).toEqual([
      {
        id: sparkEntryId('p1'),
        kind: 'receive',
        state: 'completed',
        time: T('10:00'),
        dfxUid: null,
        entry: {
          id: sparkEntryId('p1'),
          kind: 'receive',
          state: 'completed',
          time: '2026-12-01T10:00:00.000Z',
          legs: [{ assetId: 'Spark:BTC', amount: '0.00001', direction: 'in' }],
          fiatLegs: [],
          chainTxIds: [],
          dfxReference: null,
        },
        detail: {
          fees: [],
          rates: [],
          paymentMethod: null,
          times: {
            created: '2026-12-01T10:00:00.000Z',
            updated: '2026-12-01T10:01:00.000Z',
            completed: '2026-12-01T10:00:00.000Z',
          },
          chainTransactions: [],
          dfx: null,
          spark: {
            paymentId: 'p1',
            method: 'lightning',
            invoice: 'lnbc10u1pexample',
            address: null,
            description: 'Coffee',
          },
        },
      },
    ]);
    expect(SPARK_ASSET_ID).toBe('Spark:BTC');
  });

  it('lists a send with its amount out and its fee as the network fee of the wallet', () => {
    const [entry] = matchHistory([], [], [], [], [payment({ direction: 'send', amountSats: 2000n, feeSats: 3n })]);
    expect(entry.kind).toBe('send');
    expect(entry.entry.legs).toEqual([{ assetId: 'Spark:BTC', amount: '0.00002', direction: 'out' }]);
    expect(entry.detail.fees).toEqual([{ kind: 'network', amount: '0.00000003', assetId: 'Spark:BTC' }]);
  });

  it('names no fee of a receive, and none of a send without one', () => {
    expect(matchHistory([], [], [], [], [payment({ feeSats: 5n })])[0].detail.fees).toEqual([]);
    expect(matchHistory([], [], [], [], [payment({ direction: 'send', feeSats: 0n })])[0].detail.fees).toEqual([]);
  });

  it('shows nothing that moved for a failed payment, and no completion time', () => {
    const [entry] = matchHistory([], [], [], [], [payment({ direction: 'send', status: 'failed', feeSats: 2n })]);
    expect([entry.state, entry.entry.legs, entry.detail.fees, entry.detail.times.completed]).toEqual([
      'failed',
      [],
      [],
      null,
    ]);
  });

  it('shows a pending payment with its amount and without a completion time', () => {
    const [entry] = matchHistory([], [], [], [], [payment({ status: 'pending' })]);
    expect(entry.state).toBe('pending');
    expect(entry.entry.legs).toHaveLength(1);
    expect(entry.detail.times.completed).toBeNull();
  });

  it('shows no leg of nothing for a payment of zero sats', () => {
    expect(matchHistory([], [], [], [], [payment({ amountSats: 0n })])[0].entry.legs).toEqual([]);
  });

  it('puts the payments into the one list with the chain transactions, newest first', () => {
    const entries = matchHistory(
      [chainTx({ txId: TXID(1), received: 5000n, blockTime: T('11:00') })],
      [],
      [],
      [],
      [payment({ id: 'early', paidAt: T('10:00') }), payment({ id: 'late', paidAt: T('12:00') })],
    );
    expect(entries.map((entry) => entry.id)).toEqual([
      sparkEntryId('late'),
      `c-Bitcoin-${TXID(1)}`,
      sparkEntryId('early'),
    ]);
  });

  it('gives each payment a stable id that fits the ids of the history, whatever the id of the payment', () => {
    const id = 'payment:with/any characters and a long tail '.repeat(10);
    expect(sparkEntryId(id)).toBe(`s-${createHash('sha256').update(id).digest('base64url')}`);
    expect(sparkEntryId(id)).toMatch(/^[a-z]-[A-Za-z0-9_-]{1,200}$/);
    expect(sparkEntryId('a')).not.toBe(sparkEntryId('b'));
  });

  it('adds nothing without Spark payments', () => {
    expect(matchHistory([], [], [], [])).toEqual([]);
  });
});
