import {
  COINTRACKING_COLUMNS,
  CoinTrackingRow,
  ExportEntry,
  cointrackingCsv,
  cointrackingRow,
  cointrackingRows,
  csvField,
  parseScope,
} from '../../src/business-receipts/cointracking-export';
import type { HistoryEntryDetail } from '../../src/dfx-history/history-entry';
import type { StoredPrice } from '../../src/receipts/receipt-price.store';
import {
  BUY,
  DEPOSIT,
  FIAT_BUY,
  FIAT_DEPOSIT,
  FIAT_PAYOUT,
  FIAT_SALE,
  PAYIN_TXID,
  PAYOUT_TXID,
  PENDING,
  RECEIVE,
  REFERRAL,
  SELF,
  SELL,
  SEND,
  SWAP,
} from './business-receipt.fixtures';

const EUR_PRICE: StoredPrice = { price: 70_000, time: new Date('2026-11-30T11:00:00Z'), source: '1w' };

const rowOf = (entry: HistoryEntryDetail, eurPrice: StoredPrice | null = EUR_PRICE) =>
  cointrackingRow({ entry, eurPrice }) as CoinTrackingRow;

const pick = (row: CoinTrackingRow, ...columns: (keyof CoinTrackingRow)[]) =>
  Object.fromEntries(columns.map((column) => [column, row[column]]));

describe('the CoinTracking export of the history', () => {
  it('takes the scope all or withoutDfxExport, and nothing else', () => {
    expect(parseScope(undefined)).toBe('all');
    expect(parseScope('withoutDfxExport')).toBe('withoutDfxExport');
    for (const raw of ['', 'ALL', ['all'], 1]) {
      expect(() => parseScope(raw)).toThrow('ScopeInvalid');
    }
  });

  it('books the entries of the fiat balance as deposits and withdrawals of the currency', () => {
    const columns = ['type', 'buyAmount', 'buyAsset', 'sellAmount', 'sellAsset', 'fee', 'comment', 'txid'] as const;
    const deposit = rowOf(FIAT_DEPOSIT);
    expect(pick(deposit, ...columns)).toEqual({
      type: 'Deposit',
      buyAmount: '80',
      buyAsset: 'EUR',
      sellAmount: '',
      sellAsset: '',
      fee: '',
      comment: '',
      txid: '',
    });
    expect(deposit.buyValueInEur).toBe('80.00');
    expect(pick(rowOf(FIAT_SALE), 'type', 'buyAmount', 'buyAsset', 'comment')).toEqual({
      type: 'Deposit',
      buyAmount: '45.5',
      buyAsset: 'EUR',
      comment: 'DFX S9',
    });
    const payout = rowOf(FIAT_PAYOUT);
    expect(pick(payout, 'type', 'sellAmount', 'sellAsset', 'fee', 'comment', 'date', 'sellValueInEur')).toEqual({
      type: 'Withdrawal',
      sellAmount: '250',
      sellAsset: 'CHF',
      fee: '',
      comment: 'DFX PO1',
      date: '2026-12-02T09:00:00.000Z',
      // without a stored rate of CHF in EUR at that time, no EUR value
      sellValueInEur: '',
    });
    // with the stored rate (dfx.fiat-rates): 250.00 CHF at 1.0625 EUR, half a cent rounded up
    const chfInEur = { price: 1.0625, time: new Date('2026-12-02T09:00:00.000Z'), source: '1d' as const };
    expect(cointrackingRow({ entry: FIAT_PAYOUT, eurPrice: null, fiatEurPrices: { CHF: chfInEur } })).toMatchObject({
      sellValueInEur: '265.63',
    });
    // a rate of another currency does not value CHF
    expect(cointrackingRow({ entry: FIAT_PAYOUT, eurPrice: null, fiatEurPrices: { USD: chfInEur } })).toMatchObject({
      sellValueInEur: '',
    });
    // a buy from the balance without a DFX business transaction: the fiat leaves the balance, the crypto arrives as a
    // chain entry of its own
    expect(pick(rowOf(FIAT_BUY), 'type', 'sellAmount', 'sellAsset', 'buyAmount', 'sellValueInEur')).toEqual({
      type: 'Withdrawal',
      sellAmount: '30',
      sellAsset: 'EUR',
      buyAmount: '',
      sellValueInEur: '30.00',
    });
    expect(cointrackingRow({ entry: { ...FIAT_PAYOUT, fiatLegs: [] }, eurPrice: null })).toBeNull();
    // the DFX export holds the trades of a buy and a sale, not the bank transfers of the balance
    const all = [FIAT_PAYOUT, FIAT_SALE, FIAT_BUY, FIAT_DEPOSIT].map((entry) => ({ entry, eurPrice: null }));
    expect(cointrackingRows(all, 'all').map((row) => row.type)).toEqual([
      'Withdrawal',
      'Deposit',
      'Withdrawal',
      'Deposit',
    ]);
    expect(cointrackingRows(all, 'withoutDfxExport').map((row) => [row.type, row.sellAsset || row.buyAsset])).toEqual([
      ['Withdrawal', 'CHF'],
      ['Deposit', 'EUR'],
    ]);
    // not exported: a payout that is not completed, a returned payout, a released buy (nothing left the balance)
    for (const entry of [
      { ...FIAT_PAYOUT, state: 'processing' as const },
      { ...FIAT_PAYOUT, state: 'returned' as const },
      { ...FIAT_BUY, state: 'failed' as const },
    ]) {
      expect(cointrackingRows([{ entry, eurPrice: null }], 'all')).toEqual([]);
    }
  });

  it('books a buy as a trade: the whole amount paid, the included fees for information, the value of its EUR side', () => {
    const row = rowOf(BUY);
    expect(row).toEqual({
      type: 'Trade',
      buyAmount: '0.00136',
      buyAsset: 'BTC',
      // CoinTracking books the amounts as the change of the balance; the fee column does not move it.
      sellAmount: '100',
      sellAsset: 'CHF',
      fee: '1.75',
      feeAsset: 'CHF',
      exchange: 'DFX Wallet',
      tradeGroup: '',
      comment: 'DFX B1',
      date: '2026-11-30T11:00:00.000Z',
      txid: PAYOUT_TXID,
      // CHF has no EUR value; the BTC side is valued with the stored EUR price.
      buyValueInEur: '95.20',
      sellValueInEur: '',
    });
    const inEur = rowOf({
      ...BUY,
      fiatLegs: [{ currency: 'EUR', amount: '100', direction: 'out' }],
      fees: [{ kind: 'dfx', amount: '1.255', currency: 'EUR' }],
    });
    expect(pick(inEur, 'sellAmount', 'fee', 'buyValueInEur', 'sellValueInEur')).toEqual({
      sellAmount: '100',
      fee: '1.255',
      buyValueInEur: '100.00',
      sellValueInEur: '100.00',
    });
  });

  it('values a trade against CHF with the stored rate of CHF in EUR on both sides, else each side on its own', () => {
    const chfInEur = { price: 1.0625, time: new Date('2026-11-30T11:00:00Z'), source: '1d' as const };
    const withRate = (entry: HistoryEntryDetail) =>
      cointrackingRow({ entry, eurPrice: EUR_PRICE, fiatEurPrices: { CHF: chfInEur } }) as CoinTrackingRow;
    // A buy paid with 100 CHF: the CHF side at 1.0625 EUR defines the value of both sides.
    expect(pick(withRate(BUY), 'sellAsset', 'buyValueInEur', 'sellValueInEur')).toEqual({
      sellAsset: 'CHF',
      buyValueInEur: '106.25',
      sellValueInEur: '106.25',
    });
    // A sell into CHF: 140 CHF received.
    const sellChf: HistoryEntryDetail = {
      ...SELL,
      fiatLegs: SELL.fiatLegs.map((leg) => ({ ...leg, currency: 'CHF' })),
    };
    expect(pick(withRate(sellChf), 'buyAsset', 'buyValueInEur', 'sellValueInEur')).toEqual({
      buyAsset: 'CHF',
      buyValueInEur: '148.75',
      sellValueInEur: '148.75',
    });
    // Without a stored rate the CHF side has no value and the BTC side keeps its own.
    expect(pick(rowOf(sellChf), 'buyValueInEur', 'sellValueInEur')).toEqual({
      buyValueInEur: '',
      sellValueInEur: '140.35',
    });
  });

  it('books a sell to EUR with the network fee of the wallet in the amount sold and in the fee', () => {
    expect(pick(rowOf(SELL), 'type', 'sellAmount', 'sellAsset', 'fee', 'feeAsset', 'buyAmount', 'txid')).toEqual({
      type: 'Trade',
      // 0.002 BTC paid to DFX and 0.000005 BTC network fee left the wallet.
      sellAmount: '0.002005',
      sellAsset: 'BTC',
      fee: '0.000025',
      feeAsset: 'BTC',
      buyAmount: '140',
      txid: PAYIN_TXID,
    });
    expect(pick(rowOf(SELL), 'buyValueInEur', 'sellValueInEur')).toEqual({
      buyValueInEur: '140.00',
      sellValueInEur: '140.00',
    });
  });

  it('books a swap with the value of each side it has a price for', () => {
    expect(pick(rowOf(SWAP), 'type', 'buyAmount', 'buyAsset', 'sellAmount', 'buyValueInEur', 'sellValueInEur')).toEqual(
      {
        type: 'Trade',
        buyAmount: '0.30125',
        buyAsset: 'ETH',
        sellAmount: '0.01',
        buyValueInEur: '',
        sellValueInEur: '700.00',
      },
    );
    expect(rowOf(SWAP, null).sellValueInEur).toBe('');
    // The fees of DFX never change the amount sold: they are part of what was paid.
    const charged = rowOf({ ...SWAP, fees: [{ kind: 'dfx', amount: '0.02', assetId: 'Bitcoin:BTC' }] });
    expect(pick(charged, 'sellAmount', 'fee')).toEqual({ sellAmount: '0.01', fee: '0.02' });
  });

  it('books a business transaction with one side as a deposit or a withdrawal, and one without any as nothing', () => {
    expect(pick(rowOf({ ...SELL, fiatLegs: [] }), 'type', 'sellAmount', 'fee', 'sellValueInEur')).toEqual({
      type: 'Withdrawal',
      sellAmount: '0.002005',
      fee: '0.000005',
      sellValueInEur: '140.35',
    });
    expect(pick(rowOf({ ...BUY, fiatLegs: [] }), 'type', 'buyAmount')).toEqual({
      type: 'Deposit',
      buyAmount: '0.00136',
    });
    expect(cointrackingRow({ entry: { ...BUY, fiatLegs: [], legs: [] }, eurPrice: null })).toBeNull();
  });

  it('books rewards, deposits, received and sent payments, and the fee of a transfer between own addresses', () => {
    expect(pick(rowOf(REFERRAL), 'type', 'buyAmount', 'buyAsset', 'buyValueInEur')).toEqual({
      type: 'Reward / Bonus',
      buyAmount: '0.0001',
      buyAsset: 'BTC',
      buyValueInEur: '7.00',
    });
    expect(pick(rowOf({ ...DEPOSIT, state: 'completed' }), 'type', 'buyAmount', 'buyAsset', 'buyValueInEur')).toEqual({
      type: 'Deposit',
      buyAmount: '50',
      buyAsset: 'CHF',
      buyValueInEur: '',
    });
    expect(pick(rowOf(RECEIVE), 'type', 'buyAmount', 'comment', 'txid')).toEqual({
      type: 'Deposit',
      buyAmount: '0.005',
      comment: '',
      txid: PAYOUT_TXID,
    });
    expect(pick(rowOf(SEND), 'type', 'sellAmount', 'fee', 'feeAsset', 'txid')).toEqual({
      type: 'Withdrawal',
      // The payment and its network fee left the wallet.
      sellAmount: '0.00301',
      fee: '0.00001',
      feeAsset: 'BTC',
      txid: PAYIN_TXID,
    });
    expect(pick(rowOf(SELF), 'type', 'sellAmount', 'sellAsset', 'sellValueInEur', 'txid')).toEqual({
      type: 'Other Fee',
      sellAmount: '0.000002',
      sellAsset: 'BTC',
      sellValueInEur: '0.14',
      txid: SELF.chainTxIds[0].txId,
    });
    for (const entry of [
      { ...REFERRAL, legs: [] },
      { ...DEPOSIT, fiatLegs: [] },
      { ...SEND, legs: [] },
      { ...SELF, fees: [] },
      { ...SELF, fees: [{ kind: 'network' as const, amount: '0', assetId: 'Bitcoin:BTC' }] },
    ]) {
      expect(cointrackingRow({ entry, eurPrice: null })).toBeNull();
    }
  });

  it('names the first chain transaction when none moved the side, and none when there is none', () => {
    expect(rowOf({ ...RECEIVE, chainTransactions: [{ ...RECEIVE.chainTransactions[0], direction: 'out' }] }).txid).toBe(
      PAYOUT_TXID,
    );
    expect(rowOf({ ...RECEIVE, chainTransactions: [] }).txid).toBe('');
    // A malformed amount counts as zero, a fee without a unit is left out.
    expect(
      rowOf({
        ...SEND,
        fees: [
          { kind: 'network', amount: 'x', assetId: 'Bitcoin:BTC' },
          { kind: 'network', amount: '1' },
        ],
      }).fee,
    ).toBe('');
  });

  it('exports the completed entries by scope, newest first, without counting a DFX transaction twice', () => {
    const entries: ExportEntry[] = [PENDING, BUY, SELL, SWAP, REFERRAL, RECEIVE, SEND, SELF].map((entry) => ({
      entry,
      eurPrice: null,
    }));
    expect(cointrackingRows(entries, 'all').map((row) => row.comment || row.type)).toEqual([
      'DFX B1',
      'DFX S1',
      'DFX W1',
      'DFX F1',
      'Deposit',
      'Withdrawal',
      'Other Fee',
    ]);
    expect(cointrackingRows(entries, 'withoutDfxExport').map((row) => row.type)).toEqual([
      'Deposit',
      'Withdrawal',
      'Other Fee',
    ]);
  });

  it('writes a CSV that a spreadsheet reads as data', () => {
    expect(csvField('BTC')).toBe('BTC');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvField('+1')).toBe("'+1");
    expect(csvField('@SUM')).toBe("'@SUM");
    expect(csvField('-2')).toBe("'-2");
    const csv = cointrackingCsv([rowOf(RECEIVE)]);
    const [header, line, end] = csv.split('\r\n');
    expect(header).toBe(COINTRACKING_COLUMNS.join(','));
    expect(line).toBe(`Deposit,0.005,BTC,,,,,DFX Wallet,,,2026-11-26T08:00:00.000Z,${PAYOUT_TXID},350.00,`);
    expect(end).toBe('');
    expect(cointrackingCsv([])).toBe(`${COINTRACKING_COLUMNS.join(',')}\r\n`);
  });
});
