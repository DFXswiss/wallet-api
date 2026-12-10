import type { StoredFiatMovement } from '../../../src/fiat/fiat-history';
import { fiatEntryId, fingerprint, matchHistory } from '../../../src/sync/dfx/history-matcher';
import { TXID, chainTx, dfxRow } from './fixtures';

const T = (day: number, hour = 10) => new Date(Date.UTC(2026, 11, day, hour));

const mv = (
  id: string,
  type: StoredFiatMovement['type'],
  amount: bigint,
  created: Date,
  fields: Partial<StoredFiatMovement> = {},
): StoredFiatMovement => ({
  id,
  type,
  currency: 'EUR',
  amount,
  orderId: null,
  transactionUid: null,
  created,
  ...fields,
});

/** The id check of `wallet_history_entry` (migration DfxHistory1798950000000). */
const ENTRY_ID = /^[a-z]-[A-Za-z0-9_-]{1,200}$/;

describe('history matcher with the movements of the fiat balances', () => {
  it('makes an independent deposit an entry of its own, with its movement in the detail', () => {
    const deposit = mv('d1', 'DepositCredited', 15_000n, T(1), { transactionUid: 'TX1' });
    const [entry] = matchHistory([], [], [deposit]);
    const id = fiatEntryId('fiat:movement:d1');
    expect(id).toMatch(ENTRY_ID);
    expect(id).toMatch(/^f-[A-Za-z0-9_-]{43}$/);
    expect(entry).toEqual({
      id,
      kind: 'deposit',
      state: 'completed',
      time: T(1),
      dfxUid: null,
      entry: {
        id,
        kind: 'deposit',
        state: 'completed',
        time: '2026-12-01T10:00:00.000Z',
        legs: [],
        fiatLegs: [{ currency: 'EUR', amount: '150.00', direction: 'in' }],
        chainTxIds: [],
        dfxReference: 'TX1',
      },
      detail: {
        fees: [],
        rates: [],
        paymentMethod: 'bank',
        times: {
          created: '2026-12-01T10:00:00.000Z',
          updated: '2026-12-01T10:00:00.000Z',
          completed: '2026-12-01T10:00:00.000Z',
        },
        chainTransactions: [],
        dfx: null,
        fiatMovements: [
          {
            id: 'd1',
            type: 'DepositCredited',
            currency: 'EUR',
            amount: '150.00',
            direction: 'in',
            time: T(1).toISOString(),
          },
        ],
      },
    });
  });

  it('makes a buy from the balance, a sale into it, and a payout each one entry, a pending one with its status', () => {
    const movements = [
      mv('r1', 'BuyReserved', 5_000n, T(2), { orderId: 'o1' }),
      mv('s1', 'BuySettled', -3_000n, T(3), { orderId: 'o1' }),
      mv('x1', 'BuyReservationReleased', 2_000n, T(4), { orderId: 'o1' }),
      mv('p1', 'SaleProceedsCredited', 45_050n, T(5), { currency: 'CHF', transactionUid: 'S9' }),
      mv('q1', 'PayoutReserved', 10_000n, T(6), { orderId: 'o2' }),
      mv('q2', 'PayoutSent', -10_000n, T(7), { orderId: 'o2' }),
      mv('w1', 'PayoutReserved', 2_500n, T(8), { orderId: 'o3' }),
    ];
    const entries = matchHistory([], [], movements);
    expect(entries.map((entry) => [entry.kind, entry.state, entry.entry.fiatLegs, entry.entry.dfxReference])).toEqual([
      ['payout', 'processing', [{ currency: 'EUR', amount: '25.00', direction: 'out' }], 'o3'],
      ['payout', 'completed', [{ currency: 'EUR', amount: '100.00', direction: 'out' }], 'o2'],
      ['sell', 'completed', [{ currency: 'CHF', amount: '450.50', direction: 'in' }], 'S9'],
      ['buy', 'completed', [{ currency: 'EUR', amount: '30.00', direction: 'out' }], 'o1'],
    ]);
    const [pending, payout, sale, buy] = entries;
    expect(pending.detail.times).toEqual({ created: T(8).toISOString(), updated: T(8).toISOString(), completed: null });
    expect(pending.detail.paymentMethod).toBe('bank');
    expect(payout.detail.times).toEqual({
      created: T(6).toISOString(),
      updated: T(7).toISOString(),
      completed: T(7).toISOString(),
    });
    expect(sale.detail.paymentMethod).toBeNull();
    expect(buy.detail.paymentMethod).toBeNull();
    expect(buy.id).toBe(fiatEntryId('fiat:order:FiatBuy:o1'));
    expect(buy.detail.fiatMovements).toEqual([
      { id: 'r1', type: 'BuyReserved', currency: 'EUR', amount: '50.00', direction: 'out', time: T(2).toISOString() },
      { id: 's1', type: 'BuySettled', currency: 'EUR', amount: '30.00', direction: 'out', time: T(3).toISOString() },
      {
        id: 'x1',
        type: 'BuyReservationReleased',
        currency: 'EUR',
        amount: '20.00',
        direction: 'in',
        time: T(4).toISOString(),
      },
    ]);
    expect(buy.entry.legs).toEqual([]);
    expect(buy.entry.chainTxIds).toEqual([]);
    expect(
      entries.every((entry) => ENTRY_ID.test(entry.id) && entry.dfxUid === null && entry.detail.dfx === null),
    ).toBe(true);
  });

  it('updates a pending payout once it is sent, and shows a returned one as returned', () => {
    const reserved = mv('q1', 'PayoutReserved', 10_000n, T(6), { orderId: 'o2' });
    const [before] = matchHistory([], [], [reserved]);
    const [sent] = matchHistory([], [], [reserved, mv('q2', 'PayoutSent', -10_000n, T(7), { orderId: 'o2' })]);
    const [returned] = matchHistory([], [], [reserved, mv('q3', 'PayoutReturned', 10_000n, T(9), { orderId: 'o2' })]);
    // the same entry, with the state of its latest movement
    expect(new Set([before.id, sent.id, returned.id]).size).toBe(1);
    expect([before.state, sent.state, returned.state]).toEqual(['processing', 'completed', 'returned']);
    expect(returned.detail.times.completed).toBe(T(9).toISOString());
    expect(returned.detail.fiatMovements?.map((movement) => movement.direction)).toEqual(['out', 'in']);
    // a returned payout shows what came back, not only money leaving
    expect(returned.entry.fiatLegs).toEqual([
      { currency: 'EUR', amount: '100.00', direction: 'out' },
      { currency: 'EUR', amount: '100.00', direction: 'in' },
    ]);
    expect(sent.entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '100.00', direction: 'out' }]);
    expect(fingerprint([before])).not.toBe(fingerprint([sent]));
  });

  it('shows what came back to the balance on a failed or returned DFX entry paid from it, never twice', () => {
    const failed = dfxRow({ uid: 'B1', kind: 'buy', state: 'Failed', inputAmount: '50', inputAsset: 'EUR' });
    const returned = dfxRow({
      uid: 'B2',
      kind: 'buy',
      state: 'Returned',
      inputAmount: '40',
      inputAsset: 'EUR',
      chargebackAmount: '40',
      chargebackAsset: 'EUR',
      createdAt: T(5),
    });
    const movements = [
      mv('r1', 'BuyReserved', 5_000n, T(2), { orderId: 'B1' }),
      mv('x1', 'BuyReservationReleased', 5_000n, T(3), { orderId: 'B1' }),
      mv('r2', 'BuyReserved', 4_000n, T(5), { orderId: 'B2' }),
      mv('x2', 'BuyReservationReleased', 4_000n, T(6), { orderId: 'B2' }),
    ];
    const entries = matchHistory([], [failed, returned], movements);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    expect(byId.get('d-B1')?.entry.fiatLegs).toEqual([
      { currency: 'EUR', amount: '50', direction: 'out' },
      { currency: 'EUR', amount: '50.00', direction: 'in' },
    ]);
    // DFX reports the chargeback in EUR already: no second `in` leg
    expect(byId.get('d-B2')?.entry.fiatLegs).toEqual([
      { currency: 'EUR', amount: '40', direction: 'out' },
      { currency: 'EUR', amount: '40', direction: 'in' },
    ]);
    // a completed DFX entry gets no such leg
    const completed = matchHistory([], [{ ...failed, state: 'Completed' }], movements.slice(0, 2));
    expect(completed[0].entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '50', direction: 'out' }]);
  });

  it('gives a movement to the DFX entry it names, with one order id and two DFX uids', () => {
    const sale = (uid: string, day: number) =>
      dfxRow({ uid, kind: 'sell', state: 'Completed', outputAmount: '100', outputAsset: 'EUR', createdAt: T(day) });
    const movements = [
      mv('p1', 'SaleProceedsCredited', 10_000n, T(3), { orderId: 'o1', transactionUid: 'S1' }),
      mv('p2', 'SaleProceedsCredited', 25_000n, T(4), { orderId: 'o1', transactionUid: 'S2' }),
    ];
    const entries = matchHistory([], [sale('S1', 2), sale('S2', 3)], movements);
    expect(entries.map((entry) => [entry.id, entry.detail.fiatMovements?.map((movement) => movement.id)])).toEqual([
      ['d-S2', ['p2']],
      ['d-S1', ['p1']],
    ]);
  });

  it.each([
    ['the settling movement', 's1'],
    ['the release', 'x1'],
  ])('never splits an order into an entry of its own and the DFX entry when only %s names the uid', (_case, naming) => {
    const buy = dfxRow({ uid: 'B1', kind: 'buy', state: 'Completed', inputAmount: '30', inputAsset: 'EUR' });
    const movements = [
      mv('r1', 'BuyReserved', 5_000n, T(2), { orderId: 'o1' }),
      mv('s1', 'BuySettled', -3_000n, T(3), { orderId: 'o1' }),
      mv('x1', 'BuyReservationReleased', 2_000n, T(4), { orderId: 'o1' }),
    ].map((movement) => (movement.id === naming ? { ...movement, transactionUid: 'B1' } : movement));
    const entries = matchHistory([], [buy], movements);
    expect(entries.map((entry) => entry.id)).toEqual(['d-B1']);
    expect(entries[0].entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '30', direction: 'out' }]);
    expect(entries[0].detail.fiatMovements?.map((movement) => movement.id)).toEqual(['r1', 's1', 'x1']);
  });

  it('keeps one merged entry for an order the history shows as a DFX business transaction, with its movements', () => {
    const buy = dfxRow({
      uid: 'B1',
      kind: 'buy',
      state: 'Completed',
      inputAmount: '30',
      inputAsset: 'EUR',
      outputAmount: '0.0003',
      outputAsset: 'BTC',
      outputNetwork: 'Bitcoin',
      outputTxId: TXID(1),
      createdAt: T(2),
    });
    const sell = dfxRow({
      uid: 'S1',
      kind: 'sell',
      state: 'Completed',
      inputAmount: '0.005',
      inputAsset: 'BTC',
      inputNetwork: 'Bitcoin',
      outputAmount: '450.5',
      outputAsset: 'EUR',
      createdAt: T(4),
    });
    const other = dfxRow({ uid: 'R1', kind: 'referral', state: 'Completed', createdAt: T(1) });
    const movements = [
      // joined by the order id
      mv('r1', 'BuyReserved', 3_000n, T(2), { orderId: 'B1' }),
      mv('s1', 'BuySettled', -3_000n, T(3), { orderId: 'B1' }),
      // joined by the transaction uid
      mv('p1', 'SaleProceedsCredited', 45_050n, T(5), { orderId: 'o9', transactionUid: 'S1' }),
      // not merged: an entry of its own
      mv('d1', 'DepositCredited', 1_000n, T(6)),
    ];
    const chain = [chainTx({ txId: TXID(1), received: 30_000n, blockTime: T(3, 12) })];
    const entries = matchHistory(chain, [buy, sell, other], movements);
    expect(entries.map((entry) => entry.id)).toEqual([fiatEntryId('fiat:movement:d1'), 'd-S1', 'd-B1', 'd-R1']);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    // the amounts of the merged entries are those of the business transaction: nothing counts twice
    expect(byId.get('d-B1')?.entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '30', direction: 'out' }]);
    expect(byId.get('d-B1')?.detail.fiatMovements?.map((movement) => movement.id)).toEqual(['r1', 's1']);
    expect(byId.get('d-S1')?.detail.fiatMovements?.map((movement) => movement.id)).toEqual(['p1']);
    // an entry without movements has no field at all, as before
    expect(byId.get('d-R1')?.detail).not.toHaveProperty('fiatMovements');
    // without movements the history is exactly the one of before
    expect(matchHistory(chain, [buy, sell, other], [])).toEqual(matchHistory(chain, [buy, sell, other]));
    for (const entry of matchHistory(chain, [buy, sell, other])) {
      expect(entry.detail).not.toHaveProperty('fiatMovements');
    }
  });

  it('gives an entry the same id in every match and sorts it among the others by its first movement', () => {
    const movements = [mv('d1', 'DepositCredited', 1_000n, T(2)), mv('d2', 'DepositCredited', 2_000n, T(2))];
    const first = matchHistory([chainTx({ txId: TXID(2), received: 5n, blockTime: T(3) })], [], movements);
    const second = matchHistory(
      [chainTx({ txId: TXID(2), received: 5n, blockTime: T(3) })],
      [],
      [...movements].reverse(),
    );
    expect(first.map((entry) => entry.id)).toEqual(second.map((entry) => entry.id));
    expect(first[0].id).toBe(`c-Bitcoin-${TXID(2)}`);
    expect(new Set(first.map((entry) => entry.id)).size).toBe(3);
  });
});
