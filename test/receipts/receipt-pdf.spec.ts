import { createHash } from 'node:crypto';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import fs = require('node:fs');
import { join } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { buildChainReceipt } from '../../src/bitcoin/receipt/chain-receipt';
import { RECEIPT_LANGUAGES, ReceiptDocument } from '../../src/receipts/receipt-document';
import { AMOUNT_LABEL_WIDTH, PAGE_HEIGHT, PAGE_WIDTH, renderReceiptPdf } from '../../src/receipts/receipt-pdf';
import { RECEIPT_TEXTS } from '../../src/receipts/receipt-texts';
import { NetworkGuard } from '../architecture/network-guard';
import { ISSUED_AT, drawingText, sampleInput } from './receipt.fixtures';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const SAMPLES = join(__dirname, 'samples');

/** A document of another kind than a chain transaction, with every kind of value the model has. */
function genericDocument(): ReceiptDocument {
  const asset = { id: 'Example:EXA', symbol: 'EXA', decimals: 2 };
  return {
    title: 'title.chainTransaction',
    reference: 'EXAMPLE-1',
    issuedAt: ISSUED_AT,
    status: 'status.confirmed',
    overview: [
      { label: 'field.asset', value: { kind: 'text', text: asset.id } },
      { label: 'field.confirmations', value: { kind: 'integer', value: 1234567 } },
      { label: 'field.blockHeight', value: { kind: 'amount', amount: { asset, units: 123456n } } },
    ],
    lines: [{ label: 'line.received', direction: 'credit', amount: { asset, units: 5000n } }],
    total: null,
    valuation: {
      state: 'valued',
      currency: 'eur',
      rate: { asset, currency: 'eur', price: 2, time: ISSUED_AT },
      source: 'valuation.source.storedHistory',
    },
    references: [],
    notes: [],
  };
}

describe('the receipt renderer', () => {
  // The fixed samples: the sample transaction of receipt.fixtures.ts (an outgoing payment, confirmed, valued in CHF,
  // issued at a fixed time) in every language. A sample file holds the SHA-256 of the PDF and every text and rule the
  // renderer drew, with position, font, and size; a change of the layout or of a text shows in its diff.
  it.each(RECEIPT_LANGUAGES)('renders the sample receipt in %s exactly as the fixed sample', async (language) => {
    const { pdf, drawings } = await renderReceiptPdf(buildChainReceipt(sampleInput()), language);
    const expected = fs.readFileSync(join(SAMPLES, `chain-receipt.${language}.txt`), 'utf8');
    expect(`sha256 ${sha256(pdf)}\n${drawingText(drawings)}\n`).toBe(expected);
  });

  it('gives the same bytes for the same document', async () => {
    const document = buildChainReceipt(sampleInput());
    const first = await renderReceiptPdf(document, 'de');
    const second = await renderReceiptPdf(document, 'de');
    expect(Buffer.from(first.pdf).equals(Buffer.from(second.pdf))).toBe(true);
  });

  it('writes a valid PDF of A4 pages with the standard fonts only, dated at the time of issue', async () => {
    const { pdf } = await renderReceiptPdf(buildChainReceipt(sampleInput()), 'fr');
    expect(Buffer.from(pdf.subarray(0, 5)).toString('latin1')).toBe('%PDF-');
    const loaded = await PDFDocument.load(pdf, { updateMetadata: false });
    expect(loaded.getPages().map((page) => page.getSize())).toEqual([{ width: PAGE_WIDTH, height: PAGE_HEIGHT }]);
    expect(loaded.getCreationDate()).toEqual(ISSUED_AT);
    expect(loaded.getProducer()).toBe('wallet-api');
    expect(loaded.getTitle()).toMatch(/^Justificatif de transaction Bitcoin-c0ffee/);
    const text = Buffer.from(pdf).toString('latin1');
    // Only the three standard fonts, referenced by name: nothing is embedded, nothing is loaded.
    expect([...text.matchAll(/\/BaseFont \/([\w-]+)/g)].map((match) => match[1]).sort()).toEqual([
      'Courier',
      'Helvetica',
      'Helvetica-Bold',
    ]);
    expect(text).not.toMatch(/\/FontFile|\/Image|\/URI|\/JavaScript|\/Launch|\/GoToR/);
  });

  it('opens no connection, resolves no name, starts no program, and reads no file while it renders', async () => {
    const guard = new NetworkGuard();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const reads = [jest.spyOn(fs, 'readFileSync'), jest.spyOn(fs, 'openSync'), jest.spyOn(fs.promises, 'readFile')];
    guard.install();
    try {
      for (const language of RECEIPT_LANGUAGES) {
        await renderReceiptPdf(buildChainReceipt(sampleInput()), language);
      }
      await renderReceiptPdf(genericDocument(), 'en');
    } finally {
      guard.uninstall();
    }
    expect(guard.take()).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    reads.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  });

  it('renders a document of another kind: every value kind, a value column in its currency, no total or notes', async () => {
    const { drawings } = await renderReceiptPdf(genericDocument(), 'de');
    const texts = drawings.flatMap((drawing) => (drawing.kind === 'text' ? [drawing.text] : []));
    expect(texts).toEqual(
      expect.arrayContaining([
        'Example:EXA',
        "1'234'567",
        "1'234.56 EXA",
        'Wert (EUR)',
        '+50.00 EXA',
        '+100.00 EUR',
        '1 EXA = 2.00 EUR',
      ]),
    );
    expect(texts).not.toContain(RECEIPT_TEXTS.de['section.notes']);
    expect(texts).not.toContain(RECEIPT_TEXTS.de['line.netChange']);
  });

  it('values each line at the rate of its asset, prints every rate, and leaves a line without a rate unvalued', async () => {
    const document = genericDocument();
    const other = { id: 'Other:OTH', symbol: 'OTH', decimals: 2 };
    const unpriced = { id: 'Unpriced:UNP', symbol: 'UNP', decimals: 2 };
    document.lines = [
      ...document.lines,
      { label: 'line.sentTo', direction: 'debit', amount: { asset: other, units: 300n } },
      { label: 'line.networkFee', direction: 'debit', amount: { asset: unpriced, units: 700n } },
    ];
    document.valuation = {
      state: 'valued',
      currency: 'eur',
      rate: { asset: document.lines[0].amount.asset, currency: 'eur', price: 2, time: ISSUED_AT },
      source: 'valuation.source.storedHistory',
      furtherRates: [
        {
          rate: { asset: other, currency: 'eur', price: 10, time: ISSUED_AT },
          source: 'valuation.source.storedHistory',
        },
      ],
    };
    const { drawings } = await renderReceiptPdf(document, 'en');
    const texts = drawings.flatMap((drawing) => (drawing.kind === 'text' ? [drawing.text] : []));
    expect(texts).toEqual(
      expect.arrayContaining(['+100.00 EUR', '-30.00 EUR', '1 EXA = 2.00 EUR', '1 OTH = 10.00 EUR', '-7.00 UNP']),
    );
    expect(texts.filter((text) => text.endsWith(' EUR') && text.startsWith('-'))).toEqual(['-30.00 EUR']);
    expect(texts.filter((text) => text === RECEIPT_TEXTS.en['valuation.rate'])).toHaveLength(2);
  });

  it('shrinks an amount that is wider than its column to fit it', async () => {
    const asset = { id: 'Bitcoin:BTC', symbol: 'BTC', decimals: 8 };
    const document = genericDocument();
    document.lines = [
      { label: 'line.received', direction: 'credit', amount: { asset, units: 2_100_000_000_000_000n } },
    ];
    document.valuation = {
      state: 'valued',
      currency: 'chf',
      rate: { asset, currency: 'chf', price: 99_999_999.99, time: ISSUED_AT },
      source: 'valuation.source.storedHistory',
    };
    const { drawings } = await renderReceiptPdf(document, 'en');
    const value = drawings.find((drawing) => drawing.kind === 'text' && drawing.text.endsWith(' CHF'));
    expect(value).toMatchObject({ text: '+2,099,999,999,790,000.00 CHF' });
    expect(value).toMatchObject({ font: 'regular' });
    expect((value as { size: number }).size).toBeLessThan(9.5);
  });

  it('breaks long texts and continues on a new page, with the page count in every footer', async () => {
    const document = genericDocument();
    const asset = { id: 'Example:EXA', symbol: 'EXA', decimals: 2 };
    document.lines = Array.from({ length: 60 }, (_, index) => ({
      label: 'line.sentTo' as const,
      detail: `${'x'.repeat(80)}${index}`,
      direction: 'debit' as const,
      amount: { asset, units: BigInt(index + 1) },
    }));
    const { pdf, drawings } = await renderReceiptPdf(document, 'it');
    const pages = (await PDFDocument.load(pdf)).getPageCount();
    expect(pages).toBeGreaterThan(1);
    const footers = drawings.filter((drawing) => drawing.kind === 'text' && drawing.text.startsWith('Pagina '));
    expect(footers.map((drawing) => (drawing as { text: string }).text)).toEqual(
      Array.from({ length: pages }, (_, index) => `Pagina ${index + 1} di ${pages}`),
    );
    // No text below the footer rule or above the top margin.
    for (const drawing of drawings) {
      if (drawing.kind === 'text' && !/^(Pagina|Generata il)/.test(drawing.text)) {
        expect(drawing.y).toBeGreaterThan(80);
        expect(drawing.y).toBeLessThan(PAGE_HEIGHT - 50);
      }
    }
  });

  it('can draw every text of every language with the standard fonts (Windows-1252)', async () => {
    const pdf = await PDFDocument.create();
    const fonts = await Promise.all(
      [StandardFonts.Helvetica, StandardFonts.HelveticaBold].map((font) => pdf.embedFont(font)),
    );
    for (const language of RECEIPT_LANGUAGES) {
      for (const text of Object.values(RECEIPT_TEXTS[language])) {
        fonts.forEach((font) => expect(() => font.encodeText(text)).not.toThrow());
      }
    }
  });

  it('fits every amount label of every language on one line of the description column, also bold', async () => {
    const pdf = await PDFDocument.create();
    const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    for (const language of RECEIPT_LANGUAGES) {
      const labels = Object.entries(RECEIPT_TEXTS[language]).filter(([key]) => key.startsWith('line.'));
      expect(labels.length).toBeGreaterThan(0);
      for (const [, text] of labels) {
        expect(bold.widthOfTextAtSize(text, 9.5)).toBeLessThanOrEqual(AMOUNT_LABEL_WIDTH);
      }
    }
  });

  it('renders a receipt without a fiat value: no value column, and the reason in the valuation', async () => {
    const pending = sampleInput();
    pending.transaction = { ...pending.transaction, status: 'mempool', blockHeight: null, blockHash: null };
    const { drawings } = await renderReceiptPdf(buildChainReceipt(pending), 'en');
    const texts = drawings.flatMap((drawing) => (drawing.kind === 'text' ? [drawing.text] : []));
    expect(texts).toEqual(
      expect.arrayContaining([
        'Pending (not confirmed yet)',
        'Fiat value',
        RECEIPT_TEXTS.en['valuation.missing.notConfirmed'],
      ]),
    );
    expect(texts.filter((text) => text.startsWith('Value ('))).toEqual([]);
    expect(texts.filter((text) => text.endsWith(' CHF'))).toEqual([]);
  });

  it('has the same keys in every language, none empty', () => {
    const keys = Object.keys(RECEIPT_TEXTS.en).sort();
    for (const language of RECEIPT_LANGUAGES) {
      expect(Object.keys(RECEIPT_TEXTS[language]).sort()).toEqual(keys);
      expect(Object.values(RECEIPT_TEXTS[language]).filter((text) => text.trim() === '')).toEqual([]);
    }
  });
});
