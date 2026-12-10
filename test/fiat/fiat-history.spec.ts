import {
  StoredFiatMovement,
  fiatHistoryEntries,
  fiatMovementsByReference,
  returnedAmounts,
} from '../../src/fiat/fiat-history';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));

function movement(
  id: string,
  type: StoredFiatMovement['type'],
  minute: number,
  extra: Partial<StoredFiatMovement> = {},
) {
  return {
    id,
    type,
    currency: 'EUR',
    amount: 10_000n,
    orderId: null,
    transactionUid: null,
    created: at(minute),
    ...extra,
  } as StoredFiatMovement;
}

describe('fiat entries of the merged DFX history', () => {
  it('makes one entry per order and type, the last movement deciding the state, newest first', () => {
    const entries = fiatHistoryEntries(
      [
        movement('m3', 'BuySettled', 3, { orderId: 'buy-1', amount: -10_000n }),
        movement('m1', 'DepositCredited', 1, { transactionUid: 'T-1', amount: 25_050n }),
        movement('m2', 'BuyReserved', 2, { orderId: 'buy-1', amount: 10_000n }),
        movement('m4', 'PayoutReserved', 4, { orderId: 'pay-1', currency: 'CHF', amount: 500n }),
        movement('m5', 'SaleProceedsCredited', 5, { orderId: 'sell-1', amount: 7_000n }),
        movement('m6', 'BuyReserved', 6, { orderId: 'buy-2' }),
        movement('m7', 'BuyReservationReleased', 7, { orderId: 'buy-2' }),
        movement('m8', 'PayoutReserved', 8, { orderId: 'pay-2' }),
        movement('m9', 'PayoutReturned', 9, { orderId: 'pay-2' }),
        movement('m10', 'PayoutReserved', 10, { orderId: 'pay-3' }),
        movement('m11', 'PayoutSent', 11, { orderId: 'pay-3' }),
      ],
      new Set(),
    );
    expect(
      entries.map(({ id, type, kind, state, dfxReference, movementIds }) => [
        id,
        type,
        kind,
        state,
        dfxReference,
        movementIds,
      ]),
    ).toEqual([
      ['fiat:order:FiatPayout:pay-3', 'FiatPayout', 'payout', 'completed', 'pay-3', ['m10', 'm11']],
      ['fiat:order:FiatPayout:pay-2', 'FiatPayout', 'payout', 'returned', 'pay-2', ['m8', 'm9']],
      ['fiat:order:FiatBuy:buy-2', 'FiatBuy', 'buy', 'failed', 'buy-2', ['m6', 'm7']],
      ['fiat:order:FiatSell:sell-1', 'FiatSell', 'sell', 'completed', 'sell-1', ['m5']],
      ['fiat:order:FiatPayout:pay-1', 'FiatPayout', 'payout', 'processing', 'pay-1', ['m4']],
      ['fiat:order:FiatBuy:buy-1', 'FiatBuy', 'buy', 'completed', 'buy-1', ['m2', 'm3']],
      ['fiat:movement:m1', 'FiatDeposit', 'deposit', 'completed', 'T-1', ['m1']],
    ]);
    const buy = entries.find((entry) => entry.id === 'fiat:order:FiatBuy:buy-1');
    expect(buy).toMatchObject({
      time: at(2).toISOString(),
      legs: [],
      chainTxIds: [],
      fiatLegs: [{ currency: 'EUR', amount: '100.00', direction: 'out' }],
    });
    expect(entries.find((entry) => entry.type === 'FiatDeposit')?.fiatLegs).toEqual([
      { currency: 'EUR', amount: '250.50', direction: 'in' },
    ]);
    expect(entries.find((entry) => entry.id.endsWith('pay-1'))?.fiatLegs).toEqual([
      { currency: 'CHF', amount: '5.00', direction: 'out' },
    ]);
  });

  it('shows a partly settled buy as completed with the settled amount, also when its remainder is released', () => {
    const entries = fiatHistoryEntries(
      [
        movement('r', 'BuyReserved', 1, { orderId: 'buy-1', amount: 5_000n }),
        movement('s', 'BuySettled', 2, { orderId: 'buy-1', amount: -3_000n }),
        movement('x', 'BuyReservationReleased', 3, { orderId: 'buy-1', amount: 2_000n }),
        movement('pr', 'PayoutReserved', 4, { orderId: 'pay-1', amount: 4_000n }),
        movement('ps', 'PayoutSent', 5, { orderId: 'pay-1', amount: -4_000n }),
        movement('pt', 'PayoutReturned', 6, { orderId: 'pay-1', amount: 4_000n }),
        movement('fr', 'BuyReserved', 7, { orderId: 'buy-2', amount: 6_000n }),
        movement('fx', 'BuyReservationReleased', 8, { orderId: 'buy-2', amount: 6_000n }),
      ],
      new Set(),
    );
    expect(entries.map(({ id, state, fiatLegs }) => [id, state, fiatLegs[0].amount])).toEqual([
      ['fiat:order:FiatBuy:buy-2', 'failed', '60.00'],
      ['fiat:order:FiatPayout:pay-1', 'returned', '40.00'],
      ['fiat:order:FiatBuy:buy-1', 'completed', '30.00'],
    ]);
    // a failed buy and a returned payout show what came back as well; a completed buy only what it bought
    expect(entries.map((entry) => entry.fiatLegs.map((leg) => `${leg.direction} ${leg.amount}`))).toEqual([
      ['out 60.00', 'in 60.00'],
      ['out 40.00', 'in 40.00'],
      ['out 30.00'],
    ]);
  });

  it('sums the credits of an order with several of them, as its detail lists them', () => {
    const entries = fiatHistoryEntries(
      [
        movement('p1', 'SaleProceedsCredited', 1, { orderId: 'sell-1', amount: 10_000n }),
        movement('p2', 'SaleProceedsCredited', 2, { orderId: 'sell-1', amount: 25_000n }),
        movement('d1', 'DepositCredited', 3, { orderId: 'dep-1', amount: 10_000n }),
        movement('d2', 'DepositCredited', 4, { orderId: 'dep-1', amount: 7_000n }),
      ],
      new Set(),
    );
    expect(entries.map((entry) => [entry.kind, entry.fiatLegs, entry.movementIds])).toEqual([
      ['deposit', [{ currency: 'EUR', amount: '170.00', direction: 'in' }], ['d1', 'd2']],
      ['sell', [{ currency: 'EUR', amount: '350.00', direction: 'in' }], ['p1', 'p2']],
    ]);
  });

  it('takes the state from the types of an order, whatever their times and ids', () => {
    const entries = fiatHistoryEntries(
      [
        // the same time: the release counts, though its id sorts first as text
        movement('9', 'BuyReserved', 1, { orderId: 'buy-1', amount: 5_000n }),
        movement('10', 'BuyReservationReleased', 1, { orderId: 'buy-1', amount: 5_000n }),
        // the same time: settled, though the reservation's id sorts last
        movement('a2', 'BuySettled', 2, { orderId: 'buy-2', amount: -3_000n }),
        movement('a3', 'BuyReserved', 2, { orderId: 'buy-2', amount: 3_000n }),
        // the return reported before the sending
        movement('q3', 'PayoutReturned', 3, { orderId: 'pay-1', amount: 1_000n }),
        movement('q2', 'PayoutSent', 4, { orderId: 'pay-1', amount: -1_000n }),
        movement('q1', 'PayoutReserved', 3, { orderId: 'pay-1', amount: 1_000n }),
        // a release without its reservation: nothing left the balance that is known
        movement('z1', 'BuyReservationReleased', 5, { orderId: 'buy-3', amount: 2_000n }),
        // only reserved
        movement('z2', 'BuyReserved', 6, { orderId: 'buy-4', amount: 1_500n }),
      ],
      new Set(),
    );
    expect(entries.map((entry) => [entry.dfxReference, entry.state, entry.movementIds])).toEqual([
      ['buy-4', 'processing', ['z2']],
      ['buy-3', 'failed', ['z1']],
      ['pay-1', 'returned', ['q1', 'q3', 'q2']],
      ['buy-2', 'completed', ['a3', 'a2']],
      ['buy-1', 'failed', ['9', '10']],
    ]);
    expect(entries.map((entry) => entry.fiatLegs.map((leg) => `${leg.direction} ${leg.amount}`))).toEqual([
      ['out 15.00'],
      ['in 20.00'],
      ['out 10.00', 'in 10.00'],
      ['out 30.00'],
      ['out 50.00', 'in 50.00'],
    ]);
  });

  it('gives a movement that names a DFX uid to that entry, and the rest of its order to the oldest named one', () => {
    const movements = [
      movement('a', 'SaleProceedsCredited', 1, { orderId: 'o1', transactionUid: 'S1' }),
      movement('b', 'SaleProceedsCredited', 2, { orderId: 'o1', transactionUid: 'S2' }),
      movement('c', 'SaleProceedsCredited', 3, { orderId: 'o1' }),
    ];
    const merged = new Set(['S1', 'S2']);
    expect(fiatHistoryEntries(movements, merged)).toEqual([]);
    expect(
      [...fiatMovementsByReference(movements, merged)].map(([reference, list]) => [
        reference,
        list.map((item) => item.id),
      ]),
    ).toEqual([
      ['S1', ['a', 'c']],
      ['S2', ['b']],
    ]);
  });

  it('sums what came back per currency', () => {
    expect([
      ...returnedAmounts([
        movement('x1', 'BuyReservationReleased', 1, { amount: 1_000n }),
        movement('x2', 'PayoutReturned', 2, { currency: 'CHF', amount: 500n }),
        movement('x3', 'BuyReservationReleased', 3, { amount: 2_000n }),
        movement('s1', 'BuySettled', 4, { amount: -9_000n }),
      ]),
    ]).toEqual([
      ['EUR', 3_000n],
      ['CHF', 500n],
    ]);
  });

  it('shows a payout reserved and returned without being sent as paid out and returned', () => {
    const [entry] = fiatHistoryEntries(
      [
        movement('pr', 'PayoutReserved', 1, { orderId: 'pay-1', amount: 10_000n }),
        movement('pt', 'PayoutReturned', 2, { orderId: 'pay-1', amount: 10_000n }),
      ],
      new Set(),
    );
    expect(entry).toMatchObject({
      kind: 'payout',
      state: 'returned',
      fiatLegs: [
        { currency: 'EUR', amount: '100.00', direction: 'out' },
        { currency: 'EUR', amount: '100.00', direction: 'in' },
      ],
    });
  });

  it.each([
    ['the settling movement', 's'],
    ['the release', 'x'],
    ['the reservation', 'r'],
  ])('merges a whole order into its DFX entry when only %s names the DFX uid', (_case, naming) => {
    const movements = [
      movement('r', 'BuyReserved', 1, { orderId: 'o1', amount: 5_000n }),
      movement('s', 'BuySettled', 2, { orderId: 'o1', amount: -3_000n }),
      movement('x', 'BuyReservationReleased', 3, { orderId: 'o1', amount: 2_000n }),
      movement('d', 'DepositCredited', 4),
    ].map((item) => (item.id === naming ? { ...item, transactionUid: 'B1' } : item));
    const merged = new Set(['B1']);
    // the order makes no entry of its own, not even a part of it
    expect(fiatHistoryEntries(movements, merged).map((entry) => entry.id)).toEqual(['fiat:movement:d']);
    expect(
      [...fiatMovementsByReference(movements, merged)].map(([reference, list]) => [
        reference,
        list.map((item) => item.id),
      ]),
    ).toEqual([['B1', ['r', 's', 'x']]]);
  });

  it('answers the amount of a leg without its sign', () => {
    const [entry] = fiatHistoryEntries([movement('p', 'PayoutSent', 1, { amount: -500n })], new Set());
    expect(entry).toMatchObject({
      state: 'completed',
      fiatLegs: [{ currency: 'EUR', amount: '5.00', direction: 'out' }],
    });
  });

  it('orders entries of the same time by id, and an entry without references has none', () => {
    const entries = fiatHistoryEntries(
      [movement('b', 'DepositCredited', 1), movement('a', 'DepositCredited', 1)],
      new Set(),
    );
    expect(entries.map((entry) => [entry.id, entry.dfxReference])).toEqual([
      ['fiat:movement:a', null],
      ['fiat:movement:b', null],
    ]);
  });

  it('keeps a connected DFX order as its merged entry and hands its movements to that entry', () => {
    const movements = [
      movement('m1', 'BuyReserved', 1, { orderId: 'buy-1' }),
      movement('m2', 'BuySettled', 2, { orderId: 'buy-1' }),
      movement('m3', 'SaleProceedsCredited', 3, { transactionUid: 'T-9' }),
      movement('m4', 'DepositCredited', 4),
      movement('m5', 'PayoutSent', 5, { orderId: 'other', transactionUid: 'T-9' }),
    ];
    const merged = new Set(['buy-1', 'T-9']);
    expect(fiatHistoryEntries(movements, merged).map((entry) => entry.id)).toEqual(['fiat:movement:m4']);
    const byReference = fiatMovementsByReference(movements, merged);
    expect([...byReference].map(([reference, list]) => [reference, list.map((item) => item.id)])).toEqual([
      ['buy-1', ['m1', 'm2']],
      ['T-9', ['m3', 'm5']],
    ]);
  });
});
