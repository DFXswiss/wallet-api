import { MAINNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import {
  BITCOIN_METHOD_ID,
  LIGHTNING_METHOD_ID,
  OpenCryptoPayActivation,
  OpenCryptoPayOffer,
} from '../../src/open-crypto-pay/open-crypto-pay';
import type { HandoverState, OpenCryptoPayRow } from '../../src/open-crypto-pay/open-crypto-pay.store';
import { p2wpkh, txid } from '../bitcoin-fixtures';
import { CALLBACK, LINK, NOW, QUOTE_EXPIRATION, QUOTE_ID, SATS } from '../lnurl/lnurl.fixtures';

export const PAYMENT = '00000000-0000-4000-8000-00000000d001';
export const LOOKUP = '00000000-0000-4000-8000-00000000d002';
export const PROVIDER_PAYMENT = 'plp_3Hf72Kd0Za';
/** The address the provider names. */
export const PROVIDER_ADDRESS = p2wpkh(4, MAINNET_PARAMS);
export const TXID = txid('a');

/** What the sync service reads from `ocpPayRequest()` of the LNURL fixtures. */
export function offer(overrides: Partial<OpenCryptoPayOffer> = {}): OpenCryptoPayOffer {
  return {
    callback: CALLBACK,
    quoteId: QUOTE_ID,
    paymentId: PROVIDER_PAYMENT,
    expiresAt: QUOTE_EXPIRATION,
    displayName: 'Coffeeshop',
    recipientName: 'Coffeeshop GmbH',
    description: 'Coffeeshop - CHF 4.5',
    requested: { currency: 'CHF', amount: '4.5' },
    methods: [
      { id: LIGHTNING_METHOD_ID, amount: String(SATS), minFeeRate: 0, available: true },
      { id: BITCOIN_METHOD_ID, amount: String(SATS), minFeeRate: 2, available: true },
    ],
    ...overrides,
  };
}

export function activation(overrides: Partial<OpenCryptoPayActivation> = {}): OpenCryptoPayActivation {
  return { address: PROVIDER_ADDRESS, amountSats: SATS, expiresAt: QUOTE_EXPIRATION, ...overrides };
}

export function handover(overrides: Partial<HandoverState> = {}): HandoverState {
  return { status: 'queued', txid: TXID, sent: false, recoverableAt: null, ...overrides };
}

/** A payment whose link is not read yet. */
export function pendingRow(overrides: Partial<OpenCryptoPayRow> = {}): OpenCryptoPayRow {
  return {
    id: PAYMENT,
    link: LINK,
    seen: null,
    offerStatus: 'pending',
    offerError: null,
    offer: null,
    selectedMethod: null,
    lookupId: null,
    lookupError: null,
    activationMethod: null,
    activationError: null,
    activation: null,
    createdAt: new Date(NOW - 5_000),
    updatedAt: new Date(NOW - 1_000),
    handover: null,
    sendStatus: null,
    sendLookupId: null,
    ...overrides,
  };
}

/** A payment whose link was read. */
export function offeredRow(overrides: Partial<OpenCryptoPayRow> = {}): OpenCryptoPayRow {
  return pendingRow({ offerStatus: 'offered', offer: offer(), ...overrides });
}

/** A Lightning payment with its lookup. */
export function lightningRow(overrides: Partial<OpenCryptoPayRow> = {}): OpenCryptoPayRow {
  return offeredRow({ selectedMethod: LIGHTNING_METHOD_ID, lookupId: LOOKUP, ...overrides });
}

/** A Bitcoin payment whose address the provider named. */
export function bitcoinRow(overrides: Partial<OpenCryptoPayRow> = {}): OpenCryptoPayRow {
  return offeredRow({
    selectedMethod: BITCOIN_METHOD_ID,
    activationMethod: BITCOIN_METHOD_ID,
    activation: activation(),
    ...overrides,
  });
}
