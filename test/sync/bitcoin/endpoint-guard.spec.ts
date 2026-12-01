import { BitcoinSyncConfig, readBitcoinSyncConfig } from '../../../src/sync/bitcoin/bitcoin-config';
import { assertOwnChainEndpoints } from '../../../src/sync/bitcoin/endpoint-guard';

function config(electrum: string, rpc: string): BitcoinSyncConfig {
  return readBitcoinSyncConfig(
    {
      SYNC_BITCOIN_BLOCKCHAINS: 'Bitcoin',
      SYNC_BITCOIN_ELECTRUM_URL: `tcp://${electrum}:50001`,
      SYNC_BITCOIN_RPC_URL: `http://${rpc}:8332`,
      SYNC_BITCOIN_RPC_COOKIE_FILE: '/c',
    },
    'prd',
  );
}

const resolver = (table: Record<string, string[]>) => async (host: string) => {
  if (!table[host]) {
    throw new Error('ENOTFOUND');
  }
  return table[host].map((address) => ({ address }));
};

describe('prd guard: only DFX own chain endpoints', () => {
  it('accepts private addresses and host names that resolve to them', async () => {
    await expect(
      assertOwnChainEndpoints('prd', config('10.0.0.5', 'node'), resolver({ node: ['192.168.1.2', 'fd00::1'] })),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['a public IP', config('8.8.8.8', '10.0.0.1'), {}, 'Bitcoin Electrum endpoint is not one of DFX'],
    [
      'a name that resolves to a public IP',
      config('10.0.0.1', 'node'),
      { node: ['10.0.0.2', '1.1.1.1'] },
      'RPC endpoint',
    ],
    ['a name that does not resolve', config('electrum', '10.0.0.1'), {}, 'Bitcoin Electrum host does not resolve'],
    ['a name without addresses', config('electrum', '10.0.0.1'), { electrum: [] }, 'is not one of DFX'],
  ])('refuses %s', async (_name, settings, table, message) => {
    await expect(assertOwnChainEndpoints('prd', settings, resolver(table))).rejects.toThrow(message);
  });

  it('does nothing outside prd', async () => {
    const resolve = jest.fn();
    await assertOwnChainEndpoints('stg', config('8.8.8.8', 'example.org'), resolve);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('uses the system resolver by default', async () => {
    await expect(assertOwnChainEndpoints('prd', config('127.0.0.1', 'localhost'))).resolves.toBeUndefined();
  });
});
