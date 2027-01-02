import type { WalletEnvironment } from '../config/environment';
import type { WalletFamily } from '../config/wallet-families';
import type { WalletNetwork } from '../config/wallet-networks';
import type { Hex } from '../evm/evm-hex';
import { EVM_NETWORK_IDS, EvmNetworkId, isEvmSimulated } from '../evm/evm-networks';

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
  family: Extract<WalletFamily, 'spark' | 'bitcoin' | 'evm'>;
  network: Extract<WalletNetwork, 'Lightning'> | OpenCryptoPayBitcoinNetwork | EvmNetworkId;
  /** The asset of the registry that pays (`GET /v1/wallet/assets`). */
  assetId: string;
  symbol: string;
  decimals: number;
  flow: OpenCryptoPayFlow;
  /** Only for the family `evm`: the contract of a token, in lower case; null for the coin of the network. */
  contract?: Hex | null;
};

export const LIGHTNING_METHOD_ID = 'Lightning:BTC';
export const BITCOIN_METHOD_ID = 'Bitcoin:BTC';

/**
 * An asset of an EVM network the wallet can pay with, as its registry has it (`wallet_asset` with `send`): the provider
 * names the method by the network and the asset by the symbol, so the id of the registry, `<network>:<symbol>`, is the id
 * of the way of paying too.
 */
export type OpenCryptoPayEvmAsset = {
  id: string;
  network: EvmNetworkId;
  symbol: string;
  decimals: number;
  /** The contract of a token, in lower case; null for the coin of the network. */
  contract: Hex | null;
};

/** The way of paying an asset of the registry serves: the provider broadcasts the signed transaction itself. */
export function evmMethod({ id, network, symbol, decimals, contract }: OpenCryptoPayEvmAsset): OpenCryptoPayMethod {
  return {
    id,
    method: network,
    asset: symbol,
    family: 'evm',
    network,
    assetId: id,
    symbol,
    decimals,
    flow: 'handover',
    contract,
  };
}

/**
 * The highest lowest price per gas of the provider an EVM way is offered with, in wei (1,000,000 gwei): above it, and
 * for a number that is none, the way is not available, as no payment of the wallet pays such a price.
 */
export const MAX_EVM_MIN_GAS_PRICE = 1e15;

/**
 * The ways of paying outside the EVM networks the wallet serves, in the order the client shows them; a way of the link
 * not listed is left out. Bitcoin stands here with mainnet; {@link openCryptoPayMethods} names the network of the
 * environment. The ways of the EVM networks are not listed here: they follow from the registry ({@link evmMethod}).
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

/**
 * The EVM networks of the environment that pay an OpenCryptoPay link: those that are effective (the family `evm` and the
 * network are on), and none where the EVM networks are simulated (`isEvmSimulated`, everywhere but on `prd`). There a
 * payment of the wallet is signed for the chain id of the simulation, which is invalid on every real network, so no
 * provider could take it. `effective` is the network policy of the environment (`WalletNetworks`).
 */
export function openCryptoPayEvmNetworks(
  effective: (network: WalletNetwork) => boolean,
  environment: WalletEnvironment,
): EvmNetworkId[] {
  return isEvmSimulated(environment) ? [] : EVM_NETWORK_IDS.filter((network) => effective(network));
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
  /** In base units of the asset (sats, or the smallest unit of an EVM asset), a decimal string. */
  amount: string;
  /**
   * The lowest fee the provider takes; 0 when it names none. For Bitcoin a fee rate in sat/vB, for an EVM network a price
   * per gas in wei.
   */
  minFeeRate: number;
  /** What the provider says of it. */
  available: boolean;
  /**
   * Only for a way of an EVM network: the asset of the registry as it was when the link was read, so the payment names
   * the same asset to its end, whatever the registry says later.
   */
  evm?: Omit<OpenCryptoPayEvmAsset, 'id'>;
};

/** The way of paying an offered method stands for; undefined for one this wallet does not serve. */
export function offeredWay(
  offered: OfferedMethod,
  bitcoin: OpenCryptoPayBitcoinNetwork,
): OpenCryptoPayMethod | undefined {
  return offered.evm ? evmMethod({ id: offered.id, ...offered.evm }) : openCryptoPayMethod(offered.id, bitcoin);
}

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

/** Where a chosen Bitcoin way pays to. */
export type OpenCryptoPayBitcoinActivation = {
  address: string;
  amountSats: number;
  /** ISO 8601. */
  expiresAt: string;
};

/**
 * Where a chosen way of an EVM network pays to, as the sync service read it from the provider's `ethereum:` URI and
 * checked it against the offer and the registry. The payment is prepared from this alone: the client names none of it.
 */
export type OpenCryptoPayEvmActivation = {
  evm: {
    network: EvmNetworkId;
    /** The chain id the URI named, which is the one a payment of the wallet is signed for in this environment. */
    chainId: number;
    assetId: string;
    /** The contract of a token, in lower case; null for the coin of the network. */
    contract: Hex | null;
  };
  /** The address that is paid, in lower case: the provider's own address of this quote. */
  address: Hex;
  /** In the smallest unit of the asset, a decimal string. */
  amount: string;
  /** ISO 8601. */
  expiresAt: string;
};

/** Where a chosen way with the flow `handover` pays to. */
export type OpenCryptoPayActivation = OpenCryptoPayBitcoinActivation | OpenCryptoPayEvmActivation;

export function isEvmActivation(activation: OpenCryptoPayActivation | null): activation is OpenCryptoPayEvmActivation {
  return activation !== null && 'evm' in activation;
}

export function isBitcoinActivation(
  activation: OpenCryptoPayActivation | null,
): activation is OpenCryptoPayBitcoinActivation {
  return activation !== null && !('evm' in activation);
}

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
  /** The transaction of an EVM payment is in a block and moved nothing: its nonce is used and its fee is paid. */
  'reverted',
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
