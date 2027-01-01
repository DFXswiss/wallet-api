import {
  buildBusinessReceipt,
  dfxPrice,
  isBusinessKind,
  needsStoredPrice,
  storedFiatCodes,
  valuationTime,
} from '../../src/business-receipts/business-receipt';
import {
  decimalUnits,
  fractionDigits,
  unitAsset,
  unitSymbol,
  unitsDecimal,
} from '../../src/business-receipts/history-amounts';
import type { HistoryEntryDetail } from '../../src/dfx-history/history-entry';
import { RECEIPT_LANGUAGES, ReceiptDocument } from '../../src/receipts/receipt-document';
import { renderReceiptPdf } from '../../src/receipts/receipt-pdf';
import type { StoredPrice } from '../../src/receipts/receipt-price.store';
import {
  ACCOUNT,
  BUY,
  DEPOSIT,
  FIAT_BUY,
  FIAT_DEPOSIT,
  FIAT_PAYOUT,
  FIAT_SALE,
  ISSUED_AT,
  PENDING,
  REFERRAL,
  RETURNED,
  SELL,
  SWAP,
} from './business-receipt.fixtures';

const STORED: StoredPrice = { price: 71_500.25, time: new Date('2026-11-30T11:02:00Z'), source: '1w' };

const build = (
  entry: HistoryEntryDetail,
  currency: 'chf' | 'eur' | 'usd' = 'chf',
  storedPrice: StoredPrice | null = null,
) => buildBusinessReceipt({ walletAccountId: ACCOUNT, entry, currency, storedPrice, issuedAt: ISSUED_AT });

/** The lines as `<label> <sign><units> <asset id>`, for short comparisons. */
const lines = (document: ReceiptDocument) =>
  document.lines.map(
    (line) =>
      `${line.label} ${{ credit: '+', debit: '-', neutral: '' }[line.direction]}${line.amount.units} ${line.amount.asset.id}`,
  );

const drawnText = async (document: ReceiptDocument, language: (typeof RECEIPT_LANGUAGES)[number] = 'en') =>
  (await renderReceiptPdf(document, language)).drawings
    .filter((drawing) => drawing.kind === 'text')
    .map((drawing) => (drawing.kind === 'text' ? drawing.text : ''))
    .join('\n');

describe('history amounts', () => {
  it('turns decimal strings into exact integers, rounded half up beyond the decimals', () => {
    expect(decimalUnits('0.00136', 8)).toBe(136_000n);
    expect(decimalUnits('100', 2)).toBe(10_000n);
    expect(decimalUnits('1.005', 2)).toBe(101n);
    expect(decimalUnits('1.0049', 2)).toBe(100n);
    expect(decimalUnits('1e-5', 8)).toBeNull();
    expect(decimalUnits('-1', 8)).toBeNull();
    expect(fractionDigits('0.30125')).toBe(5);
    expect(fractionDigits('7')).toBe(0);
    expect(fractionDigits('x')).toBe(0);
    expect(unitsDecimal(150_000n, 8)).toBe('0.0015');
    expect(unitsDecimal(200n, 2)).toBe('2');
  });

  it('names fiat by its code with two decimals, BTC with eight, and other assets with the decimals they have', () => {
    expect(unitAsset({ currency: 'CHF' }, ['1.234'])).toEqual({ id: 'fiat:CHF', symbol: 'CHF', decimals: 2 });
    expect(unitAsset({ assetId: 'Lightning:BTC' }, ['1'])).toEqual({ id: 'Lightning:BTC', symbol: 'BTC', decimals: 8 });
    expect(unitAsset({ assetId: 'Ethereum:ETH' }, ['0.3', '0.0001'])).toMatchObject({ symbol: 'ETH', decimals: 4 });
    expect(unitAsset({ assetId: 'Ethereum:ETH' }, ['0.' + '1'.repeat(25)]).decimals).toBe(18);
    expect(unitAsset({ assetId: 'Ethereum:ETH' }, []).decimals).toBe(0);
    expect(unitSymbol({ assetId: 'NOCOLON' })).toBe('NOCOLON');
  });
});

describe('the receipt of a DFX business transaction', () => {
  it('knows the business kinds and when a stored price is needed', () => {
    expect(isBusinessKind('buy')).toBe(true);
    expect(isBusinessKind('send')).toBe(false);
    expect(needsStoredPrice(BUY)).toBe(true);
    expect(needsStoredPrice(PENDING)).toBe(false);
    expect(needsStoredPrice(DEPOSIT)).toBe(false);
    expect(needsStoredPrice({ ...BUY, kind: 'receive' })).toBe(false);
    expect(valuationTime(BUY).toISOString()).toBe('2026-11-30T11:00:00.000Z');
    expect(valuationTime(RETURNED).toISOString()).toBe(RETURNED.time);
  });

  it('values a buy in its own currency with the rate of the DFX transaction, fees included', async () => {
    const document = build(BUY, 'chf', STORED);
    expect(document.title).toBe('title.businessTransaction');
    expect(document.status).toBe('status.completed');
    expect(document.reference).toMatch(/^d-B1-[0-9a-f]{8}$/);
    expect(lines(document)).toEqual([
      'line.paidToDfx -10000 fiat:CHF',
      'line.receivedFromDfx +136000 Bitcoin:BTC',
      'line.feeDfx 125 fiat:CHF',
      'line.feePayoutNetwork 50 fiat:CHF',
    ]);
    expect(document.total).toBeNull();
    expect(document.valuation).toMatchObject({
      state: 'valued',
      currency: 'chf',
      rate: { price: 72_000, time: new Date('2026-11-30T11:00:00Z') },
      source: 'valuation.source.dfxTransaction',
      furtherRates: [{ rate: { asset: { id: 'fiat:CHF' }, price: 1 }, source: 'valuation.source.faceValue' }],
    });
    expect(document.notes).toEqual(['note.businessView', 'note.feesIncluded', 'note.records']);
    expect(document.overview.map((field) => field.label)).toEqual([
      'field.wallet',
      'field.type',
      'field.transactionTime',
      'field.completedAt',
      'field.paymentMethod',
    ]);
    const text = await drawnText(document);
    expect(text).toContain('Receipt of a DFX transaction');
    expect(text).toContain('-100.00 CHF');
    expect(text).toContain('+0.00136000 BTC');
    // 0.00136 BTC at the printed rate of 72,000.00 CHF.
    expect(text).toContain('+97.92 CHF');
    expect(text).toContain('1 BTC = 72,000.00 CHF');
    expect(text).toContain('1 CHF = 1.00 CHF');
    expect(text).toContain('Exchange rate of the DFX transaction');
    expect(text).toContain('DFX fee (included)');
  });

  it('values a buy in another currency with the stored price, and says which amounts have no value', async () => {
    const document = build(BUY, 'eur', STORED);
    expect(document.valuation).toMatchObject({
      state: 'valued',
      rate: { price: 71_500.25, time: STORED.time },
      source: 'valuation.source.storedHistory',
      furtherRates: [],
    });
    expect(document.notes).toContain('note.partlyValued');
    const text = await drawnText(document);
    expect(text).toContain('+97.24 EUR');
    expect(text).not.toContain('-100.00 EUR');
    // Without a stored price no amount of it has a value.
    expect(build(BUY, 'eur', null).valuation).toEqual({ state: 'missing', currency: 'eur', reason: 'noPriceAtTime' });
  });

  it('renders a bank payout from the fiat balance with its movements, in every language', async () => {
    expect(isBusinessKind('payout')).toBe(true);
    const document = build(FIAT_PAYOUT);
    expect(document.status).toBe('status.completed');
    expect(lines(document)).toEqual(['line.bankPayout -25000 fiat:CHF']);
    expect(document.valuation).toMatchObject({
      state: 'valued',
      rate: { asset: { id: 'fiat:CHF' }, price: 1 },
      source: 'valuation.source.faceValue',
    });
    expect(document.overview[1]).toEqual({
      label: 'field.type',
      value: { kind: 'label', key: 'type.business.payout' },
    });
    expect(document.overview.map((field) => field.label)).toContain('field.paymentMethod');
    expect(document.references.map((section) => section.title)).toEqual([
      'section.dfxTransaction',
      'section.fiatMovement',
      'section.fiatMovement',
    ]);
    // the DFX order it belongs to
    expect(document.references[0].fields[0]).toEqual({
      label: 'field.dfxReference',
      value: { kind: 'text', text: 'PO1', monospace: true },
    });
    expect(document.references[2].fields).toEqual([
      { label: 'field.movementType', value: { kind: 'label', key: 'fiatMovement.PayoutSent' } },
      { label: 'field.direction', value: { kind: 'label', key: 'direction.out' } },
      {
        label: 'field.amount',
        value: { kind: 'amount', amount: { asset: { id: 'fiat:CHF', symbol: 'CHF', decimals: 2 }, units: 25_000n } },
      },
      { label: 'field.bookedAt', value: { kind: 'time', time: new Date('2026-12-02T09:00:00.000Z') } },
    ]);
    const english = await drawnText(document);
    expect(english).toContain('Bank payout from the DFX balance');
    expect(english).toContain('Movement of the DFX balance');
    expect(english).toContain('Payout sent');
    expect(english).toContain('-250.00 CHF');
    expect(await drawnText(document, 'de')).toContain('Bankauszahlung aus dem DFX-Guthaben');
    expect(await drawnText(document, 'fr')).toContain('Versement bancaire depuis le solde DFX');
    expect(await drawnText(document, 'it')).toContain('Bonifico in uscita dal saldo DFX');
    // in another currency without a stored rate between the two (dfx.fiat-rates did not run) the receipt states none
    expect(build(FIAT_PAYOUT, 'eur').valuation).toEqual({ state: 'missing', currency: 'eur', reason: 'noPriceAtTime' });
    // with the stored rate of CHF in EUR at the valuation time, the payout is valued with it
    const stored = { price: 1.0625, time: new Date('2026-12-02T09:00:00.000Z'), source: '1d' as const };
    const valued = buildBusinessReceipt({
      walletAccountId: ACCOUNT,
      entry: FIAT_PAYOUT,
      currency: 'eur',
      storedPrice: null,
      storedFiatPrices: { CHF: stored },
      issuedAt: ISSUED_AT,
    });
    expect(valued.valuation).toMatchObject({
      state: 'valued',
      currency: 'eur',
      rate: { asset: { id: 'fiat:CHF' }, currency: 'eur', price: 1.0625, time: stored.time },
      source: 'valuation.source.storedHistory',
      furtherRates: [],
    });
    expect(await drawnText(valued)).toContain('265.63');
  });

  it('names the other fiat currencies of a valued business transaction that a stored rate values', () => {
    expect(storedFiatCodes(FIAT_PAYOUT, 'eur')).toEqual(['CHF']);
    expect(storedFiatCodes(FIAT_PAYOUT, 'chf')).toEqual([]);
    // fees count, once per currency; a fee in an asset and a currency without a stored rate do not
    const fees: HistoryEntryDetail = {
      ...FIAT_PAYOUT,
      fiatLegs: [...FIAT_PAYOUT.fiatLegs, { currency: 'USD', amount: '1.00', direction: 'out' }],
      fees: [
        { kind: 'bank', amount: '1.00', currency: 'EUR' },
        { kind: 'bank', amount: '2.00', currency: 'CHF' },
        { kind: 'network', amount: '0.0001', assetId: 'Bitcoin:BTC' },
      ],
    };
    expect(storedFiatCodes(fees, 'usd')).toEqual(['CHF', 'EUR']);
    // only a valued business transaction
    expect(storedFiatCodes({ ...FIAT_PAYOUT, state: 'processing' }, 'eur')).toEqual([]);
    expect(storedFiatCodes({ ...FIAT_PAYOUT, kind: 'receive' }, 'eur')).toEqual([]);
  });

  it('shows a returned payout as paid out and returned, not as a bank payout of the whole amount', async () => {
    const returned: HistoryEntryDetail = {
      ...FIAT_PAYOUT,
      state: 'returned',
      fiatLegs: [
        { currency: 'CHF', amount: '250.00', direction: 'out' },
        { currency: 'CHF', amount: '250.00', direction: 'in' },
      ],
    };
    const document = build(returned);
    expect(document.status).toBe('status.returned');
    expect(lines(document)).toEqual(['line.bankPayout -25000 fiat:CHF', 'line.chargeback +25000 fiat:CHF']);
    const text = await drawnText(document);
    expect(text).toContain('-250.00 CHF');
    expect(text).toContain('+250.00 CHF');
    expect(text).toContain('Returned');
  });

  it('shows a released buy from the fiat balance as paid and returned, without a value', async () => {
    const released: HistoryEntryDetail = {
      ...FIAT_BUY,
      state: 'failed',
      fiatLegs: [
        { currency: 'EUR', amount: '50.00', direction: 'out' },
        { currency: 'EUR', amount: '50.00', direction: 'in' },
      ],
      times: { ...FIAT_BUY.times, completed: null },
    };
    const document = build(released, 'eur');
    expect(document.status).toBe('status.failed');
    expect(lines(document)).toEqual(['line.paidToDfx -5000 fiat:EUR', 'line.chargeback +5000 fiat:EUR']);
    expect(document.valuation).toEqual({ state: 'missing', currency: 'eur', reason: 'notCompleted' });
    expect(await drawnText(document, 'de')).toContain('Zurückerstattet');
  });

  it('labels what came back to the fiat balance of a failed DFX buy paid from it as returned', async () => {
    const failed: HistoryEntryDetail = {
      ...BUY,
      state: 'failed',
      legs: [],
      fiatLegs: [
        { currency: 'CHF', amount: '100', direction: 'out' },
        { currency: 'CHF', amount: '100.00', direction: 'in' },
      ],
      times: { ...BUY.times, completed: null },
      dfx: { uid: 'B1', state: 'Failed', reason: null },
    };
    const document = build(failed);
    expect(lines(document)).toEqual([
      'line.paidToDfx -10000 fiat:CHF',
      'line.chargeback +10000 fiat:CHF',
      'line.feeDfx 125 fiat:CHF',
      'line.feePayoutNetwork 50 fiat:CHF',
    ]);
    expect(await drawnText(document)).toContain('Returned');
  });

  it('renders a deposit, a buy from the fiat balance, and credited sale proceeds as business receipts', async () => {
    const deposit = build(FIAT_DEPOSIT, 'eur');
    expect(lines(deposit)).toEqual(['line.bankDeposit +8000 fiat:EUR']);
    expect(deposit.overview[1].value).toEqual({ kind: 'label', key: 'type.business.deposit' });
    // without an order: no DFX reference, the time of the last update only
    expect(deposit.references[0].fields.map((field) => field.label)).toEqual(['field.updatedAt']);
    expect(deposit.references[1].fields[0].value).toEqual({ kind: 'label', key: 'fiatMovement.DepositCredited' });
    expect(lines(build(FIAT_BUY, 'eur'))).toEqual(['line.paidToDfx -3000 fiat:EUR']);
    expect(lines(build(FIAT_SALE, 'eur'))).toEqual(['line.receivedFromDfx +4550 fiat:EUR']);
    expect(build(FIAT_SALE, 'eur').valuation).toMatchObject({ state: 'valued', source: 'valuation.source.faceValue' });
    // a movement type the texts do not know is printed as it is; a malformed amount is left out
    const odd = build({
      ...FIAT_DEPOSIT,
      fiatMovements: [
        { id: 'z1', type: 'SomethingNew', currency: 'EUR', amount: 'x', direction: 'in', time: FIAT_DEPOSIT.time },
      ],
    });
    expect(odd.references[1].fields.map((field) => [field.label, field.value.kind])).toEqual([
      ['field.movementType', 'text'],
      ['field.direction', 'label'],
      ['field.bookedAt', 'time'],
    ]);
    const text = await drawnText(odd, 'de');
    expect(text).toContain('SomethingNew');
    expect(text).toContain('Gebucht am');
  });

  it('reads a rate of DFX the way that matches the amounts, also when it is stated the other way round', () => {
    expect(dfxPrice(SELL, 'Bitcoin:BTC', 'EUR')).toBeCloseTo(70_000.07, 2);
    expect(dfxPrice(BUY, 'Bitcoin:BTC', 'CHF')).toBe(72_000);
    expect(dfxPrice(BUY, 'Bitcoin:BTC', 'EUR')).toBeNull();
    expect(dfxPrice(SWAP, 'Bitcoin:BTC', 'CHF')).toBeNull();
    // An unusable rate without fees gives way to the final rate; none at all is no price.
    const final = { ...BUY, rates: [{ ...BUY.rates[0], rate: '0' }, BUY.rates[1]] };
    expect(dfxPrice(final, 'Bitcoin:BTC', 'CHF')).toBe(73_529.41);
    expect(dfxPrice({ ...BUY, rates: [] }, 'Bitcoin:BTC', 'CHF')).toBeNull();
    expect(dfxPrice({ ...BUY, legs: [{ ...BUY.legs[0], amount: '0' }] }, 'Bitcoin:BTC', 'CHF')).toBeNull();
  });

  it('values an asset priced below one at the full rate of the DFX transaction, not at a rate rounded to cents', async () => {
    const document = build({
      ...BUY,
      legs: [{ assetId: 'Ethereum:USDT', amount: '10000', direction: 'in' }],
      fiatLegs: [{ currency: 'CHF', amount: '7934', direction: 'out' }],
      fees: [],
      rates: [{ from: 'CHF', to: 'Ethereum:USDT', rate: '1.26039', kind: 'exchange' }],
    });
    const text = await drawnText(document);
    expect(text).toContain('1 USDT = 0.793405 CHF');
    // 10,000 USDT at the stated 0.793405 CHF.
    expect(text).toContain('+7,934.05 CHF');
  });

  it('lists the network fee of the wallet as a debit on top of a sell', async () => {
    const document = build(SELL, 'eur');
    expect(lines(document)).toEqual([
      'line.paidToDfx -200000 Bitcoin:BTC',
      'line.receivedFromDfx +14000 fiat:EUR',
      'line.networkFee -500 Bitcoin:BTC',
      'line.feeDfx 2000 Bitcoin:BTC',
    ]);
    const text = await drawnText(document, 'de');
    expect(text).toContain('Netzwerkgebühr');
    expect(text).toContain("1 BTC = 70'000.07 EUR");
  });

  it('values a swap only where it has a price, and shows a payout that only DFX reported', async () => {
    const document = build(SWAP, 'chf', STORED);
    expect(lines(document)).toEqual([
      'line.paidToDfx -1000000 Bitcoin:BTC',
      'line.receivedFromDfx +30125 Ethereum:ETH',
      'line.feeDfx 10000 Bitcoin:BTC',
    ]);
    expect(document.valuation).toMatchObject({ state: 'valued', source: 'valuation.source.storedHistory' });
    expect(document.notes).toContain('note.partlyValued');
    const [, payin, payout] = document.references;
    expect(payin.fields.find((field) => field.label === 'field.blockTime')?.value).toEqual({
      kind: 'label',
      key: 'value.blockTimeUnknown',
    });
    expect(payout.fields.map((field) => field.label)).toEqual([
      'field.network',
      'field.transactionId',
      'field.direction',
      'field.asset',
      'field.blockTime',
      'field.dataSource',
    ]);
    expect(await drawnText(document, 'fr')).toContain('Signalée par DFX');
    // Without the stored price nothing of the swap has a value.
    expect(build(SWAP, 'chf', null).valuation).toMatchObject({ state: 'missing', reason: 'noPriceAtTime' });
  });

  it.each([
    ['en', 'Expected from DFX (estimated)', 'Received from DFX'],
    ['de', 'Von DFX erwartet (geschätzt)', 'Von DFX erhalten'],
    ['fr', 'Attendu de DFX (estimation)', 'Reçu de DFX'],
    ['it', 'Atteso da DFX (stima)', 'Ricevuto da DFX'],
  ] as const)('marks what DFX only estimated instead of naming it received (%s)', async (language, mark, received) => {
    expect(RECEIPT_LANGUAGES).toHaveLength(4);
    const legs = SWAP.legs.map((leg) => (leg.direction === 'in' ? { ...leg, estimated: true as const } : leg));
    for (const state of ['pending', 'processing'] as const) {
      const document = build({ ...SWAP, state, legs });
      expect(lines(document).slice(0, 2)).toEqual([
        'line.paidToDfx -1000000 Bitcoin:BTC',
        'line.estimatedFromDfx +30125 Ethereum:ETH',
      ]);
      const text = await drawnText(document, language);
      expect(text).toContain(mark);
      expect(text).not.toContain(received);
    }
    // The estimated proceeds of a sale as well, and never an amount DFX paid out.
    const sale = build({ ...SELL, state: 'processing', fiatLegs: [{ ...SELL.fiatLegs[0], estimated: true }] }, 'eur');
    expect(lines(sale)[1]).toBe('line.estimatedFromDfx +14000 fiat:EUR');
    expect(await drawnText(build(SWAP), language)).not.toContain(mark);
  });

  it('marks what went back of a returned buy, valued at its face value', async () => {
    const document = build(RETURNED);
    expect(document.status).toBe('status.returned');
    expect(lines(document)).toEqual([
      'line.paidToDfx -10000 fiat:CHF',
      'line.chargeback +9900 fiat:CHF',
      'line.feeBank 100 fiat:CHF',
    ]);
    expect(document.valuation).toMatchObject({ state: 'valued', source: 'valuation.source.faceValue' });
    expect(document.overview.map((field) => field.label)).not.toContain('field.completedAt');
    const dfx = document.references[0].fields.map((field) => field.label);
    expect(dfx).toEqual(['field.dfxReference', 'field.dfxState', 'field.dfxReason', 'field.updatedAt']);
    expect(await drawnText(document, 'it')).toContain('NameMismatch');
  });

  it('values nothing of a transaction that is not completed and says so', async () => {
    const document = build(PENDING, 'chf', STORED);
    expect(document.status).toBe('status.waiting');
    expect(document.valuation).toEqual({ state: 'missing', currency: 'chf', reason: 'notCompleted' });
    expect(document.notes).toEqual(['note.businessView', 'note.notCompleted', 'note.records']);
    expect(await drawnText(document)).toContain('Not stated: the transaction is not completed.');
    expect(build({ ...PENDING, state: 'processing' }).status).toBe('status.processing');
    expect(build({ ...PENDING, state: 'failed' }).status).toBe('status.failed');
  });

  it('gives an unassigned deposit its receipt, the deposit first', () => {
    const document = build({
      ...DEPOSIT,
      fiatLegs: [{ currency: 'CHF', amount: '50', direction: 'out' }, ...DEPOSIT.fiatLegs],
    });
    expect(document.status).toBe('status.unassigned');
    expect(lines(document)).toEqual(['line.bankDeposit +5000 fiat:CHF', 'line.chargeback -5000 fiat:CHF']);
    expect(document.overview.find((field) => field.label === 'field.type')?.value).toEqual({
      kind: 'label',
      key: 'type.business.deposit',
    });
  });

  it('values a referral reward with the stored price', async () => {
    const document = build(REFERRAL, 'usd', STORED);
    expect(lines(document)).toEqual(['line.reward +10000 Bitcoin:BTC']);
    expect(document.valuation).toMatchObject({ state: 'valued', source: 'valuation.source.storedHistory' });
    expect(document.notes).toEqual(['note.businessView', 'note.records']);
    expect(await drawnText(document)).toContain('+7.15 USD');
  });

  it('leaves out what the history cannot state: a fee without a unit, a malformed amount, a missing DFX status', () => {
    const document = build({
      ...BUY,
      legs: [{ assetId: 'Bitcoin:BTC', amount: '1e-5', direction: 'in' }],
      fees: [{ kind: 'platform', amount: '1' }],
      paymentMethod: null,
      dfx: null,
      chainTransactions: [{ ...BUY.chainTransactions[0], amount: 'x' }],
    });
    expect(lines(document)).toEqual(['line.paidToDfx -10000 fiat:CHF']);
    expect(document.overview.map((field) => field.label)).not.toContain('field.paymentMethod');
    expect(document.references[0].fields.map((field) => field.label)).toEqual(['field.updatedAt']);
    expect(document.references[1].fields.map((field) => field.label)).not.toContain('field.walletAmount');
  });

  it('renders in every language', async () => {
    for (const language of RECEIPT_LANGUAGES) {
      const { pdf } = await renderReceiptPdf(build(SWAP, 'chf', STORED), language);
      expect(Buffer.from(pdf.slice(0, 5)).toString()).toBe('%PDF-');
    }
  });
});
