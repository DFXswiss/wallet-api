import type { WalletFamily } from '../config/wallet-families';
import type { WalletNetwork } from '../config/wallet-networks';

/**
 * What an OpenCryptoPay payment consists of, for the endpoints and for the sync service (README.md, "OpenCryptoPay"):
 * the ways of paying this wallet serves, the offer the sync service read from the link, and the activation of the way
 * the user chose. Nothing here reaches anything.
 */

/** How a way of paying is carried out. */
export type OpenCryptoPayFlow =
  /** Through an LNURL lookup and a Spark send: the lookup gets the invoice, the device checks it. */
  | 'lnurlLookup'
  /** The provider names an address and an amount, and broadcasts the signed transaction itself. */
  | 'handover';

/** The Bitcoin network that pays the provider's method `Bitcoin`; which one, {@link openCryptoPayBitcoin} says. */
export type OpenCryptoPayBitcoinNetwork = Extract<WalletNetwork, 'Bitcoin' | 'BitcoinRegtest'>;

/** One way of paying the wallet serves: a method and an asset as the provider names them, and what pays it here. */
export type OpenCryptoPayMethod = {
  /** `<provider method>:<provider asset>`: opaque to the client. */
  id: string;
  method: string;
  asset: string;
  family: Extract<WalletFamily, 'spark' | 'bitcoin'>;
  network: Extract<WalletNetwork, 'Lightning'> | OpenCryptoPayBitcoinNetwork;
  /** The asset of the registry that pays (`GET /v1/wallet/assets`). */
  assetId: string;
  symbol: string;
  decimals: number;
  flow: OpenCryptoPayFlow;
};

export const LIGHTNING_METHOD_ID = 'Lightning:BTC';
export const BITCOIN_METHOD_ID = 'Bitcoin:BTC';

/**
 * The ways of paying the wallet serves, in the order the client shows them; a way of the link not listed is left out.
 * Bitcoin stands here with mainnet; {@link openCryptoPayMethods} names the network of the environment.
 */
export const OPEN_CRYPTO_PAY_METHODS: readonly OpenCryptoPayMethod[] = [
  {
    id: LIGHTNING_METHOD_ID,
    method: 'Lightning',
    asset: 'BTC',
    family: 'spark',
    network: 'Lightning',
    assetId: 'Spark:BTC',
    symbol: 'BTC',
    decimals: 8,
    flow: 'lnurlLookup',
  },
  {
    id: BITCOIN_METHOD_ID,
    method: 'Bitcoin',
    asset: 'BTC',
    family: 'bitcoin',
    network: 'Bitcoin',
    assetId: 'Bitcoin:BTC',
    symbol: 'BTC',
    decimals: 8,
    flow: 'handover',
  },
];

/**
 * The Bitcoin network of the environment that pays an OpenCryptoPay link: `BitcoinRegtest` where it is effective, which
 * it is only on `loc` (`bitcoinBlockchainsOf`), as the provider of a local stack takes regtest coins; mainnet everywhere
 * else. `effective` is the network policy of the environment (`WalletNetworks`), so no request names the network.
 */
export function openCryptoPayBitcoin(effective: (network: WalletNetwork) => boolean): OpenCryptoPayBitcoinNetwork {
  return effective('BitcoinRegtest') ? 'BitcoinRegtest' : 'Bitcoin';
}

/** {@link OPEN_CRYPTO_PAY_METHODS} with Bitcoin paid on the network `bitcoin`; the ids stay the provider's. */
export function openCryptoPayMethods(bitcoin: OpenCryptoPayBitcoinNetwork): readonly OpenCryptoPayMethod[] {
  return OPEN_CRYPTO_PAY_METHODS.map((method) =>
    method.family === 'bitcoin' ? { ...method, network: bitcoin, assetId: `${bitcoin}:BTC` } : method,
  );
}

export function openCryptoPayMethod(id: string, bitcoin: OpenCryptoPayBitcoinNetwork): OpenCryptoPayMethod | undefined {
  return openCryptoPayMethods(bitcoin).find((method) => method.id === id);
}

/**
 * No transaction is handed over in the last part of its quote: as long as the request may take (`LNURL_TIMEOUT_MS` of the
 * sync service), so the provider never gets one after the quote ran out.
 */
export const HANDOVER_MARGIN_MS = 15_000;

/** A way of paying as the link offers it. */
export type OfferedMethod = {
  id: string;
  /** In base units of the asset (sats), a decimal string. */
  amount: string;
  /** The lowest fee rate the provider takes, sat/vB; 0 when it names none. */
  minFeeRate: number;
  /** What the provider says of it. */
  available: boolean;
};

/** What the sync service read from the link. */
export type OpenCryptoPayOffer = {
  /** The callback of the pay request, on the host of the link: the way to activate a method. */
  callback: string;
  quoteId: string;
  /** The payment the quote belongs to, or the quote when the provider names none: what must not be paid twice. */
  paymentId: string;
  /** ISO 8601. */
  expiresAt: string;
  displayName: string | null;
  recipientName: string | null;
  description: string | null;
  requested: { currency: string; amount: string } | null;
  methods: OfferedMethod[];
};

/** Where a chosen way with the flow `handover` pays to. */
export type OpenCryptoPayActivation = {
  address: string;
  amountSats: number;
  /** ISO 8601. */
  expiresAt: string;
};

export const OPEN_CRYPTO_PAY_FAILURES = [
  'unreachable',
  'malformedAnswer',
  'nothingToPay',
  'alreadyPaid',
  'noMethod',
  'expired',
  'amountMismatch',
  /** The merchant changed the amount after the user saw it: a renewal shows the new one. */
  'amountChanged',
  'refused',
] as const;

export type OpenCryptoPayFailure = (typeof OPEN_CRYPTO_PAY_FAILURES)[number];

/** What a renewal compares the new offer with: what the user saw before. */
export type SeenOffer = {
  requested: { currency: string; amount: string } | null;
  /** The way chosen before, with its amount in base units; null when none was chosen. */
  method: { id: string; amount: string } | null;
};

/**
 * Whether the new offer asks for something else than the user saw: another requested amount, or another amount (or no
 * offer) of the way chosen before.
 */
export function offerChanged(seen: SeenOffer | null, offer: OpenCryptoPayOffer | null): boolean {
  if (!seen || !offer) {
    return false;
  }
  if (seen.requested?.currency !== offer.requested?.currency || seen.requested?.amount !== offer.requested?.amount) {
    return true;
  }
  const { method } = seen;
  return method !== null && offer.methods.find(({ id }) => id === method.id)?.amount !== method.amount;
}

/** The URL that hands a signed transaction to the provider: `/v1/lnurlp/tx/<id>` beside its callback. */
export function transactionUrl(callback: string): URL {
  const url = new URL(callback);
  url.pathname = url.pathname.replace('/lnurlp/cb/', '/lnurlp/tx/');
  url.search = '';
  return url;
}
