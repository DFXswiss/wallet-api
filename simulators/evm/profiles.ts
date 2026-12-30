import type { Hex } from '../../src/evm/evm-hex';
import type { EvmNetworkId } from '../../src/evm/evm-networks';

export type SimulatedToken = { symbol: string; contract: Hex; decimals: number };

/** How the simulated chain of a network behaves. Fees are wei per gas. */
export type NetworkProfile = {
  blockMs: number;
  /** Lowest base fee; it moves up to 30 % above. 0n on a network with legacy transactions. */
  baseFee: bigint;
  /** Priority fee of the 10th percentile; the 50th is twice, the 90th four times as much. Legacy: the gas price. */
  priorityFee: bigint;
  /** Fee per byte of L1 data; 0n where the network has none. */
  l1FeePerByte: bigint;
  /** Whether the transfer index knows internal transfers. */
  internalIndexed: boolean;
  /** The two registry tokens a new address receives, with the contracts of the asset list of the DFX API. */
  tokens: readonly [SimulatedToken, SimulatedToken];
};

const GWEI = 1_000_000_000n;
const usdc = (contract: Hex, decimals = 6): SimulatedToken => ({ symbol: 'USDC', contract, decimals });
const usdt = (contract: Hex, decimals = 6): SimulatedToken => ({ symbol: 'USDT', contract, decimals });

export const PROFILES: Readonly<Record<EvmNetworkId, NetworkProfile>> = {
  Ethereum: {
    blockMs: 12_000,
    baseFee: GWEI,
    priorityFee: GWEI / 10n,
    l1FeePerByte: 0n,
    internalIndexed: true,
    tokens: [usdc('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'), usdt('0xdac17f958d2ee523a2206206994597c13d831ec7')],
  },
  BinanceSmartChain: {
    blockMs: 750,
    baseFee: 0n,
    priorityFee: GWEI / 20n,
    l1FeePerByte: 0n,
    internalIndexed: true,
    tokens: [
      usdt('0x55d398326f99059ff775485246999027b3197955', 18),
      usdc('0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', 18),
    ],
  },
  Polygon: {
    blockMs: 2_000,
    baseFee: 30n * GWEI,
    priorityFee: 20n * GWEI,
    l1FeePerByte: 0n,
    internalIndexed: true,
    tokens: [usdc('0x3c499c542cef5e3811e1192ce70d8cc03d5c3359'), usdt('0xc2132d05d31c914a87c6611c10748aeb04b58e8f')],
  },
  Arbitrum: {
    blockMs: 250,
    baseFee: GWEI / 100n,
    priorityFee: 0n,
    l1FeePerByte: 0n,
    internalIndexed: false,
    tokens: [usdc('0xaf88d065e77c8cc2239327c5edb3a432268e5831'), usdt('0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9')],
  },
  Optimism: {
    blockMs: 2_000,
    baseFee: GWEI / 1000n,
    priorityFee: GWEI / 1000n,
    l1FeePerByte: 20_000_000n,
    internalIndexed: false,
    tokens: [usdc('0x0b2c639c533813f4aa9d7837caf62653d097ff85'), usdt('0x94b008aa00579c1307b0ef2c499ad98a8ce58e58')],
  },
  Base: {
    blockMs: 2_000,
    baseFee: GWEI / 1000n,
    priorityFee: GWEI / 1000n,
    l1FeePerByte: 20_000_000n,
    internalIndexed: true,
    tokens: [
      usdc('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'),
      { symbol: 'ZCHF', contract: '0x20d1c515e38ae9c345836853e2af98455f919637', decimals: 18 },
    ],
  },
};

/** Contracts on Ethereum whose `price()` the price model reads, with an invented price of 18 decimals. */
export const PRICED_CONTRACTS: Readonly<Record<Hex, bigint>> = {
  // FPS, in ZCHF
  '0x1ba26788dfde592fec8bcb0eaff472a42be341b2': 1_350n * 10n ** 18n,
  // nDEPS, in dEURO
  '0xc71104001a3ccda1bef1177d765831bd1bfe8ee6': 3n * 10n ** 18n,
};

/** A token no registry lists: it comes along with every start balance and must never show in the wallet. */
export const UNKNOWN_TOKEN: Hex = `0x${'bad'.repeat(13)}0`;
/** Where the start balances come from. */
export const FAUCET: Hex = `0xfa0ce7${'0'.repeat(33)}1`;
/** The contract the faucet calls for an internal transfer: the transaction names it, not the recipient. */
export const FAUCET_CONTRACT: Hex = `0xfa0ce7${'0'.repeat(33)}2`;
