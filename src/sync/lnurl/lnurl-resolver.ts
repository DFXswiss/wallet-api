import { createHash } from 'node:crypto';
import { lnurlOrigin } from '../../config/lnurl-hosts';
import { LnurlFailure, LnurlResolution, ScanToPayOffer } from '../../lnurl/lnurl-offer';
import { LnurlTarget, dfxCallbackPath, lnurlpId } from '../../lnurl/lnurl-target';
import { bolt11ExpiresAt } from '../../spark/bolt11';
import { readSparkInput } from '../../spark/spark-destination';
import { sparkNetwork } from '../../spark/spark-network';
import { LnurlRequestError } from './lnurl-client';

/** What the resolver asks of the network: one JSON GET of a listed host (`LnurlClient.getJson`). */
export type LnurlGetJson = (url: URL) => Promise<unknown>;

export type LnurlResolveRequest = {
  target: LnurlTarget;
  /** The amount the user chose for a pay request without a fixed amount, sats. */
  amountSats?: number;
  /** The amount the user saw before (a renewal), sats: a fixed amount that differs ends as `amountChanged`. */
  seenAmountSats?: number;
  /**
   * The provider's payment the user was offered (OpenCryptoPay): a link that asks for another one by now, or names none,
   * ends as `expired` before an invoice is requested. A new quote of the same payment goes on.
   */
  seenPaymentId?: string;
  /** The time expiries are compared with, Unix milliseconds. */
  now: number;
};

/** The tags of LNURLs that are no pay request; behind a plain LNURL they are the wallet's "not supported" state. */
const NOT_PAY_TAGS = new Set(['withdrawRequest', 'login', 'channelRequest']);
const MSAT_PER_SAT = 1000;
/**
 * The `message` of the DFX API's 404 for a pay request whose quote names no Lightning transfer amount
 * (`createPayRequest` of payment-link.service.ts). Read exactly, as no other answer means "no Lightning".
 */
export const DFX_NO_LIGHTNING_MESSAGE = 'No BTC transfer amount found';
/** A BTC amount of a transfer amount: a decimal string with at most 8 decimals (docs/payment-links.md, 7.2). */
const BTC_AMOUNT = /^(\d{1,8})(?:\.(\d{1,8}))?$/;

class Failure extends Error {
  constructor(
    readonly code: LnurlFailure,
    readonly offer?: ScanToPayOffer,
  ) {
    super(code);
  }
}

function fail(code: LnurlFailure, offer?: ScanToPayOffer): never {
  throw new Failure(code, offer);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function msat(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fail('malformedAnswer');
}

/** The LNURL error form `{ status: 'ERROR', reason }` (LUD-06), for both answers. */
function assertNoLnurlError(answer: Record<string, unknown>): void {
  if (typeof answer.status === 'string' && answer.status.toUpperCase() === 'ERROR') {
    fail('refused');
  }
}

/** The one `text/plain` entry of the metadata (LUD-06: a JSON array of [type, content] pairs, text/plain required). */
function plainDescription(metadata: string): string {
  let entries: unknown;
  try {
    entries = JSON.parse(metadata);
  } catch {
    fail('malformedAnswer');
  }
  if (!Array.isArray(entries)) {
    fail('malformedAnswer');
  }
  const plain = entries.filter(
    (entry) => Array.isArray(entry) && entry.length === 2 && entry[0] === 'text/plain' && typeof entry[1] === 'string',
  );
  return plain.length === 1 ? (plain[0][1] as string) : fail('malformedAnswer');
}

/** A BTC decimal string in whole sats; undefined when it is no such string. */
function btcToSats(amount: unknown): number | undefined {
  const match = typeof amount === 'string' ? BTC_AMOUNT.exec(amount) : null;
  if (!match) {
    return undefined;
  }
  return Number(match[1]) * 100_000_000 + Number((match[2] ?? '').padEnd(8, '0'));
}

/** The Lightning entry of an OpenCryptoPay pay request: method `Lightning`, asset `BTC`, available; its sats. */
function lightningSats(transferAmounts: unknown[]): number | undefined {
  for (const entry of transferAmounts) {
    if (!isRecord(entry) || entry.method !== 'Lightning' || entry.available !== true || !Array.isArray(entry.assets)) {
      continue;
    }
    const btc = entry.assets.find((asset) => isRecord(asset) && asset.asset === 'BTC');
    const sats = isRecord(btc) ? btcToSats(btc.amount) : undefined;
    if (sats !== undefined) {
      return sats;
    }
  }
  return undefined;
}

function isoDate(value: unknown): Date {
  const date = typeof value === 'string' ? new Date(value) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date : fail('malformedAnswer');
}

/** The offer of a pay request, before its invoice: every value checked, OpenCryptoPay recognised. */
function readPayRequest(target: LnurlTarget, answer: unknown, now: number): ScanToPayOffer {
  if (!isRecord(answer)) {
    fail('malformedAnswer');
  }
  assertNoLnurlError(answer);
  if (answer.tag !== 'payRequest') {
    fail(typeof answer.tag === 'string' && NOT_PAY_TAGS.has(answer.tag) ? 'notPayRequest' : 'malformedAnswer');
  }
  const callback = text(answer.callback);
  let callbackUrl: URL | undefined;
  try {
    callbackUrl = callback ? new URL(callback) : undefined;
  } catch {
    callbackUrl = undefined;
  }
  // The callback stays on the server of the link, on exactly its callback route `/v1/lnurlp/cb/<id>` (`dfxCallbackPath`,
  // the only path the DFX API builds a callback on): another origin could be anyone's, and every other path of the DFX
  // API, a pay request route included, is never requested as a callback.
  // The origins are compared as the host list compares hosts (`lnurlOrigin`): a link that names the listed host with its
  // trailing dot keeps the callback the DFX API names without it.
  if (!callbackUrl || lnurlOrigin(callbackUrl) !== lnurlOrigin(target.url) || !dfxCallbackPath(callbackUrl.pathname)) {
    fail('malformedAnswer');
  }
  const metadata = typeof answer.metadata === 'string' ? answer.metadata : fail('malformedAnswer');
  const minSendableMsat = msat(answer.minSendable);
  const maxSendableMsat = msat(answer.maxSendable);
  if (minSendableMsat > maxSendableMsat) {
    fail('malformedAnswer');
  }
  const recipient = isRecord(answer.recipient) ? text(answer.recipient.name) : undefined;
  const displayName = text(answer.displayName);
  const offer: ScanToPayOffer = {
    kind: target.kind,
    ...(target.address ? { address: target.address } : {}),
    link: target.url.toString(),
    host: target.url.host,
    // `dfxCallbackPath` above holds only for `/v1/lnurlp/cb/<id>`, so the callback always names the id.
    linkId: lnurlpId(callbackUrl) as string,
    callback: callbackUrl.toString(),
    metadata,
    description: plainDescription(metadata),
    ...(displayName || recipient
      ? { merchant: { ...(displayName ? { displayName } : {}), ...(recipient ? { recipientName: recipient } : {}) } }
      : {}),
    minSendableMsat,
    maxSendableMsat,
  };
  if (!Array.isArray(answer.transferAmounts) || !isRecord(answer.quote)) {
    return offer;
  }
  return readOpenCryptoPay(offer, answer, answer.transferAmounts, answer.quote, now);
}

/**
 * OpenCryptoPay (docs/payment-links.md, 7.1): the Lightning method is chosen; without an available one the answer is
 * `noLightning`. Its amount must be the fixed amount of the pay request, and the quote must not have expired.
 */
function readOpenCryptoPay(
  offer: ScanToPayOffer,
  answer: Record<string, unknown>,
  transferAmounts: unknown[],
  quote: Record<string, unknown>,
  now: number,
): ScanToPayOffer {
  const quoteId = text(quote.id) ?? fail('malformedAnswer');
  const expiresAt = isoDate(quote.expiration);
  const paymentId = text(quote.payment);
  const requested = isRecord(answer.requestedAmount) ? answer.requestedAmount : undefined;
  const asset = text(requested?.asset);
  const amount = requested?.amount;
  const ocp: ScanToPayOffer = {
    ...offer,
    kind: 'openCryptoPay',
    quote: { id: quoteId, expiresAt: expiresAt.toISOString(), ...(paymentId ? { paymentId } : {}) },
    ...(asset && typeof amount === 'number' && Number.isFinite(amount) ? { fiat: { asset, amount } } : {}),
    expiresAt: expiresAt.toISOString(),
  };
  const sats = lightningSats(transferAmounts);
  if (sats === undefined) {
    fail('noLightning', ocp);
  }
  if (
    ocp.minSendableMsat !== ocp.maxSendableMsat ||
    ocp.minSendableMsat % MSAT_PER_SAT !== 0 ||
    ocp.minSendableMsat / MSAT_PER_SAT !== sats
  ) {
    fail('malformedAnswer');
  }
  if (expiresAt.getTime() <= now) {
    fail('expired', ocp);
  }
  return ocp;
}

/** The amount to request, msat: the fixed amount, or the user's within the range; undefined when the user must choose. */
function chooseAmount(offer: ScanToPayOffer, request: LnurlResolveRequest): number | undefined {
  if (offer.minSendableMsat === offer.maxSendableMsat) {
    const fixed = offer.minSendableMsat;
    // A fixed amount that is no whole number of sats cannot be paid: the wallet stores, shows and confirms sats.
    if (fixed % MSAT_PER_SAT !== 0) {
      fail('malformedAnswer');
    }
    if (request.seenAmountSats !== undefined && request.seenAmountSats * MSAT_PER_SAT !== fixed) {
      fail('amountChanged', offer);
    }
    if (request.amountSats !== undefined && request.amountSats * MSAT_PER_SAT !== fixed) {
      fail('amountOutOfRange', offer);
    }
    return fixed;
  }
  if (request.amountSats === undefined) {
    return undefined;
  }
  // Whole sats only: the wallet shows and confirms sats, and msat are not sent through the SDK.
  const chosen = request.amountSats * MSAT_PER_SAT;
  if (
    !Number.isSafeInteger(request.amountSats) ||
    !Number.isSafeInteger(chosen) ||
    chosen < offer.minSendableMsat ||
    chosen > offer.maxSendableMsat
  ) {
    fail('amountOutOfRange', offer);
  }
  return chosen;
}

/** The callback URL with the amount (and the quote of an OpenCryptoPay offer); never payer data or a comment. */
function callbackRequest(offer: ScanToPayOffer, amountMsat: number): URL {
  const url = new URL(offer.callback);
  url.searchParams.set('amount', String(amountMsat));
  if (offer.quote) {
    url.searchParams.set('quote', offer.quote.id);
  }
  return url;
}

/**
 * The invoice of the callback answer, checked: a BOLT11 of this service's Spark network, exactly the requested amount,
 * the description hash of the metadata, a payment hash, not expired.
 */
function readInvoice(offer: ScanToPayOffer, answer: unknown, amountMsat: number, now: number) {
  if (!isRecord(answer)) {
    fail('malformedAnswer');
  }
  assertNoLnurlError(answer);
  const input = typeof answer.pr === 'string' ? readSparkInput(answer.pr) : undefined;
  if (input?.kind !== 'bolt11' || input.network !== sparkNetwork()) {
    fail('invoiceMismatch', offer);
  }
  const invoice = input.invoice;
  const descriptionHash = createHash('sha256').update(offer.metadata, 'utf8').digest('hex');
  if (
    invoice.amountMsat !== BigInt(amountMsat) ||
    invoice.descriptionHash !== descriptionHash ||
    invoice.paymentHash === null
  ) {
    fail('invoiceMismatch', offer);
  }
  const expiresAt = bolt11ExpiresAt(invoice);
  if (expiresAt.getTime() <= now) {
    fail('expired', offer);
  }
  return {
    bolt11: invoice.invoice,
    amountMsat,
    amountSats: amountMsat / MSAT_PER_SAT,
    expiresAt: expiresAt.toISOString(),
    paymentHash: invoice.paymentHash,
    descriptionHash,
  };
}

function requestFailure(error: unknown, step: 'payRequest' | 'callback'): never {
  if (!(error instanceof LnurlRequestError)) {
    throw error;
  }
  if (error.reason === 'hostNotAllowed') {
    fail('hostNotAllowed');
  }
  if (error.reason === 'status') {
    // A DFX pay request whose quote has no Lightning transfer amount answers exactly this 404 (owner decision D3):
    // the link offers no Lightning payment, the wallet's "not supported" state.
    if (step === 'payRequest' && error.status === 404 && error.answerMessage === DFX_NO_LIGHTNING_MESSAGE) {
      fail('noLightning');
    }
    // A DFX pay request answers 404 without a pending payment and 409 for a completed one (payment-link.service.ts).
    fail(step === 'payRequest' && (error.status === 404 || error.status === 409) ? 'nothingToPay' : 'refused');
  }
  fail('unreachable');
}

/**
 * Resolves an LNURL-pay target through the listed host (docs/spark-scan-to-pay.md, section 2): the pay request, and,
 * with a fixed or chosen amount, the invoice of its callback. Every failure is a code; nothing else is thrown.
 */
export async function resolveLnurl(getJson: LnurlGetJson, request: LnurlResolveRequest): Promise<LnurlResolution> {
  try {
    const payRequest = await getJson(request.target.url).catch((error: unknown) => requestFailure(error, 'payRequest'));
    const offer = readPayRequest(request.target, payRequest, request.now);
    const amountMsat = chooseAmount(offer, request);
    if (request.seenPaymentId !== undefined && offer.quote?.paymentId !== request.seenPaymentId) {
      fail('expired', offer);
    }
    if (amountMsat === undefined) {
      return { status: 'amountRequired', offer };
    }
    const answer = await getJson(callbackRequest(offer, amountMsat)).catch((error: unknown) =>
      requestFailure(error, 'callback'),
    );
    const invoice = readInvoice(offer, answer, amountMsat, request.now);
    const expiresAt = offer.expiresAt && offer.expiresAt < invoice.expiresAt ? offer.expiresAt : invoice.expiresAt;
    return { status: 'invoice', offer: { ...offer, invoice, expiresAt } };
  } catch (error) {
    if (error instanceof Failure) {
      return { status: 'failed', code: error.code, ...(error.offer ? { offer: error.offer } : {}) };
    }
    throw error;
  }
}
