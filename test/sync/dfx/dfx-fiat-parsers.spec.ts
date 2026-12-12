import { parseFiatBalances, parseFiatHistory } from '../../../src/sync/dfx/dfx-fiat-parsers';

const UPDATED = '2026-12-08T10:00:00.000Z';

describe('DFX API fiat balance answers', () => {
  it('reads EUR and CHF in cents, leaves out other currencies, and counts a missing one as 0', () => {
    expect(
      parseFiatBalances({
        balances: [
          { currency: 'EUR', available: '120.50', reserved: 30, pending: '0' },
          { currency: 'USD', available: 'whatever' },
        ],
        updated: UPDATED,
      }),
    ).toEqual({
      balances: {
        EUR: { available: 12_050n, reserved: 3_000n, pending: 0n },
        CHF: { available: 0n, reserved: 0n, pending: 0n },
      },
      updated: new Date(UPDATED),
    });
    expect(
      parseFiatBalances({ balances: [{ currency: 'CHF', available: 1, reserved: 0 }], updated: UPDATED }).balances.CHF,
    ).toEqual({ available: 100n, reserved: 0n, pending: 0n });
  });

  it.each([
    [null],
    [{ balances: {} }],
    [{ balances: [1], updated: UPDATED }],
    [{ balances: [{ currency: 1 }], updated: UPDATED }],
    [{ balances: [{ currency: 'EUR', available: 1, reserved: 0 }, { currency: 'EUR' }], updated: UPDATED }],
    [{ balances: [{ currency: 'EUR', available: -1, reserved: 0 }], updated: UPDATED }],
    [{ balances: [{ currency: 'EUR', available: '1.234', reserved: 0 }], updated: UPDATED }],
    [{ balances: [], updated: 5 }],
    [{ balances: [], updated: 'yesterday' }],
  ])('refuses a malformed balance answer %#', (json) => {
    expect(() => parseFiatBalances(json)).toThrow('DFX API answered a malformed balance');
  });
});

describe('DFX API fiat history answers', () => {
  const entry = (overrides: Record<string, unknown> = {}) => ({
    id: 'mv-1',
    type: 'BuySettled',
    currency: 'EUR',
    amount: '-100.00',
    availableDelta: 0,
    reservedDelta: '-100',
    orderId: 42,
    transactionUid: 'T-1',
    created: '2026-12-08T09:00:00Z',
    ...overrides,
  });

  it('reads the movements, counts entries of unknown types, and names the newest time', () => {
    const page = parseFiatHistory(
      [
        entry(),
        entry({ id: 'mv-2', type: 'FutureType', created: '2026-12-08T11:00:00Z' }),
        entry({ id: 'mv-3', type: 'DepositCredited', orderId: null, transactionUid: undefined, amount: 5 }),
      ],
      'EUR',
    );
    expect(page.entries).toBe(3);
    expect(page.newest).toEqual(new Date('2026-12-08T11:00:00Z'));
    expect(page.movements).toEqual([
      {
        id: 'mv-1',
        type: 'BuySettled',
        currency: 'EUR',
        amount: -10_000n,
        availableDelta: 0n,
        reservedDelta: -10_000n,
        orderId: '42',
        transactionUid: 'T-1',
        created: new Date('2026-12-08T09:00:00Z'),
      },
      expect.objectContaining({ id: 'mv-3', orderId: null, transactionUid: null, amount: 500n }),
    ]);
    expect(parseFiatHistory([], 'CHF')).toEqual({ movements: [], entries: 0, newest: null });
  });

  it.each([
    [{}],
    [[1]],
    [[entry({ id: '' })]],
    [[entry({ id: 'x'.repeat(129) })]],
    [[entry({ currency: 'CHF' })]],
    [[entry({ created: 'never' })]],
    [[entry({ amount: 'ten' })]],
    [[entry({ availableDelta: undefined })]],
    [[entry({ orderId: 1.5 })]],
    [[entry({ transactionUid: '' })]],
  ])('refuses a malformed history page %#', (json) => {
    expect(() => parseFiatHistory(json, 'EUR')).toThrow('DFX API answered a malformed history');
  });
});
