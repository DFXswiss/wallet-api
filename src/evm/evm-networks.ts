import type { WalletEnvironment } from '../config/environment';

// The six EVM networks (docs/evm-foundation.md, section 2), used by wallet-api and the sync service alike.
export const EVM_NETWORK_IDS = ['Ethereum', 'BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base'] as const;

export type EvmNetworkId = (typeof EVM_NETWORK_IDS)[number];

export function isEvmNetworkId(value: unknown): value is EvmNetworkId {
  return (EVM_NETWORK_IDS as readonly unknown[]).includes(value);
}

export type EvmNetwork = {
  readonly id: EvmNetworkId;
  /** The chain id of the real network, valid only on `prd` (`evmChainId`). */
  readonly chainId: bigint;
  /** The chain id of the simulated network: a transaction signed for it is invalid on every real one. */
  readonly simulatedChainId: bigint;
  /** Symbol of the native coin; its registry id is `<network id>:<symbol>`. */
  readonly nativeSymbol: 'ETH' | 'BNB' | 'POL';
  /** `eip1559` is transaction type 2; `legacy` is type 0 with an EIP-155 chain id and one gas price. */
  readonly transactionType: 'eip1559' | 'legacy';
  /** A transaction this many blocks deep is confirmed (its own block counts as the first). */
  readonly confirmations: number;
  /** Whether the network charges a fee for the L1 data on top of the gas (OP Stack). */
  readonly l1DataFee: boolean;
  /** The lowest priority fee per gas its nodes take, in wei; 0n where there is no such rule. */
  readonly minPriorityFee: bigint;
};

const GWEI = 1_000_000_000n;

const network = (
  id: EvmNetworkId,
  chainId: bigint,
  nativeSymbol: EvmNetwork['nativeSymbol'],
  confirmations: number,
  rules: Partial<Pick<EvmNetwork, 'transactionType' | 'l1DataFee' | 'minPriorityFee'>> = {},
): EvmNetwork =>
  Object.freeze({
    id,
    chainId,
    simulatedChainId: 900_000_000n + chainId,
    nativeSymbol,
    transactionType: 'eip1559',
    confirmations,
    l1DataFee: false,
    minPriorityFee: 0n,
    ...rules,
  });

export const EVM_NETWORKS: Readonly<Record<EvmNetworkId, EvmNetwork>> = Object.freeze({
  Ethereum: network('Ethereum', 1n, 'ETH', 12),
  BinanceSmartChain: network('BinanceSmartChain', 56n, 'BNB', 20, { transactionType: 'legacy' }),
  Polygon: network('Polygon', 137n, 'POL', 64, { minPriorityFee: 25n * GWEI }),
  Arbitrum: network('Arbitrum', 42161n, 'ETH', 240),
  Optimism: network('Optimism', 10n, 'ETH', 30, { l1DataFee: true }),
  Base: network('Base', 8453n, 'ETH', 30, { l1DataFee: true }),
});

/**
 * Whether the EVM networks of an environment are simulated: everywhere but on `prd`. Their coins and tokens are then
 * test assets without value (docs/evm-foundation.md, section 11).
 */
export function isEvmSimulated(environment: WalletEnvironment): boolean {
  return environment !== 'prd';
}

/**
 * A head the provider did not confirm for this long is not the newest block anymore: no payment is prepared with it
 * (`ChainSyncStale`), and a balance read at it is the last known one, not the current one.
 */
export const EVM_HEAD_STALE_SECONDS = 60;

/** The chain id a transaction is signed for and the provider must answer in this environment. */
export function evmChainId(network: EvmNetwork, environment: WalletEnvironment): bigint {
  return isEvmSimulated(environment) ? network.simulatedChainId : network.chainId;
}
