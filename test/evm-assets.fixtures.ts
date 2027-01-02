import { keccak_256 } from '@noble/hashes/sha3';

/** An entry of the registry as `GET /v1/wallet/assets` answers it. */
export type EvmEntry = {
  id: string;
  network: string;
  asset: string;
  symbol: string;
  name: string;
  decimals: number;
  type: string;
  contractAddress: string | null;
  send: boolean;
  receive: boolean;
  sortOrder: number;
};

/** `Ethereum:ETH`, the entry the registry had before the other assets of the EVM networks. */
export const ETHEREUM_ETH: EvmEntry = {
  id: 'Ethereum:ETH',
  network: 'Ethereum',
  asset: 'ETH',
  symbol: 'ETH',
  name: 'Ether',
  decimals: 18,
  type: 'native',
  contractAddress: null,
  send: false,
  receive: false,
  sortOrder: 40,
};

/** The EVM networks beside `Ethereum`, as `GET /v1/wallet/assets` answers them. */
export const ADDED_EVM_NETWORKS = [
  { id: 'BinanceSmartChain', name: 'BNB Smart Chain', family: 'evm', testnet: false },
  { id: 'Polygon', name: 'Polygon', family: 'evm', testnet: false },
  { id: 'Arbitrum', name: 'Arbitrum', family: 'evm', testnet: false },
  { id: 'Optimism', name: 'Optimism', family: 'evm', testnet: false },
  { id: 'Base', name: 'Base', family: 'evm', testnet: false },
];

/** The address in the checksummed form of EIP-55. */
export function checksumAddress(address: string): string {
  const digits = address.slice(2).toLowerCase();
  const hash = Buffer.from(keccak_256(digits)).toString('hex');
  return `0x${[...digits].map((digit, i) => (parseInt(hash[i], 16) >= 8 ? digit.toUpperCase() : digit)).join('')}`;
}

const groupBy = (entries: readonly EvmEntry[], key: (entry: EvmEntry) => string) => {
  const groups: Record<string, EvmEntry[]> = {};
  for (const entry of entries) {
    (groups[key(entry)] ??= []).push(entry);
  }
  return groups;
};

const decimalsOf = (entries: readonly EvmEntry[]) =>
  Object.fromEntries(entries.map(({ network, decimals }) => [network, decimals]));

/**
 * The entries `1799548800000-EvmReceive` leaves without `receive` and `1799580120000-EvmSend` without `send`, in the
 * order of the registry.
 */
export const TRANSFERS_OFF = ['BinanceSmartChain:ZCHF', 'Arbitrum:ZCHF', 'Optimism:ZCHF', 'Base:ZCHF'];

/**
 * What holds for the entries of all six EVM networks together, wherever they are read from. `send` and `receive` are
 * false for every entry as their migration writes them (`isMigrated` false), and true since `1799548800000-EvmReceive`
 * and `1799580120000-EvmSend` for all but `TRANSFERS_OFF`.
 */
export function expectEvmAssets(entries: readonly EvmEntry[], isMigrated: boolean): void {
  const byNetwork = groupBy(entries, ({ network }) => network);
  expect(Object.fromEntries(Object.entries(byNetwork).map(([network, own]) => [network, own.length]))).toEqual({
    Ethereum: 35,
    BinanceSmartChain: 19,
    Polygon: 14,
    Arbitrum: 13,
    Optimism: 6,
    Base: 6,
  });
  expect(new Set(entries.map(({ id }) => id)).size).toBe(entries.length);
  expect(new Set(entries.map(({ sortOrder }) => sortOrder)).size).toBe(entries.length);

  // One coin per network, without a contract.
  const coins = entries.filter(({ type }) => type === 'native');
  expect(Object.fromEntries(coins.map(({ network, symbol }) => [network, symbol]))).toEqual({
    Ethereum: 'ETH',
    BinanceSmartChain: 'BNB',
    Polygon: 'POL',
    Arbitrum: 'ETH',
    Optimism: 'ETH',
    Base: 'ETH',
  });
  expect(coins).toHaveLength(6);
  expect(coins.filter(({ contractAddress, decimals }) => contractAddress !== null || decimals !== 18)).toEqual([]);

  // Every other entry is a token with a contract of its own, checksummed.
  const tokens = entries.filter(({ type }) => type === 'token');
  expect(tokens).toHaveLength(87);
  for (const { contractAddress } of tokens) {
    expect(contractAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(contractAddress).toBe(checksumAddress(contractAddress as string));
  }
  const contracts = tokens.map(
    ({ network, contractAddress }) => `${network}:${(contractAddress as string).toLowerCase()}`,
  );
  expect(new Set(contracts).size).toBe(tokens.length);

  // The same asset on several networks, and assets of a similar name that are not the same.
  const byAsset = groupBy(entries, ({ asset }) => asset);
  const networksOf = (asset: string) => (byAsset[asset] ?? []).map(({ network }) => network).sort();
  const all = Object.keys(byNetwork).sort();
  expect(networksOf('USDC')).toEqual(all);
  expect(networksOf('ZCHF')).toEqual(all);
  expect(networksOf('ETH')).toEqual(['Arbitrum', 'Base', 'BinanceSmartChain', 'Ethereum', 'Optimism']);
  expect(networksOf('USDT')).toEqual(['Arbitrum', 'BinanceSmartChain', 'Ethereum', 'Optimism', 'Polygon']);
  expect(networksOf('dEURO')).toEqual(['Arbitrum', 'Base', 'Ethereum', 'Optimism', 'Polygon']);
  expect(networksOf('WBTC')).toEqual(['Arbitrum', 'Ethereum', 'Optimism', 'Polygon']);
  expect(networksOf('POL')).toEqual(['Ethereum', 'Polygon']);
  expect(networksOf('USDC.e')).toEqual(['Arbitrum', 'Polygon']);
  expect(networksOf('USDbC')).toEqual(['Base']);
  expect(networksOf('WFPS')).toEqual(['Ethereum', 'Polygon']);
  for (const own of ['BTCB', 'kBTC', 'BBTC', 'FPS', 'nDEPS']) {
    expect(networksOf(own)).toHaveLength(1);
  }
  expect(networksOf('BTC')).toEqual([]);
  // Entries of one asset have one symbol, and entries of one symbol are one asset.
  expect(entries.filter(({ asset, symbol }) => asset !== symbol)).toEqual([]);

  // The decimals belong to the entry: these are the assets whose decimals differ between networks.
  const differing = Object.keys(byAsset).filter((asset) => new Set(byAsset[asset].map((e) => e.decimals)).size > 1);
  expect(differing.sort()).toEqual(['USDC', 'USDT']);
  expect(decimalsOf(byAsset.USDC)).toEqual({
    Ethereum: 6,
    BinanceSmartChain: 18,
    Polygon: 6,
    Arbitrum: 6,
    Optimism: 6,
    Base: 6,
  });
  expect(decimalsOf(byAsset.USDT)).toEqual({
    Ethereum: 6,
    BinanceSmartChain: 18,
    Polygon: 6,
    Arbitrum: 6,
    Optimism: 6,
  });

  expect(entries.filter(({ name }) => name !== name.trim() || name === '')).toEqual([]);
  for (const flag of ['send', 'receive'] as const) {
    const on = entries.filter((entry) => entry[flag]).map(({ id }) => id);
    expect(on).toEqual(isMigrated ? entries.map(({ id }) => id).filter((id) => !TRANSFERS_OFF.includes(id)) : []);
    expect(on).toHaveLength(isMigrated ? 89 : 0);
  }
}
