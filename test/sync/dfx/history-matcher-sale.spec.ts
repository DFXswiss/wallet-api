import type { BitcoinSale } from '../../../src/bitcoin/bitcoin-sale';
import type { DfxRow } from '../../../src/sync/dfx/dfx-parser';
import type { ChainTx } from '../../../src/sync/dfx/history-matcher';
import { TXID, chainTx, dfxRow, matchOwn } from './fixtures';

// The matcher reads no account and no key: it is the same for an account with `seedProtection` `prf` and one with
// `password` (CONTRIBUTING.md "Password accounts are equal to PRF accounts"); the store tests run for both.
// README.md "Sales": a payment the wallet made for a DFX sale is a sale from the first second, in every state, never a
// `send`. The production case of 15 December 2026: 0.00026 BTC sold for about 10.53 EUR, paid out to an IBAN; the
// wallet spent 100,000 sats, got 73,957 back as change, paid 26,000 to DFX's deposit address and 43 as network fee.
const SALE: BitcoinSale = { currency: 'EUR', amount: '10.53', payoutAccount: 'CH…2957' };
const SEEN = new Date('2026-12-15T15:57:30.000Z');
const BLOCK = new Date('2026-12-15T16:20:00.000Z');

function salePayment(fields: Partial<ChainTx> = {}): ChainTx {
  return chainTx({
    txId: TXID(0x51),
    sent: 100_000n,
    received: 73_957n,
    fee: 43n,
    status: 'mempool',
    blockTime: null,
    seenAt: SEEN,
    sale: SALE,
    ...fields,
  });
}

/** The DFX sell of the payment, as DFX lists it once it processed the pay-in. */
function dfxSale(fields: Partial<DfxRow> = {}): DfxRow {
  return dfxRow({
    uid: 'S26',
    kind: 'sell',
    state: 'Completed',
    inputAmount: '0.00026',
    inputAsset: 'BTC',
    inputNetwork: 'Bitcoin',
    inputPaymentMethod: 'Crypto',
    inputTxId: TXID(0x51),
    outputAmount: '10.49',
    outputAsset: 'EUR',
    outputPaymentMethod: 'Bank',
    createdAt: new Date('2026-12-15T16:25:00.000Z'),
    ...fields,
  });
}

describe('history matcher: a sale the wallet paid (README.md "Sales")', () => {
  it('is a sale, pending, while its payment waits for a block and DFX has not seen it', () => {
    const entries = matchOwn([salePayment()], []);
    expect(entries).toEqual([
      {
        id: `c-Bitcoin-${TXID(0x51)}`,
        kind: 'sell',
        state: 'pending',
        time: SEEN,
        dfxUid: null,
        entry: {
          id: `c-Bitcoin-${TXID(0x51)}`,
          kind: 'sell',
          state: 'pending',
          time: SEEN.toISOString(),
          legs: [{ assetId: 'Bitcoin:BTC', amount: '0.00026', direction: 'out' }],
          fiatLegs: [{ currency: 'EUR', amount: '10.53', direction: 'in', estimated: true }],
          chainTxIds: [{ networkId: 'Bitcoin', txId: TXID(0x51) }],
          dfxReference: null,
        },
        detail: {
          fees: [{ kind: 'network', amount: '0.00000043', assetId: 'Bitcoin:BTC' }],
          rates: [],
          paymentMethod: 'bank',
          times: { created: SEEN.toISOString(), updated: SEEN.toISOString(), completed: null },
          chainTransactions: [
            {
              networkId: 'Bitcoin',
              txId: TXID(0x51),
              direction: 'out',
              assetId: 'Bitcoin:BTC',
              amount: '0.00026',
              synced: true,
              confirmed: false,
              blockTime: null,
            },
          ],
          dfx: null,
          payoutAccount: 'CH…2957',
        },
      },
    ]);
  });

  it('is a sale, processing, once its payment is in a block and DFX has not processed it', () => {
    const [entry, ...rest] = matchOwn([salePayment({ status: 'confirmed', blockTime: BLOCK })], []);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ kind: 'sell', state: 'processing', time: BLOCK });
    expect(entry.entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '10.53', direction: 'in', estimated: true }]);
    expect(entry.detail.chainTransactions[0]).toMatchObject({ confirmed: true, blockTime: BLOCK.toISOString() });
  });

  it('keeps a sale without a payout account a sale', () => {
    const [entry] = matchOwn([salePayment({ sale: { ...SALE, payoutAccount: null } })], []);
    expect(entry.kind).toBe('sell');
    expect(entry.detail.payoutAccount).toBeNull();
  });

  it("becomes DFX's sale once DFX names the payment: DFX's amounts and state, the payout account kept", () => {
    const entries = matchOwn([salePayment({ status: 'confirmed', blockTime: BLOCK })], [dfxSale()]);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({ id: 'd-S26', kind: 'sell', state: 'completed' });
    expect(entry.entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.00026', direction: 'out' }]);
    // DFX's final amount, no longer a quote
    expect(entry.entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '10.49', direction: 'in' }]);
    expect(entry.detail.payoutAccount).toBe('CH…2957');
  });

  it.each([
    ['Failed', 'failed'],
    ['Returned', 'returned'],
  ])('stays a sale when DFX ends it %s', (dfx, state) => {
    const entries = matchOwn(
      [salePayment({ status: 'confirmed', blockTime: BLOCK })],
      [dfxSale({ state: dfx, chargebackAmount: '0.00025', chargebackAsset: 'BTC' })],
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'sell', state });
    expect(entries[0].detail.payoutAccount).toBe('CH…2957');
  });

  it('is one entry with the open sell DFX lists before it names the payment', () => {
    const entries = matchOwn(
      [salePayment({ status: 'confirmed', blockTime: BLOCK })],
      [dfxSale({ state: 'Processing', inputTxId: null, outputAmount: '10.53' })],
    );
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({ id: 'd-S26', kind: 'sell', state: 'processing' });
    expect(entry.entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.00026', direction: 'out' }]);
    expect(entry.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x51) }]);
    expect(entry.detail.chainTransactions[0]).toMatchObject({ direction: 'out', amount: '0.00026' });
    expect(entry.detail.payoutAccount).toBe('CH…2957');
  });

  it.each([
    ['another amount', { inputAmount: '0.0003' }],
    ['another network', { inputNetwork: 'BitcoinTestnet4' }],
    ['another asset', { inputAsset: 'ETH' }],
    ['no input amount', { inputAmount: null }],
    ['a failed sell', { state: 'Failed' }],
    ['a buy', { kind: 'buy' as const, inputAsset: 'BTC' }],
  ])('does not take the payment for an open sell of %s', (_, fields) => {
    const entries = matchOwn(
      [salePayment()],
      [dfxSale({ state: 'Processing', inputTxId: null, inputNetwork: 'Bitcoin', ...fields })],
    );
    const sale = entries.find((entry) => entry.id === `c-Bitcoin-${TXID(0x51)}`);
    expect(sale).toMatchObject({ kind: 'sell', state: 'pending' });
  });

  it('gives each open sell its own payment, oldest first, and leaves an ordinary payment a send', () => {
    const first = salePayment({ txId: TXID(0x61), seenAt: new Date('2026-12-15T15:00:00.000Z') });
    const second = salePayment({ txId: TXID(0x62), seenAt: new Date('2026-12-15T15:30:00.000Z') });
    const ordinary = salePayment({ txId: TXID(0x63), sale: null });
    const entries = matchOwn(
      [second, ordinary, first],
      [
        dfxSale({ uid: 'S2', state: 'Processing', inputTxId: null, createdAt: new Date('2026-12-15T16:00:00.000Z') }),
        dfxSale({ uid: 'S1', state: 'Processing', inputTxId: null, createdAt: new Date('2026-12-15T15:50:00.000Z') }),
        dfxSale({ uid: 'S0', state: 'Processing', inputTxId: null, createdAt: new Date('2026-12-15T16:10:00.000Z') }),
      ],
    );
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    expect(byId.get('d-S1')?.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x61) }]);
    expect(byId.get('d-S2')?.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x62) }]);
    // no third sale payment: the youngest open sell stays without a pay-in
    expect(byId.get('d-S0')?.entry.legs).toEqual([]);
    expect(byId.get(`c-Bitcoin-${TXID(0x63)}`)?.kind).toBe('send');
  });

  // the same second on both sides: the transaction key orders the payments, the uid orders the sells, so the pairing
  // does not depend on the order the sync lists them in; each case lists only one side out of order, so it fails
  // without that side's tie-break (the sort is stable and would keep the listed order)
  it.each<[string, number[], string[]]>([
    ['payments listed out of order', [0x82, 0x81], ['S8', 'S9']],
    ['sells listed out of order', [0x81, 0x82], ['S9', 'S8']],
  ])('pairs sale payments and open sells of the same second in a fixed order: %s', (_, txIds, uids) => {
    const createdAt = new Date('2026-12-15T16:00:00.000Z');
    const entries = matchOwn(
      txIds.map((txId) => salePayment({ txId: TXID(txId) })),
      uids.map((uid) => dfxSale({ uid, state: 'Processing', inputTxId: null, createdAt })),
    );
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    expect(entries).toHaveLength(2);
    expect(byId.get('d-S8')?.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x81) }]);
    expect(byId.get('d-S9')?.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x82) }]);
  });

  it('never turns an incoming or own transfer into a sale', () => {
    const entries = matchOwn(
      [
        salePayment({ txId: TXID(0x71), sent: 0n, received: 5_000n }),
        salePayment({ txId: TXID(0x72), sent: 10_043n, received: 10_000n }),
      ],
      [],
    );
    expect(entries.map((entry) => entry.kind).sort()).toEqual(['receive', 'self']);
  });

  it('shows an ordinary payment as a send, as before', () => {
    const [entry] = matchOwn([salePayment({ sale: undefined })], []);
    expect(entry).toMatchObject({ kind: 'send', state: 'pending' });
    expect(entry.detail.payoutAccount).toBeUndefined();
  });

  it('adds no payout account to a DFX sale whose payment the wallet did not name as a sale', () => {
    const [entry] = matchOwn([salePayment({ sale: null })], [dfxSale()]);
    expect(entry.kind).toBe('sell');
    expect(entry.detail).not.toHaveProperty('payoutAccount');
  });
});
