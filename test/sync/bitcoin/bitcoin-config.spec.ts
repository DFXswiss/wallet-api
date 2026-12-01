import {
  GENESIS_HASHES,
  chainVariable,
  parseElectrumUrl,
  readBitcoinSyncConfig,
} from '../../../src/sync/bitcoin/bitcoin-config';

const regtest = {
  SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
  SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://electrs:60401',
};

describe('Bitcoin sync configuration', () => {
  it('has no blockchain by default', () => {
    expect(readBitcoinSyncConfig({}, 'prd')).toEqual({
      chains: [],
      gapLimit: 20,
      reorgDepth: 100,
      maxIndexLag: 2,
      tipIntervalMs: 5000,
      feeIntervalMs: 60000,
      addressIntervalMs: 5000,
      broadcastIntervalMs: 5000,
    });
    expect(readBitcoinSyncConfig({ SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS: '1' }, 'prd').broadcastIntervalMs).toBe(
      1000,
    );
    expect(() => readBitcoinSyncConfig({ SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS: '0' }, 'prd')).toThrow(
      'SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS must be an integer between 1 and 3600',
    );
  });

  it('reads a blockchain with only its Electrum endpoint', () => {
    const config = readBitcoinSyncConfig(
      { ...regtest, SYNC_BITCOIN_GAP_LIMIT: '30', SYNC_BITCOIN_MAX_INDEX_LAG_BLOCKS: '0' },
      'loc',
    );
    expect(config.gapLimit).toBe(30);
    expect(config.maxIndexLag).toBe(0);
    expect(config.chains).toEqual([
      {
        network: expect.objectContaining({ blockchain: 'BitcoinRegtest' }),
        genesisHash: GENESIS_HASHES.BitcoinRegtest,
        electrum: { host: 'electrs', port: 60401 },
      },
    ]);
  });

  it('reads mainnet with an IPv6 host and knows testnet4', () => {
    const mainnet = readBitcoinSyncConfig(
      { SYNC_BITCOIN_BLOCKCHAINS: ' Bitcoin , ', SYNC_BITCOIN_ELECTRUM_URL: 'tcp://[fd00::5]:50001' },
      'prd',
    );
    expect(mainnet.chains[0]).toMatchObject({
      genesisHash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
      electrum: { host: 'fd00::5', port: 50001 },
    });
    const testnet = readBitcoinSyncConfig(
      { SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinTestnet4', SYNC_BITCOINTESTNET4_ELECTRUM_URL: 'tcp://e:1' },
      'stg',
    );
    expect(testnet.chains[0].genesisHash).toBe(GENESIS_HASHES.BitcoinTestnet4);
  });

  it.each([
    [{ SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest' }, 'prd', 'BitcoinRegtest is not synced when ENVIRONMENT is prd'],
    [{ SYNC_BITCOIN_BLOCKCHAINS: 'Litecoin' }, 'loc', 'Litecoin is not synced'],
    [{ SYNC_BITCOIN_BLOCKCHAINS: 'Bitcoin,Bitcoin' }, 'loc', 'names a blockchain twice'],
    [{ SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest' }, 'loc', 'SYNC_BITCOINREGTEST_ELECTRUM_URL is required'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'ssl://e:1' }, 'loc', 'must be a tcp://host:port URL'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://e' }, 'loc', 'must be a tcp://host:port URL'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://u:p@e:1' }, 'loc', 'without credentials'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://e:1/x' }, 'loc', 'must be a tcp'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://e:1?x' }, 'loc', 'must be a tcp'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://e:1#x' }, 'loc', 'must be a tcp'],
    [{ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'not a url' }, 'loc', 'must be a tcp'],
    [{ SYNC_BITCOIN_GAP_LIMIT: '0' }, 'loc', 'SYNC_BITCOIN_GAP_LIMIT must be an integer between 1 and 1000'],
    [{ SYNC_BITCOIN_MAX_INDEX_LAG_BLOCKS: '-1' }, 'loc', 'SYNC_BITCOIN_MAX_INDEX_LAG_BLOCKS must be an integer'],
  ])('refuses %j on %s', (env, environment, message) => {
    expect(() => readBitcoinSyncConfig(env, environment as 'loc')).toThrow(message);
  });

  it('never echoes a refused value', () => {
    expect(() =>
      readBitcoinSyncConfig({ ...regtest, SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://user:secret@e:1' }, 'loc'),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining('secret') }));
  });

  it('names the variables per blockchain', () => {
    expect(chainVariable('BitcoinRegtest', 'ELECTRUM_URL')).toBe('SYNC_BITCOINREGTEST_ELECTRUM_URL');
    expect(parseElectrumUrl(' tcp://127.0.0.1:1 ', 'X')).toEqual({ host: '127.0.0.1', port: 1 });
    expect(() => parseElectrumUrl(' ', 'X')).toThrow('X is required');
  });
});
