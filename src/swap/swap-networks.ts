import type { WalletNetwork } from '../config/wallet-networks';

/** How the wallet pays the deposit of a swap (README.md, "Swap"). */
export const SWAP_PAYMENTS = ['bitcoin', 'lightning', 'spark', 'evm'] as const;
export type SwapPayment = (typeof SWAP_PAYMENTS)[number];

/** The kind of wallet address a DFX session must be signed in with to receive a target of a swap. */
export const SWAP_LOGINS = ['bitcoin', 'spark', 'evm'] as const;
export type SwapLogin = (typeof SWAP_LOGINS)[number];

export type SwapNetwork = {
  /** The network of the registry whose asset moves: Lightning pays the balance of the Spark wallet (`Spark:BTC`). */
  assetNetwork: WalletNetwork;
  payment: SwapPayment;
  /** Null for a network the wallet cannot receive a swap on. */
  login: SwapLogin | null;
  /**
   * Whether `send` and `receive` of the registry decide which side an asset can take. Not for the Spark wallet: the
   * registry stores `Spark:BTC` without them, while the Spark routes pay and receive it.
   */
  registryFlags: boolean;
};

/**
 * The networks a swap through DFX can use, by the id both DFX and this service give them. Lightning is a source only: a
 * payout there needs a sign-in with a Lightning address and its node key, which the wallet does not hold; the same
 * balance is received over Spark.
 */
export const SWAP_NETWORKS: ReadonlyMap<string, SwapNetwork> = new Map<WalletNetwork, SwapNetwork>([
  ['Bitcoin', { assetNetwork: 'Bitcoin', payment: 'bitcoin', login: 'bitcoin', registryFlags: true }],
  ['Lightning', { assetNetwork: 'Spark', payment: 'lightning', login: null, registryFlags: false }],
  ['Spark', { assetNetwork: 'Spark', payment: 'spark', login: 'spark', registryFlags: false }],
  ['Ethereum', { assetNetwork: 'Ethereum', payment: 'evm', login: 'evm', registryFlags: true }],
]);
