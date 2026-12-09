import { PDFDocument, PDFFont, PDFPage, StandardFonts } from 'pdf-lib';
import type {
  ReceiptDocument,
  ReceiptField,
  ReceiptLanguage,
  ReceiptLine,
  ReceiptRate,
  ReceiptSourcedRate,
  ReceiptValuation,
  ReceiptValue,
} from './receipt-document';
import { fiatCents, formatAmount, formatCents, formatInteger, formatPrice, formatTime } from './receipt-format';
import { RECEIPT_TEXTS, ReceiptTextKey } from './receipt-texts';

/**
 * Renders a receipt document (receipt-document.ts) as a PDF of A4 pages, in the process, from the document alone: no
 * file, font, or image is loaded and nothing is fetched. The text uses the PDF standard fonts Helvetica,
 * Helvetica-Bold, and Courier, which every PDF reader has, so nothing is embedded. The output depends only on the
 * document and the language: the creation date is the document's `issuedAt`, the producer is fixed, and pdf-lib's
 * resource names come from its seeded generator, so the same document gives the same bytes.
 *
 * Layout after LedgerReport's balance report (see the notice in receipt-format.ts): a title, a rule, labels in a left
 * column with their values aligned in a second column, a rule, and the time of generation in the footer; here with an
 * amounts table, the valuation with its rate and price time, the chain transactions, and page numbers.
 */

/** A4 in PDF points. */
export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;
/** 20 mm, the margin of LedgerReport's report. */
const MARGIN = 56.69;
const RIGHT = PAGE_WIDTH - MARGIN;
/** The value column, 60 mm from the page edge as in LedgerReport's report. */
const VALUE_X = 170.08;
/** Lowest baseline of the content; the footer is below it. */
const CONTENT_BOTTOM = MARGIN + 36;

const DESCRIPTION_RIGHT = 262;
/** The width an amount label (`line.*` of the catalog) has, bold, at the body size. */
export const AMOUNT_LABEL_WIDTH = DESCRIPTION_RIGHT - MARGIN;
const AMOUNT_RIGHT = 430;
const AMOUNT_LEFT = 270;
const FIAT_LEFT = 440;

const SIZE = { title: 18, heading: 11, body: 9.5, mono: 8.5, small: 7.5 } as const;
const LEADING = 1.45;

export type ReceiptFont = 'regular' | 'bold' | 'mono';

/** What the renderer drew, in order: for the tests, which compare it with a fixed sample. */
export type ReceiptDrawing =
  | { page: number; kind: 'text'; x: number; y: number; font: ReceiptFont; size: number; text: string }
  | { page: number; kind: 'rule'; x1: number; x2: number; y: number; width: number };

export type RenderedReceipt = { pdf: Uint8Array; drawings: ReceiptDrawing[] };

const round = (value: number) => Math.round(value * 100) / 100;

class Canvas {
  readonly drawings: ReceiptDrawing[] = [];
  readonly pages: PDFPage[] = [];
  y = PAGE_HEIGHT - MARGIN;

  constructor(
    private readonly pdf: PDFDocument,
    private readonly fonts: Record<ReceiptFont, PDFFont>,
  ) {
    this.newPage();
  }

  private newPage(): void {
    this.pages.push(this.pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]));
    this.y = PAGE_HEIGHT - MARGIN;
  }

  /** Starts a new page unless `height` points fit above the footer. */
  ensure(height: number): void {
    if (this.y - height < CONTENT_BOTTOM) {
      this.newPage();
    }
  }

  width(text: string, font: ReceiptFont, size: number): number {
    return this.fonts[font].widthOfTextAtSize(text, size);
  }

  text(text: string, x: number, font: ReceiptFont, size: number, page = this.pages.length - 1, y = this.y): void {
    this.pages[page].drawText(text, { x, y, size, font: this.fonts[font] });
    this.drawings.push({ page: page + 1, kind: 'text', x: round(x), y: round(y), font, size: round(size), text });
  }

  /** `text` ending at `right`; shrunk when it is wider than `right - left`. */
  textRight(text: string, left: number, right: number, font: ReceiptFont, size: number): void {
    const full = this.width(text, font, size);
    const fitted = full > right - left ? (size * (right - left)) / full : size;
    this.text(text, right - this.width(text, font, fitted), font, fitted);
  }

  rule(width: number, page = this.pages.length - 1, y = this.y): void {
    this.pages[page].drawLine({ start: { x: MARGIN, y }, end: { x: RIGHT, y }, thickness: width });
    this.drawings.push({ page: page + 1, kind: 'rule', x1: round(MARGIN), x2: round(RIGHT), y: round(y), width });
  }

  /** Breaks `text` into lines of at most `width` points: at spaces, and inside a word that is longer than a line. */
  wrap(text: string, font: ReceiptFont, size: number, width: number): string[] {
    const lines: string[] = [];
    let current = '';
    for (const word of text.split(' ')) {
      const candidate = current === '' ? word : `${current} ${word}`;
      if (this.width(candidate, font, size) <= width) {
        current = candidate;
        continue;
      }
      if (current !== '') {
        lines.push(current);
      }
      current = '';
      for (const char of word) {
        if (current !== '' && this.width(current + char, font, size) > width) {
          lines.push(current);
          current = '';
        }
        current += char;
      }
    }
    lines.push(current);
    return lines;
  }

  /** A paragraph of wrapped lines from `x` to `right`, moving the cursor below it. */
  paragraph(text: string, x: number, right: number, font: ReceiptFont, size: number): void {
    for (const line of this.wrap(text, font, size, right - x)) {
      this.ensure(size * LEADING);
      this.text(line, x, font, size);
      this.y -= size * LEADING;
    }
  }
}

function t(language: ReceiptLanguage, key: ReceiptTextKey): string {
  return RECEIPT_TEXTS[language][key];
}

function valueText(value: ReceiptValue, language: ReceiptLanguage): { text: string; font: ReceiptFont } {
  switch (value.kind) {
    case 'text':
      return { text: value.text, font: value.monospace ? 'mono' : 'regular' };
    case 'label':
      return { text: t(language, value.key), font: 'regular' };
    case 'time':
      return { text: formatTime(value.time, language), font: 'regular' };
    case 'integer':
      return { text: formatInteger(value.value, language), font: 'regular' };
    case 'amount':
      return { text: formatAmount(value.amount, language), font: 'regular' };
  }
}

/** Label in the left column, the value wrapped in the value column. */
function field(canvas: Canvas, item: ReceiptField, language: ReceiptLanguage): void {
  const { text, font } = valueText(item.value, language);
  const size = font === 'mono' ? SIZE.mono : SIZE.body;
  const labelLines = canvas.wrap(t(language, item.label), 'regular', SIZE.body, VALUE_X - MARGIN - 8);
  const valueLines = canvas.wrap(text, font, size, RIGHT - VALUE_X);
  const rows = Math.max(labelLines.length, valueLines.length);
  canvas.ensure(rows * SIZE.body * LEADING);
  for (let row = 0; row < rows; row++) {
    if (row < labelLines.length) {
      canvas.text(labelLines[row], MARGIN, 'regular', SIZE.body);
    }
    if (row < valueLines.length) {
      canvas.text(valueLines[row], VALUE_X, font, size);
    }
    canvas.y -= SIZE.body * LEADING;
  }
}

function heading(canvas: Canvas, key: ReceiptTextKey, language: ReceiptLanguage): void {
  canvas.y -= SIZE.body * 0.8;
  canvas.ensure(SIZE.heading * LEADING + SIZE.body * LEADING * 2);
  canvas.text(t(language, key), MARGIN, 'bold', SIZE.heading);
  canvas.y -= SIZE.heading * LEADING;
}

const SIGNS: Readonly<Record<ReceiptLine['direction'], string>> = { credit: '+', debit: '-', neutral: '' };

function signed(line: ReceiptLine, text: string): string {
  return `${SIGNS[line.direction]}${text}`;
}

/** The rates of a valued receipt, the main one first; none for a receipt without a valuation. */
function ratesOf(valuation: ReceiptValuation): ReceiptSourcedRate[] {
  if (valuation.state !== 'valued') {
    return [];
  }
  return [{ rate: valuation.rate, source: valuation.source }, ...(valuation.furtherRates ?? [])];
}

/** The rate that values a line: the first rate of the line's asset, or none (the line has no fiat value). */
function rateOf(valuation: ReceiptValuation, line: ReceiptLine): ReceiptRate | undefined {
  return ratesOf(valuation).find((each) => each.rate.asset.id === line.amount.asset.id)?.rate;
}

function amountRow(
  canvas: Canvas,
  line: ReceiptLine,
  valuation: ReceiptValuation,
  language: ReceiptLanguage,
  font: ReceiptFont,
): void {
  // A label is one line: every amount label of the catalog fits the description column (checked by a test).
  const detailLines =
    line.detail === undefined ? [] : canvas.wrap(line.detail, 'mono', SIZE.small, DESCRIPTION_RIGHT - MARGIN);
  canvas.ensure(SIZE.body * LEADING + detailLines.length * SIZE.small * LEADING);
  canvas.text(t(language, line.label), MARGIN, font, SIZE.body);
  canvas.textRight(signed(line, formatAmount(line.amount, language)), AMOUNT_LEFT, AMOUNT_RIGHT, font, SIZE.body);
  const rate = rateOf(valuation, line);
  if (rate) {
    const cents = fiatCents(line.amount, rate.price);
    canvas.textRight(signed(line, formatCents(cents, valuation.currency, language)), FIAT_LEFT, RIGHT, font, SIZE.body);
  }
  canvas.y -= SIZE.body * LEADING;
  for (const detail of detailLines) {
    canvas.text(detail, MARGIN, 'mono', SIZE.small);
    canvas.y -= SIZE.small * LEADING;
  }
  if (detailLines.length > 0) {
    canvas.y -= SIZE.small * 0.5;
  }
}

function amounts(canvas: Canvas, document: ReceiptDocument, language: ReceiptLanguage): void {
  heading(canvas, 'section.amounts', language);
  const valued = document.valuation.state === 'valued';
  canvas.text(t(language, 'table.description'), MARGIN, 'bold', SIZE.body);
  canvas.textRight(t(language, 'table.amount'), AMOUNT_LEFT, AMOUNT_RIGHT, 'bold', SIZE.body);
  if (valued) {
    const header = `${t(language, 'table.value')} (${document.valuation.currency.toUpperCase()})`;
    canvas.textRight(header, FIAT_LEFT, RIGHT, 'bold', SIZE.body);
  }
  canvas.y -= SIZE.body * 0.6;
  canvas.rule(0.5);
  canvas.y -= SIZE.body * LEADING;
  for (const line of document.lines) {
    amountRow(canvas, line, document.valuation, language, 'regular');
  }
  if (document.total) {
    canvas.ensure(SIZE.body * LEADING * 2);
    canvas.y += SIZE.body * 0.6;
    canvas.rule(0.5);
    canvas.y -= SIZE.body * LEADING;
    amountRow(canvas, document.total, document.valuation, language, 'bold');
  }
}

function valuation(canvas: Canvas, document: ReceiptDocument, language: ReceiptLanguage): void {
  heading(canvas, 'section.valuation', language);
  const value = document.valuation;
  if (value.state === 'missing') {
    field(
      canvas,
      { label: 'valuation.missing', value: { kind: 'label', key: `valuation.missing.${value.reason}` } },
      language,
    );
    return;
  }
  ratesOf(value).forEach(({ rate, source }, index) => {
    if (index > 0) {
      canvas.y -= SIZE.body * 0.5;
    }
    const text = `1 ${rate.asset.symbol} = ${formatPrice(rate.price, value.currency, language)}`;
    field(canvas, { label: 'valuation.rate', value: { kind: 'text', text } }, language);
    field(canvas, { label: 'valuation.priceTime', value: { kind: 'time', time: rate.time } }, language);
    field(canvas, { label: 'valuation.source', value: { kind: 'label', key: source } }, language);
  });
}

function footers(canvas: Canvas, document: ReceiptDocument, language: ReceiptLanguage): void {
  const pages = canvas.pages.length;
  const generated = `${t(language, 'footer.generatedOn')}: ${formatTime(document.issuedAt, language)}`;
  for (let page = 0; page < pages; page++) {
    const y = MARGIN;
    canvas.rule(0.3, page, y + SIZE.small * 1.8);
    canvas.text(generated, MARGIN, 'regular', SIZE.small, page, y);
    const number = t(language, 'footer.page')
      .replace('{page}', String(page + 1))
      .replace('{pages}', String(pages));
    const x = RIGHT - canvas.width(number, 'regular', SIZE.small);
    canvas.text(number, x, 'regular', SIZE.small, page, y);
  }
}

export async function renderReceiptPdf(document: ReceiptDocument, language: ReceiptLanguage): Promise<RenderedReceipt> {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  const title = t(language, document.title);
  pdf.setTitle(`${title} ${document.reference}`);
  pdf.setLanguage(language);
  pdf.setCreator('wallet-api');
  pdf.setProducer('wallet-api');
  pdf.setCreationDate(document.issuedAt);
  pdf.setModificationDate(document.issuedAt);
  const fonts: Record<ReceiptFont, PDFFont> = {
    regular: await pdf.embedFont(StandardFonts.Helvetica),
    bold: await pdf.embedFont(StandardFonts.HelveticaBold),
    mono: await pdf.embedFont(StandardFonts.Courier),
  };
  const canvas = new Canvas(pdf, fonts);

  canvas.y -= SIZE.title;
  canvas.text(title, MARGIN, 'bold', SIZE.title);
  canvas.y -= SIZE.title * 0.8;
  canvas.rule(1);
  canvas.y -= SIZE.body * LEADING * 1.4;

  const head: ReceiptField[] = [
    { label: 'field.reference', value: { kind: 'text', text: document.reference, monospace: true } },
    { label: 'field.issuedAt', value: { kind: 'time', time: document.issuedAt } },
    { label: 'field.status', value: { kind: 'label', key: document.status } },
    ...document.overview,
  ];
  head.forEach((item) => field(canvas, item, language));

  amounts(canvas, document, language);
  valuation(canvas, document, language);
  for (const section of document.references) {
    heading(canvas, section.title, language);
    section.fields.forEach((item) => field(canvas, item, language));
  }
  if (document.notes.length > 0) {
    heading(canvas, 'section.notes', language);
    for (const note of document.notes) {
      canvas.paragraph(t(language, note), MARGIN, RIGHT, 'regular', SIZE.body);
      canvas.y -= SIZE.body * 0.3;
    }
  }
  footers(canvas, document, language);
  // Without object streams (PDF 1.4 style): every object stays readable as it is, also for older readers.
  return { pdf: await pdf.save({ useObjectStreams: false }), drawings: canvas.drawings };
}
