import type { WalletNetwork } from '../config/wallet-networks';
import type { LnurlFailure } from '../lnurl/lnurl-offer';
import {
  BITCOIN_METHOD_ID,
  HANDOVER_MARGIN_MS,
  LIGHTNING_METHOD_ID,
  OpenCryptoPayFailure,
  offerChanged,
  openCryptoPayBitcoin,
  openCryptoPayMethod,
} from './open-crypto-pay';
import type { OpenCryptoPayRow } from './open-crypto-pay.store';

export const OPEN_CRYPTO_PAY_STATUSES = [
  /** The sync service reads the link. */
  'resolving',
  /** Read: the user chooses a way of paying. */
  'offered',
  /** Chosen: the sync service asks the provider for the address. */
  'selecting',
  /** Can be paid: the lookup of a Lightning payment, or the address of a Bitcoin payment. */
  'ready',
  /** Signed and stored; its outcome is not known yet. */
  'submitted',
  /** The provider has broadcast the Bitcoin transaction. */
  'accepted',
  /** Paid: the Lightning payment went through, or the transaction is in a block. */
  'confirmed',
  /** The link or the chosen way cannot be paid (`errorCode`). */
  'failed',
  /** The quote ran out before it was paid, or the link asks for another payment now. */
  'expired',
  /** The transaction was not accepted: nothing left the wallet. */
  'rejected',
  /** The coins were taken back. */
  'recovered',
] as const;

export type OpenCryptoPayStatus = (typeof OPEN_CRYPTO_PAY_STATUSES)[number];

/** The states a long poll waits in: the sync service changes them soon. */
export const OPEN_CRYPTO_PAY_WAITING: ReadonlySet<OpenCryptoPayStatus> = new Set([
  'resolving',
  'selecting',
  'submitted',
]);

/** The states in which the payment is paid, or may be: it is neither renewed nor paid another way. */
export const OPEN_CRYPTO_PAY_STANDING: ReadonlySet<OpenCryptoPayStatus> = new Set([
  'submitted',
  'accepted',
  'confirmed',
]);

export type OpenCryptoPayState = { status: OpenCryptoPayStatus; errorCode: OpenCryptoPayFailure | null };

/** The outcomes (`sparkSendOutcomeSql`) of a Spark send the device signed that may still go through. */
const SEND_UNRESOLVED = new Set(['signed', 'publishing', 'unknown']);

function state(status: OpenCryptoPayStatus, errorCode: OpenCryptoPayFailure | null = null): OpenCryptoPayState {
  return { status, errorCode };
}

function failure(code: OpenCryptoPayFailure): OpenCryptoPayState {
  return state(code === 'expired' ? 'expired' : 'failed', code);
}

function handoverState({ status, sent }: NonNullable<OpenCryptoPayRow['handover']>): OpenCryptoPayState {
  switch (status) {
    case 'queued':
      return state('submitted');
    case 'broadcast':
      return state('accepted');
    case 'confirmed':
      return state('confirmed');
    case 'replaced':
      return state('recovered');
    default:
      // `rejected`: refused by the provider, or never handed over before the quote ran out.
      return state('rejected', sent ? 'refused' : 'expired');
  }
}

/** When the payment runs out: the end of the quote, or of the activation of the chosen way when that is earlier. */
export function paymentExpiresAt(row: OpenCryptoPayRow): Date | null {
  if (!row.offer) {
    return null;
  }
  const times = [Date.parse(row.offer.expiresAt)];
  if (row.activation && row.activationMethod === row.selectedMethod) {
    times.push(Date.parse(row.activation.expiresAt));
  }
  return new Date(Math.min(...times));
}

/** Until when the signed Bitcoin transaction may be handed over: {@link HANDOVER_MARGIN_MS} before the payment runs out. */
export function handoverEndsAt(row: OpenCryptoPayRow): Date {
  return new Date((paymentExpiresAt(row) as Date).getTime() - HANDOVER_MARGIN_MS);
}

/** Why a lookup of a payment failed, as the payment says it. */
const LOOKUP_FAILURES: Record<LnurlFailure, OpenCryptoPayFailure> = {
  hostNotAllowed: 'refused',
  notPayRequest: 'malformedAnswer',
  malformedAnswer: 'malformedAnswer',
  refused: 'refused',
  nothingToPay: 'nothingToPay',
  unreachable: 'unreachable',
  noLightning: 'noMethod',
  expired: 'expired',
  amountChanged: 'amountChanged',
  amountOutOfRange: 'malformedAnswer',
  invoiceMismatch: 'malformedAnswer',
};

/**
 * The state of a payment, from what was submitted for it first, then from its offer and the chosen way. The Spark send
 * comes first, whichever way is chosen: it stands beside a Bitcoin transaction only when that one was refused or its
 * coins were taken back (open-crypto-pay-guard.ts).
 */
export function paymentState(row: OpenCryptoPayRow, now: number): OpenCryptoPayState {
  if (row.sendStatus === 'completed') {
    return state('confirmed');
  }
  if (SEND_UNRESOLVED.has(row.sendStatus as string)) {
    return state('submitted');
  }
  if (row.handover) {
    return handoverState(row.handover);
  }
  if (row.offerStatus === 'pending') {
    return state('resolving');
  }
  if (row.offerStatus === 'failed') {
    return failure(row.offerError as OpenCryptoPayFailure);
  }
  if ((paymentExpiresAt(row) as Date).getTime() <= now) {
    return failure('expired');
  }
  if (row.selectedMethod === null) {
    return state('offered');
  }
  if (row.selectedMethod === LIGHTNING_METHOD_ID) {
    // The lookup asks the provider again and may get another quote than the one the user saw.
    return row.lookupError ? failure(LOOKUP_FAILURES[row.lookupError]) : state('ready');
  }
  if (row.activationMethod !== row.selectedMethod) {
    return state('selecting');
  }
  return row.activationError ? failure(row.activationError) : state('ready');
}

export type OpenCryptoPayMethodView = {
  id: string;
  family: 'spark' | 'bitcoin';
  network: string;
  assetId: string;
  symbol: string;
  decimals: number;
  amount: string;
  available: boolean;
  reason: 'networkOff' | 'providerUnavailable' | null;
};

/**
 * The ways of paying a link offers and this wallet serves. One of a network that is off, or one the provider cannot take
 * now, is named with the reason, so the client can say why it cannot be chosen.
 */
function methodViews(row: OpenCryptoPayRow, networkOn: (network: WalletNetwork) => boolean): OpenCryptoPayMethodView[] {
  const bitcoin = openCryptoPayBitcoin(networkOn);
  return (row.offer?.methods ?? []).flatMap((offered) => {
    const method = openCryptoPayMethod(offered.id, bitcoin);
    if (!method) {
      return [];
    }
    const reason = !networkOn(method.network) ? 'networkOff' : !offered.available ? 'providerUnavailable' : null;
    return [
      {
        id: method.id,
        family: method.family,
        network: method.network,
        assetId: method.assetId,
        symbol: method.symbol,
        decimals: method.decimals,
        amount: offered.amount,
        available: reason === null,
        reason,
      },
    ];
  });
}

function iso(date: Date | null): string | null {
  return date ? new Date(date).toISOString() : null;
}

/** A payment as the routes answer it. */
export function paymentView(row: OpenCryptoPayRow, now: number, networkOn: (network: WalletNetwork) => boolean) {
  const { offer, handover, activation } = row;
  const showBitcoin = activation !== null && (row.selectedMethod === BITCOIN_METHOD_ID || handover !== null);
  // Kept when another way is chosen; shown then only when its send is the one that pays.
  const sendStands = row.sendStatus === 'completed' || SEND_UNRESOLVED.has(row.sendStatus as string);
  const showLightning = row.lookupId !== null && (row.selectedMethod === LIGHTNING_METHOD_ID || sendStands);
  return {
    id: row.id,
    ...paymentState(row, now),
    link: row.link,
    merchant:
      offer && (offer.displayName || offer.recipientName)
        ? { displayName: offer.displayName, recipientName: offer.recipientName }
        : null,
    description: offer?.description ?? null,
    requested: offer?.requested ?? null,
    quote: offer ? { id: offer.quoteId, expiresAt: iso(paymentExpiresAt(row)) as string } : null,
    methods: methodViews(row, networkOn),
    selectedMethodId: row.selectedMethod,
    amountChanged: offerChanged(row.seen, offer),
    // The lookup of the send that pays: after a renewal of the lookup it is not the one Lightning was chosen with.
    lightning: showLightning ? { lookupId: ((sendStands && row.sendLookupId) || row.lookupId) as string } : null,
    bitcoin: showBitcoin
      ? {
          address: activation.address,
          amountSats: activation.amountSats,
          minFeeRateSatPerVb: offer?.methods.find(({ id }) => id === BITCOIN_METHOD_ID)?.minFeeRate ?? 0,
          txid: handover?.txid ?? null,
          outcomeUnknown: handover?.status === 'queued' && handover.sent,
          recoverableAt: iso(handover?.recoverableAt ?? null),
        }
      : null,
    createdAt: iso(row.createdAt) as string,
    updatedAt: iso(row.updatedAt) as string,
  };
}

export type OpenCryptoPayView = ReturnType<typeof paymentView>;
