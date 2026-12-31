import type { Hex } from '../../src/evm/evm-hex';
import type { EvmNetworkId } from '../../src/evm/evm-networks';
import { EvmAssets1799520000000 } from '../../src/migrations/1799520000000-EvmAssets';

export type RegistryToken = { network: EvmNetworkId; contract: Hex; decimals: number };

/**
 * The migrations that write tokens of the EVM networks into the asset registry. A new one belongs here;
 * `test/evm/evm-simulator-registry.spec.ts` fails while it is missing.
 */
const REGISTRY_MIGRATIONS = [EvmAssets1799520000000];

/** The start of a row: network, symbol, name, decimals and contract. */
const TOKEN_ROW = /\('(\w+)', '[^']+', '[^']+', (\d+), '(0x[0-9a-fA-F]{40})'/g;

/** Every registry token of the EVM networks, read from the statements of the migrations, so there is no second list. */
export async function registryTokens(): Promise<RegistryToken[]> {
  const statements: string[] = [];
  const runner = { query: async (sql: string) => void statements.push(sql) };
  for (const Migration of REGISTRY_MIGRATIONS) {
    await new Migration().up(runner as unknown as Parameters<EvmAssets1799520000000['up']>[0]);
  }
  return [...statements.join('\n').matchAll(TOKEN_ROW)].map(([, network, decimals, contract]) => ({
    network: network as EvmNetworkId,
    contract: contract.toLowerCase() as Hex,
    decimals: Number(decimals),
  }));
}
