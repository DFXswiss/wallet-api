import { chainVariable, parseElectrumUrl, readBitcoinSyncConfig } from '../../../src/sync/bitcoin/bitcoin-config';

const regtest = {
  SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
  SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://electrs:60401',
  SYNC_BITCOINREGTEST_RPC_URL: 'http://bitcoind:18443',
  SYNC_BITCOINREGTEST_RPC_COOKIE_FILE: '/bitcoind/regtest/.cookie',
};

describe('Bitcoin sync configuration', () => {
  it('has no blockchain by default', () => {
    expect(readBitcoinSyncConfig({}, 'prd')).toEqual({
      chains: [],
      gapLimit: 20,
      reorgDepth: 100,
      tipIntervalMs: 5000,
      feeIntervalMs: 60000,
      addressIntervalMs: 5000,
    });
  });

  it('reads a blockchain with cookie authentication', () => {
    const config = readBitcoinSyncConfig({ ...regtest, SYNC_BITCOIN_GAP_LIMIT: '30' }, 'loc');
    expect(config.gapLimit).toBe(30);
    expect(config.chains).toEqual([
      {
        network: expect.objectContaining({ blockchain: 'BitcoinRegtest' }),
        coreChain: 'regtest',
        electrum: { host: 'electrs', port: 60401 },
        rpc: {
          url: 'http://bitcoind:18443',
          host: 'bitcoind',
          auth: { kind: 'cookie', file: '/bitcoind/regtest/.cookie' },
        },
      },
    ]);
  });

  it('reads mainnet with user and password and IPv6 hosts', () => {
    const config = readBitcoinSyncConfig(
      {
        SYNC_BITCOIN_BLOCKCHAINS: ' Bitcoin , ',
        SYNC_BITCOIN_ELECTRUM_URL: 'tcp://[fd00::5]:50001',
        SYNC_BITCOIN_RPC_URL: 'https://node.internal:8332/',
        SYNC_BITCOIN_RPC_USER: 'wallet-sync',
        SYNC_BITCOIN_RPC_PASSWORD: 'pw',
      },
      'prd',
    );
    expect(config.chains[0]).toMatchObject({
      coreChain: 'main',
      electrum: { host: 'fd00::5', port: 50001 },
      rpc: {
        url: 'https://node.internal:8332',
        host: 'node.internal',
        auth: { kind: 'password', user: 'wallet-sync' },
      },
    });
  });

  it('knows testnet4', () => {
    const config = readBitcoinSyncConfig(
      {
        SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinTestnet4',
        SYNC_BITCOINTESTNET4_ELECTRUM_URL: 'tcp://e:1',
        SYNC_BITCOINTESTNET4_RPC_URL: 'http://n:2',
        SYNC_BITCOINTESTNET4_RPC_COOKIE_FILE: '/c',
      },
      'stg',
    );
    expect(config.chains[0].coreChain).toBe('testnet4');
  });

  it.each([
    [{ SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest' }, 'prd', 'BitcoinRegtest is not synced when ENVIRONMENT is prd'],
    [{ SYNC_BITCOIN_BLOCKCHAINS: 'Litecoin' }, 'loc', 'Litecoin is not synced'],
    [{ SYNC_BITCOIN_BLOCKCHAINS: 'Bitcoin,Bitcoin' }, 'loc', 'names a blockchain twice'],
    [
      { ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: undefined },
      'loc',
      'SYNC_BITCOINREGTEST_ELECTRUM_URL is required',
    ],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'ssl://e:1' }, 'loc', 'must be a tcp://host:port URL'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://e' }, 'loc', 'must be a tcp://host:port URL'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://u:p@e:1' }, 'loc', 'without credentials'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://e:1/x' }, 'loc', 'must be a tcp'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://e:1?x' }, 'loc', 'must be a tcp'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://e:1#x' }, 'loc', 'must be a tcp'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'not a url' }, 'loc', 'must be a tcp'],
    [{ ...regtest, SYNC_BITCOINREGTEST_RPC_URL: 'ftp://n:1' }, 'loc', 'must be a http: or https://host:port URL'],
    [{ ...regtest, SYNC_BITCOINREGTEST_RPC_URL: 'http://user:secret@n:1' }, 'loc', 'without credentials'],
    [{ ...regtest, SYNC_BITCOINREGTEST_RPC_COOKIE_FILE: undefined }, 'loc', 'are required'],
    [{ ...regtest, SYNC_BITCOINREGTEST_RPC_USER: 'u' }, 'loc', 'are required'],
    [{ ...regtest, SYNC_BITCOINREGTEST_RPC_USER: 'u', SYNC_BITCOINREGTEST_RPC_PASSWORD: 'p' }, 'loc', 'not both'],
    [{ SYNC_BITCOIN_GAP_LIMIT: '0' }, 'loc', 'SYNC_BITCOIN_GAP_LIMIT must be an integer between 1 and 1000'],
  ])('refuses %j on %s', (env, environment, message) => {
    expect(() => readBitcoinSyncConfig(env, environment as 'loc')).toThrow(message);
  });

  it('never echoes a refused value', () => {
    expect(() =>
      readBitcoinSyncConfig({ ...regtest, SYNC_BITCOINREGTEST_RPC_URL: 'http://user:secret@n:1' }, 'loc'),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining('secret') }));
  });

  it('names the variables per blockchain', () => {
    expect(chainVariable('BitcoinRegtest', 'RPC_URL')).toBe('SYNC_BITCOINREGTEST_RPC_URL');
    expect(parseElectrumUrl(' tcp://127.0.0.1:1 ', 'X')).toEqual({ host: '127.0.0.1', port: 1 });
    expect(() => parseElectrumUrl(' ', 'X')).toThrow('X is required');
  });
});
