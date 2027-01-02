import { QueryRunner } from 'typeorm';
import { EvmAssets1799520000000 } from '../src/migrations/1799520000000-EvmAssets';
import { ETHEREUM_ETH, EvmEntry, checksumAddress, expectEvmAssets } from './evm-assets.fixtures';

// The rows the migration writes, read from its statements without a database. The same rules are checked on a migrated
// database, with its constraints, in test/assets/asset-registry.db-spec.ts.

async function statements(): Promise<string[]> {
  const sql: string[] = [];
  const runner = { query: async (statement: string) => void sql.push(statement) };
  await new EvmAssets1799520000000().up(runner as unknown as QueryRunner);
  return sql;
}

const COIN =
  /^ +\('([\w:]+)', '(\w+)', '(\w+)', '([^']+)', (\d+), 'native', NULL, (true|false), (true|false), (\d+), '([\w.]+)'\)/gm;
const TOKEN = /^ +\('(\w+)', '([\w.]+)', '([^']+)', (\d+), '(0x\w+)', (\d+), '([\w.]+)'\)/gm;

const coins = (sql: string): EvmEntry[] =>
  [...sql.matchAll(COIN)].map(([, id, network, symbol, name, decimals, send, receive, sortOrder, asset]) => ({
    id,
    network,
    asset,
    symbol,
    name,
    decimals: Number(decimals),
    type: 'native',
    contractAddress: null,
    send: send === 'true',
    receive: receive === 'true',
    sortOrder: Number(sortOrder),
  }));

const tokens = (sql: string): EvmEntry[] =>
  [...sql.matchAll(TOKEN)].map(([, network, symbol, name, decimals, contractAddress, sortOrder, asset]) => ({
    id: `${network}:${symbol}`,
    network,
    asset,
    symbol,
    name,
    decimals: Number(decimals),
    type: 'token',
    contractAddress,
    // The statement gives every token `false, false` for send and receive.
    send: false,
    receive: false,
    sortOrder: Number(sortOrder),
  }));

describe('the migration of the EVM assets', () => {
  it('checks addresses with the examples of EIP-55', () => {
    for (const address of [
      '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
      '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
      '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
      '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
    ]) {
      expect(checksumAddress(address.toLowerCase())).toBe(address);
    }
  });

  it('writes the entries of the six networks', async () => {
    const [, , coinSql, tokenSql] = await statements();
    expect(tokenSql).toContain(`'token', t."contract",\n        false, false, t."sort_order"`);
    expectEvmAssets([ETHEREUM_ETH, ...coins(coinSql), ...tokens(tokenSql)], false);
  });

  it('states every asset an entry names, once, and no asset without an entry', async () => {
    const [, identitySql, coinSql, tokenSql] = await statements();
    const added = [...identitySql.matchAll(/^ +\('([\w.]+)', '([\w.]+)', '[^']+', false, \d+\)/gm)];
    expect(added.filter(([, id, symbol]) => id !== symbol)).toEqual([]);
    const named = new Set([...coins(coinSql), ...tokens(tokenSql)].map(({ asset }) => asset));
    // ETH is in the registry already.
    expect(['ETH', ...added.map(([, id]) => id)].sort()).toEqual([...named].sort());
  });
});
