import { BITCOIN_NETWORKS, readDestination } from '../../bitcoin/bitcoin-network';
import { MAX_FEE_RATE_SAT_PER_VB } from '../../bitcoin/fee-estimates';
import { lnurlOrigin } from '../../config/lnurl-hosts';
import { isBip21, parseBip21 } from '../../destination/bip21';
import { dfxCallbackPath } from '../../lnurl/lnurl-target';
import {
  OPEN_CRYPTO_PAY_METHODS,
  OfferedMethod,
  OpenCryptoPayActivation,
  OpenCryptoPayFailure,
  OpenCryptoPayMethod,
  OpenCryptoPayOffer,
  transactionUrl,
} from '../../open-crypto-pay/open-crypto-pay';
import { LnurlRequestError } from '../lnurl/lnurl-client';
import { DFX_NO_LIGHTNING_MESSAGE, LnurlGetJson, isRecord, text } from '../lnurl/lnurl-resolver';

/** The `message` of the provider's 400 for a quote that ran out. */
export const DFX_QUOTE_EXPIRED_MESSAGE = 'Quote is expired';
/**
 * The messages of the provider's 400 that prove a Bitcoin transaction was not broadcast (DFXswiss/backend,
 * `PaymentQuoteService.executeHexPayment`): thrown before the quote is claimed, and nothing is broadcast without the
 * claim. The two about the method are thrown while the quote is still unclaimed, so no other delivery of the request sent
 * it either. The one about the fee is thrown by the delivery that claimed the quote, before it sends (`doBitcoinBased-
 * HexPayment`): the claim is exclusive and never given back, so no other delivery can send it.
 *
 * Everything else may come after a broadcast. `Failed to handle hex payment …` is the answer once the quote was claimed,
 * also when the node took the transaction and did not answer in time; the reasons of `testmempoolaccept` stand in it as
 * those of the broadcast itself do, so they prove nothing (`txn-already-in-mempool` rather the opposite). A 404 (`No actual quote …`, `Pending payment not
 * found …`) proves nothing either: it is also the answer to the second of two deliveries of one GET, which a proxy on
 * the way may repeat, after the first one sent the transaction and claimed the quote.
 */
const DFX_REFUSED_BEFORE_BROADCAST = [
  /^Invalid transaction hex$/,
  /^Method \S+ is not offered$/,
  /^Method \S+ is not offered by quote \S+$/,
  /^Failed to handle hex payment \S+: Fee \S+ lower than min fee \S+$/,
];

const DECIMAL = /^(\d{1,15})(?:\.(\d{1,18}))?$/;

/** What a request to the provider led to; `retry` when the provider took none now (429): nothing is stored. */
export type Resolved<T> = { ok: T } | { failed: OpenCryptoPayFailure } | 'retry';

class Failure extends Error {
  constructor(readonly code: OpenCryptoPayFailure) {
    super(code);
  }
}

function fail(code: OpenCryptoPayFailure): never {
  throw new Failure(code);
}

/** Runs one request and its checks; a refusal of the provider becomes the code `refusal` names for it. */
async function attempt<T>(
  work: () => Promise<T>,
  refusal: (error: LnurlRequestError) => OpenCryptoPayFailure,
): Promise<Resolved<T>> {
  try {
    return { ok: await work() };
  } catch (error) {
    if (error instanceof Failure) {
      return { failed: error.code };
    }
    if (!(error instanceof LnurlRequestError)) {
      throw error;
    }
    if (error.status === 429) {
      return 'retry';
    }
    if (error.answerMessage === DFX_QUOTE_EXPIRED_MESSAGE) {
      return { failed: 'expired' };
    }
    return { failed: error.reason === 'status' ? refusal(error) : 'unreachable' };
  }
}

/** A decimal string of an asset in its base units, as a decimal string; undefined for anything else, also zero. */
export function baseUnits(amount: unknown, decimals: number): string | undefined {
  const match = typeof amount === 'string' ? DECIMAL.exec(amount) : null;
  const fraction = (match?.[2] ?? '').replace(/0+$/, '');
  if (!match || fraction.length > decimals) {
    return undefined;
  }
  const units = BigInt(match[1] + fraction.padEnd(decimals, '0'));
  return units > 0n ? units.toString() : undefined;
}

/**
 * The entry of `transferAmounts` for a way of paying the wallet serves; undefined when the link names no amount. One with
 * a lowest fee rate the wallet never pays (`1e999` reads as infinite) is not available.
 */
function offeredMethod(method: OpenCryptoPayMethod, transferAmounts: unknown[]): OfferedMethod | undefined {
  for (const entry of transferAmounts) {
    if (!isRecord(entry) || entry.method !== method.method || !Array.isArray(entry.assets)) {
      continue;
    }
    const asset = entry.assets.find((candidate) => isRecord(candidate) && candidate.asset === method.asset);
    const amount = isRecord(asset) ? baseUnits(asset.amount, method.decimals) : undefined;
    if (amount !== undefined) {
      const minFee = typeof entry.minFee === 'number' ? Math.max(entry.minFee, 0) : 0;
      const payable = minFee <= MAX_FEE_RATE_SAT_PER_VB;
      return {
        id: method.id,
        amount,
        minFeeRate: payable ? minFee : 0,
        available: entry.available === true && payable,
      };
    }
  }
  return undefined;
}

/** The `text/plain` entry of the metadata, shown to the user; null when the provider names none. */
function descriptionOf(metadata: unknown): string | null {
  try {
    const entries: unknown = JSON.parse(metadata as string);
    const plain = Array.isArray(entries)
      ? entries.find((entry) => Array.isArray(entry) && entry[0] === 'text/plain' && typeof entry[1] === 'string')
      : undefined;
    return plain ? (text(plain[1]) ?? null) : null;
  } catch {
    return null;
  }
}

function isoTime(value: unknown): Date {
  const time = typeof value === 'string' ? new Date(value) : undefined;
  return time && !Number.isNaN(time.getTime()) ? time : fail('malformedAnswer');
}

function readOffer(link: URL, answer: unknown, now: number): OpenCryptoPayOffer {
  if (!isRecord(answer) || answer.tag !== 'payRequest') {
    fail('malformedAnswer');
  }
  const callback = text(answer.callback) ?? fail('malformedAnswer');
  // As for a lookup: the callback stays on the host of the link and on the callback route (src/sync/lnurl).
  if (
    !URL.canParse(callback) ||
    lnurlOrigin(new URL(callback)) !== lnurlOrigin(link) ||
    !dfxCallbackPath(new URL(callback).pathname)
  ) {
    fail('malformedAnswer');
  }
  if (!Array.isArray(answer.transferAmounts) || !isRecord(answer.quote)) {
    fail('malformedAnswer');
  }
  const { transferAmounts, quote } = answer;
  const quoteId = text(quote.id) ?? fail('malformedAnswer');
  const expiresAt = isoTime(quote.expiration);
  if (expiresAt.getTime() <= now) {
    fail('expired');
  }
  const paymentId = text(quote.payment);
  const methods = OPEN_CRYPTO_PAY_METHODS.flatMap((method) => {
    const offered = offeredMethod(method, transferAmounts);
    // A lookup gets an invoice only for the payment the user saw (`seenPaymentId`): without one it always ends `expired`.
    const payable = method.flow !== 'lnurlLookup' || paymentId !== undefined;
    return offered ? { ...offered, available: offered.available && payable } : [];
  });
  if (methods.length === 0) {
    fail('noMethod');
  }
  const requested = isRecord(answer.requestedAmount) ? answer.requestedAmount : undefined;
  const currency = text(requested?.asset);
  const amount = requested?.amount;
  return {
    callback: new URL(callback).toString(),
    quoteId,
    paymentId: paymentId ?? quoteId,
    expiresAt: expiresAt.toISOString(),
    displayName: text(answer.displayName) ?? null,
    recipientName: (isRecord(answer.recipient) ? text(answer.recipient.name) : undefined) ?? null,
    description: descriptionOf(answer.metadata),
    requested:
      currency && ((typeof amount === 'number' && Number.isFinite(amount)) || text(amount))
        ? { currency, amount: String(amount) }
        : null,
    methods,
  };
}

/** Reads a link: the merchant, the amount, the quote and the ways of paying this wallet serves. */
export function resolveOffer(getJson: LnurlGetJson, link: URL, now: number): Promise<Resolved<OpenCryptoPayOffer>> {
  return attempt(
    async () => readOffer(link, await getJson(link), now),
    (error) => {
      if (error.status === 409) {
        return 'alreadyPaid';
      }
      if (error.status === 404) {
        return error.answerMessage === DFX_NO_LIGHTNING_MESSAGE ? 'noMethod' : 'nothingToPay';
      }
      return 'refused';
    },
  );
}

function callbackUrl(offer: OpenCryptoPayOffer, method: OpenCryptoPayMethod): URL {
  const url = new URL(offer.callback);
  url.searchParams.set('quote', offer.quoteId);
  url.searchParams.set('method', method.method);
  url.searchParams.set('asset', method.asset);
  return url;
}

/**
 * The address and amount of a Bitcoin payment, read from the BIP-21 URI of the provider: an address of the network that
 * pays the method here and exactly the amount the user was offered. No payer data goes out. The provider calls its
 * Bitcoin network by the method, also where that is a regtest.
 */
function readActivation(
  method: OpenCryptoPayMethod,
  offered: OfferedMethod,
  answer: unknown,
  now: number,
): OpenCryptoPayActivation {
  if (!isRecord(answer) || answer.blockchain !== method.method) {
    fail('malformedAnswer');
  }
  const network = BITCOIN_NETWORKS[method.network] ?? fail('noMethod');
  const uri = typeof answer.uri === 'string' && isBip21(answer.uri) ? parseBip21(answer.uri) : undefined;
  const destination = uri && !uri.unknownRequired ? readDestination(network, uri.address) : undefined;
  if (!uri || !destination || destination === 'wrongNetwork') {
    fail('malformedAnswer');
  }
  if (uri.amountSats === null || String(uri.amountSats) !== offered.amount) {
    fail('amountMismatch');
  }
  const expiresAt = isoTime(answer.expiryDate);
  if (expiresAt.getTime() <= now) {
    fail('expired');
  }
  return { address: destination.address, amountSats: uri.amountSats, expiresAt: expiresAt.toISOString() };
}

/** Asks the provider where the chosen way pays to; the provider answers a repeat for the same quote the same. */
export function activate(
  getJson: LnurlGetJson,
  offer: OpenCryptoPayOffer,
  method: OpenCryptoPayMethod,
  now: number,
): Promise<Resolved<OpenCryptoPayActivation>> {
  return attempt(
    async () => {
      const offered = offer.methods.find(({ id }) => id === method.id) ?? fail('noMethod');
      return readActivation(method, offered, await getJson(callbackUrl(offer, method)), now);
    },
    (error) => (error.status === 409 ? 'alreadyPaid' : 'refused'),
  );
}

export type HandoverOutcome =
  /** The provider has the transaction and broadcast it. */
  | { kind: 'accepted' }
  /** The provider refused it before it sent anything: nothing left the wallet. */
  | { kind: 'rejected'; error: string }
  /** No request went out: the host is not listed or no connection was made. The hand-over counts as never begun. */
  | { kind: 'notSent'; error: string }
  /** It may be out or not. */
  | { kind: 'unknown'; error: string };

/**
 * Hands the signed transaction to the provider, which broadcasts it. `first` when no earlier request may have delivered
 * it: only then a refusal can prove that nothing was sent, and only one of {@link DFX_REFUSED_BEFORE_BROADCAST} does.
 */
export async function handOver(
  send: (url: URL) => Promise<unknown>,
  offer: Pick<OpenCryptoPayOffer, 'callback' | 'quoteId'>,
  method: OpenCryptoPayMethod,
  transaction: { txid: string; rawHex: string },
  first: boolean,
): Promise<HandoverOutcome> {
  const url = transactionUrl(offer.callback);
  url.searchParams.set('quote', offer.quoteId);
  url.searchParams.set('method', method.method);
  url.searchParams.set('hex', transaction.rawHex);
  try {
    const answer = await send(url);
    const txId = isRecord(answer) ? text(answer.txId) : undefined;
    return txId?.toLowerCase() === transaction.txid
      ? { kind: 'accepted' }
      : { kind: 'unknown', error: 'the provider named no or another transaction' };
  } catch (error) {
    if (!(error instanceof LnurlRequestError)) {
      throw error;
    }
    // Only these prove it. A 429 does not: a proxy may have delivered the request before and got it for the repeat.
    if (error.reason === 'hostNotAllowed' || error.notSent) {
      return { kind: 'notSent', error: error.message };
    }
    const refused = error.answerMessage ?? '';
    if (first && error.status === 400 && DFX_REFUSED_BEFORE_BROADCAST.some((message) => message.test(refused))) {
      return { kind: 'rejected', error: refused.slice(0, 500) };
    }
    return { kind: 'unknown', error: error.message };
  }
}
