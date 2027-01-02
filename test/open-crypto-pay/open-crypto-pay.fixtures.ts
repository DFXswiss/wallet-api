import { MAINNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import type { Hex } from '../../src/evm/evm-hex';
import {
  BITCOIN_METHOD_ID,
  LIGHTNING_METHOD_ID,
  OfferedMethod,
  OpenCryptoPayBitcoinActivation,
  OpenCryptoPayEvmActivation,
  OpenCryptoPayEvmAsset,
  OpenCryptoPayOffer,
} from '../../src/open-crypto-pay/open-crypto-pay';
import type {
  EvmHandoverState,
  HandoverState,
  OpenCryptoPayRow,
} from '../../src/open-crypto-pay/open-crypto-pay.store';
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

export function activation(overrides: Partial<OpenCryptoPayBitcoinActivation> = {}): OpenCryptoPayBitcoinActivation {
  return { address: PROVIDER_ADDRESS, amountSats: SATS, expiresAt: QUOTE_EXPIRATION, ...overrides };
}

/** A token of the registry on an EVM network, as the sync service reads it: the contract in lower case. */
export const EVM_TOKEN: OpenCryptoPayEvmAsset = {
  id: 'Polygon:USDT',
  network: 'Polygon',
  symbol: 'USDT',
  decimals: 6,
  contract: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
};
/** The coin of the same network. */
export const EVM_COIN: OpenCryptoPayEvmAsset = {
  id: 'Polygon:POL',
  network: 'Polygon',
  symbol: 'POL',
  decimals: 18,
  contract: null,
};
export const EVM_CHAIN_ID = 137;
/** The address the provider names on an EVM network, in lower case. */
export const EVM_RECIPIENT: Hex = '0x52908400098527886e0f7030069857d2e4169ee7';
/** 4.5 USDT. */
export const EVM_AMOUNT = '4500000';
export const EVM_MIN_GAS_PRICE = 30_000_000_000;
export const EVM_PREPARE = '00000000-0000-4000-8000-00000000d0e1';
export const EVM_HASH: Hex = `0x${'ab'.repeat(32)}`;

/** The way of paying {@link EVM_TOKEN} as an offer stores it. */
export function evmOffered(
  asset: OpenCryptoPayEvmAsset = EVM_TOKEN,
  overrides: Partial<OfferedMethod> = {},
): OfferedMethod {
  const { id, ...evm } = asset;
  return { id, amount: EVM_AMOUNT, minFeeRate: EVM_MIN_GAS_PRICE, available: true, evm, ...overrides };
}

export function evmActivation(overrides: Partial<OpenCryptoPayEvmActivation> = {}): OpenCryptoPayEvmActivation {
  return {
    evm: { network: 'Polygon', chainId: EVM_CHAIN_ID, assetId: EVM_TOKEN.id, contract: EVM_TOKEN.contract },
    address: EVM_RECIPIENT,
    amount: EVM_AMOUNT,
    expiresAt: QUOTE_EXPIRATION,
    ...overrides,
  };
}

export function evmHandover(overrides: Partial<EvmHandoverState> = {}): EvmHandoverState {
  return { status: 'queued', hash: EVM_HASH, sent: false, recoverableAt: null, ...overrides };
}

/** A payment of a token of an EVM network whose address the provider named. */
export function evmRow(overrides: Partial<OpenCryptoPayRow> = {}): OpenCryptoPayRow {
  const base = offer();
  return offeredRow({
    offer: offer({ methods: [...base.methods, evmOffered()] }),
    selectedMethod: EVM_TOKEN.id,
    activationMethod: EVM_TOKEN.id,
    activation: evmActivation(),
    evmHandover: null,
    evmPrepareId: null,
    ...overrides,
  });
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
