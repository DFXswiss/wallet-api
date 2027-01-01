import { MAX_ADDRESS_LENGTH, MAX_DFX_ENTRIES, decimalString, parseDfxHistory } from '../../../src/sync/dfx/dfx-parser';
import { DFX_ANSWER, OTHER_ADDRESS, OWN_ADDRESS, TXID } from './fixtures';

const entry = (fields: Record<string, unknown>) => ({
  uid: 'T9',
  type: 'Sell',
  state: 'Completed',
  date: '2026-12-01T10:00:00.000Z',
  ...fields,
});
const parseOne = (fields: Record<string, unknown>) =>
  parseDfxHistory({ transactions: [entry(fields)], unassigned: [] }).rows[0];

describe('DFX history answer', () => {
  it('reads the business transactions and the unassigned deposits, and leaves out unknown types', () => {
    const { rows, skipped } = parseDfxHistory(DFX_ANSWER);
    expect(skipped).toBe(1);
    expect(rows).toEqual([
      {
        uid: 'T3',
        kind: 'deposit',
        state: 'Unassigned',
        reason: null,
        inputAmount: '250',
        inputAsset: 'EUR',
        inputNetwork: null,
        inputPaymentMethod: 'Bank',
        inputTxId: null,
        inputAddress: null,
        outputAmount: null,
        outputAsset: null,
        outputNetwork: null,
        outputPaymentMethod: null,
        outputTxId: null,
        outputAddress: null,
        outputDate: null,
        exchangeRate: null,
        rate: null,
        fees: null,
        chargebackAmount: null,
        chargebackAsset: null,
        chargebackTxId: null,
        chargebackDate: null,
        orderUid: null,
        createdAt: new Date('2026-12-02T09:00:00.000Z'),
      },
      expect.objectContaining({
        uid: 'T1A2B3C4D5',
        kind: 'buy',
        state: 'Completed',
        inputAmount: '1000',
        inputAsset: 'CHF',
        outputAmount: '0.01',
        outputAsset: 'BTC',
        outputNetwork: 'Bitcoin',
        outputTxId: TXID(1),
        // the payout address is kept, the bank account the buy was paid from is not
        inputAddress: null,
        outputAddress: OWN_ADDRESS,
        outputDate: new Date('2026-12-01T12:00:00.000Z'),
        exchangeRate: '98000.5',
        rate: '100000',
        fees: { dfx: '9.9', network: '0.5', bank: '0', platform: '0', total: '10.4' },
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
      }),
    ]);
  });

  it('keeps one row per uid, the unassigned deposit first', () => {
    const { rows } = parseDfxHistory({
      transactions: [entry({ uid: 'A' }), entry({ uid: 'A', state: 'Failed' }), entry({ uid: 'D', type: 'Buy' })],
      unassigned: [entry({ uid: 'D', type: 'Buy', state: 'Unassigned' })],
    });
    expect(rows.map((row) => [row.uid, row.kind, row.state])).toEqual([
      ['D', 'deposit', 'Unassigned'],
      ['A', 'sell', 'Completed'],
    ]);
  });

  it('reads a returned deposit that the history lists as a buy without output', () => {
    expect(parseOne({ type: 'Buy', state: 'Returned' }).kind).toBe('deposit');
    expect(parseOne({ type: 'Buy', state: 'ReturnPending' }).kind).toBe('deposit');
    expect(parseOne({ type: 'Buy', state: 'Returned', outputAsset: 'BTC' }).kind).toBe('buy');
    expect(parseOne({ type: 'Swap', state: 'Returned' }).kind).toBe('swap');
    expect(parseOne({ type: 'Referral' }).kind).toBe('referral');
  });

  it('reads empty texts as absent and every chargeback field', () => {
    const row = parseOne({
      reason: '',
      chargebackAmount: 0.5,
      chargebackAsset: 'BTC',
      chargebackTxId: 'abc',
      chargebackDate: '2026-12-03T00:00:00.000Z',
      inputTxId: null,
      fees: { dfx: 1 },
    });
    expect(row).toMatchObject({
      reason: null,
      chargebackAmount: '0.5',
      chargebackAsset: 'BTC',
      chargebackTxId: 'abc',
      chargebackDate: new Date('2026-12-03T00:00:00.000Z'),
      inputTxId: null,
      fees: { dfx: '1' },
    });
  });

  it('keeps the address of each side on a blockchain and never a bank account', () => {
    const iban = 'CH93 0076 2011 6238 5295 7';
    // a sell: from an address to a bank account
    expect(parseOne({ inputBlockchain: 'Monero', sourceAccount: OTHER_ADDRESS, targetAccount: iban })).toMatchObject({
      inputAddress: OTHER_ADDRESS,
      outputAddress: null,
    });
    // a buy: from a bank account to an address
    expect(
      parseOne({
        type: 'Buy',
        outputAsset: 'BTC',
        outputBlockchain: 'Bitcoin',
        sourceAccount: iban,
        targetAccount: OWN_ADDRESS,
      }),
    ).toMatchObject({ inputAddress: null, outputAddress: OWN_ADDRESS });
    // a swap: both sides on a blockchain
    expect(
      parseOne({
        type: 'Swap',
        inputBlockchain: 'Bitcoin',
        outputBlockchain: 'Ethereum',
        sourceAccount: OWN_ADDRESS,
        targetAccount: '0x52908400098527886E0F7030069857D2E4169EE7',
      }),
    ).toMatchObject({ inputAddress: OWN_ADDRESS, outputAddress: '0x52908400098527886E0F7030069857D2E4169EE7' });
    // absent or empty: none
    expect(parseOne({ inputBlockchain: 'Bitcoin', sourceAccount: '' })).toMatchObject({ inputAddress: null });
    expect(parseOne({ inputBlockchain: 'Bitcoin' })).toMatchObject({ inputAddress: null, outputAddress: null });
  });

  it('keeps the row without the address of a side whose address cannot be read, and never reads the bank side', () => {
    const { rows } = parseDfxHistory({
      transactions: [
        // a sender list longer than the limit, a target that is no text
        entry({
          uid: 'L1',
          type: 'Swap',
          inputBlockchain: 'Bitcoin',
          outputBlockchain: 'Ethereum',
          sourceAccount: 'x'.repeat(MAX_ADDRESS_LENGTH + 1),
          targetAccount: 42,
        }),
        // the longest address that is kept
        entry({ uid: 'L2', inputBlockchain: 'Bitcoin', sourceAccount: 'y'.repeat(MAX_ADDRESS_LENGTH) }),
        // on a fiat side anything goes: it is not read
        entry({ uid: 'L3', type: 'Buy', outputAsset: 'BTC', sourceAccount: { iban: 1 }, targetAccount: [1] }),
      ],
      unassigned: [entry({ uid: 'L4', type: 'Buy', state: 'Unassigned', sourceAccount: 'x'.repeat(5000) })],
    });
    expect(rows.map((row) => [row.uid, row.inputAddress, row.outputAddress])).toEqual([
      ['L4', null, null],
      ['L1', null, null],
      ['L2', 'y'.repeat(MAX_ADDRESS_LENGTH), null],
      ['L3', null, null],
    ]);
  });

  it('keeps the order of a transaction, and leaves it empty when DFX names none or anything but a uid', () => {
    expect(parseOne({ type: 'Swap', orderUid: 'Q0000000000000101' }).orderUid).toBe('Q0000000000000101');
    for (const orderUid of [undefined, null, '', 7, 'a b', 'x'.repeat(65)]) {
      expect(parseOne({ type: 'Swap', orderUid }).orderUid).toBeNull();
    }
  });

  it('writes amounts without an exponent', () => {
    expect(decimalString(1e-7)).toBe('0.0000001');
    expect(decimalString(1234567.25)).toBe('1234567.25');
    expect(decimalString(0)).toBe('0');
  });

  it.each([
    ['no object', null, 'body'],
    ['no lists', { transactions: [] }, 'body'],
    ['an entry that is no object', { transactions: [1], unassigned: [] }, 'transactions[0]'],
    ['a missing uid', { transactions: [entry({ uid: undefined })], unassigned: [] }, 'transactions[0].uid'],
    ['a malformed uid', { transactions: [], unassigned: [entry({ uid: 'a b' })] }, 'unassigned[0].uid'],
    ['a missing state', { transactions: [entry({ state: null })], unassigned: [] }, 'transactions[0].state'],
    ['a state of another type', { transactions: [entry({ state: 3 })], unassigned: [] }, 'transactions[0].state'],
    ['a missing date', { transactions: [entry({ date: undefined })], unassigned: [] }, 'transactions[0].date'],
    ['a date of another type', { transactions: [entry({ date: 5 })], unassigned: [] }, 'transactions[0].date'],
    ['an invalid date', { transactions: [entry({ date: 'yesterday' })], unassigned: [] }, 'transactions[0].date'],
    ['a negative amount', { transactions: [entry({ inputAmount: -1 })], unassigned: [] }, 'inputAmount'],
    ['an amount as text', { transactions: [entry({ outputAmount: '1' })], unassigned: [] }, 'outputAmount'],
    ['an infinite rate', { transactions: [entry({ rate: Infinity })], unassigned: [] }, 'rate'],
    ['a too long text', { transactions: [entry({ inputTxId: 'x'.repeat(257) })], unassigned: [] }, 'inputTxId'],
    ['fees that are no object', { transactions: [entry({ fees: [1] })], unassigned: [] }, 'fees'],
    ['a fee as text', { transactions: [entry({ fees: { dfx: '1' } })], unassigned: [] }, 'fees.dfx'],
  ])('refuses %s', (_case, body, where) => {
    expect(() => parseDfxHistory(body)).toThrow(`DFX history answer malformed: `);
    expect(() => parseDfxHistory(body)).toThrow(where);
  });

  it('refuses more entries than one account can have', () => {
    const many = Array.from({ length: MAX_DFX_ENTRIES + 1 }, (_, index) => entry({ uid: `U${index}` }));
    expect(() => parseDfxHistory({ transactions: many, unassigned: [] })).toThrow('too many entries');
  });

  it('leaves out an entry without a type', () => {
    expect(parseDfxHistory({ transactions: [entry({ type: undefined })], unassigned: [] })).toEqual({
      rows: [],
      skipped: 1,
    });
  });
});
