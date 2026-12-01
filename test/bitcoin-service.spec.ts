// The account view and the fee rates, still from Esplora until step 3. Sending: test/send/.
import { MAINNET_PARAMS } from '../src/bitcoin/bitcoin-network';
import { mapLimit } from '../src/bitcoin/bitcoin.service';
import { p2wpkh, txid, walletCodeAsync } from './bitcoin-fixtures';
import { CHANGE, FOREIGN, RECEIVE, REGTEST_URL, confirmedAt, setup, utxoRoute } from './bitcoin-service.fixtures';

describe('bitcoin routes resolve the blockchain like the proxy', () => {
  it.each(['Litecoin', 'toString', '__proto__', 'bitcoin'])('answers 404 for %s', async (blockchain) => {
    const { service, transport } = setup();
    expect(await walletCodeAsync(() => service.fees(blockchain))).toEqual({
      status: 404,
      code: 'EsploraNotConfigured',
    });
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('answers 404 for BitcoinRegtest on prd', async () => {
    const { service, transport } = setup({ environment: 'prd' });
    expect(await walletCodeAsync(() => service.fees('BitcoinRegtest'))).toEqual({
      status: 404,
      code: 'EsploraNotConfigured',
    });
    expect(await walletCodeAsync(() => service.account('BitcoinRegtest', { addresses: [RECEIVE] }))).toEqual({
      status: 404,
      code: 'EsploraNotConfigured',
    });
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('uses the regtest origin from ESPLORA_REGTEST_URL', async () => {
    const { service, transport } = setup({ routes: { 'fee-estimates': { '1': 2 } } });
    await service.fees('BitcoinRegtest');
    expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({ url: `${REGTEST_URL}/fee-estimates` }));
  });

  // The A38 runner failed the prd cases while ENVIRONMENT was set in its process environment: `new ConfigService()`
  // reads process.env before its own values. The fixture's configuration must not.
  it('ignores the ambient process environment', async () => {
    const saved = { ENVIRONMENT: process.env.ENVIRONMENT, ESPLORA_REGTEST_URL: process.env.ESPLORA_REGTEST_URL };
    process.env.ENVIRONMENT = 'dev';
    process.env.ESPLORA_REGTEST_URL = 'http://ambient-esplora.example:3000';
    try {
      const { service } = setup({ environment: 'prd' });
      expect(await walletCodeAsync(() => service.fees('BitcoinRegtest'))).toEqual({
        status: 404,
        code: 'EsploraNotConfigured',
      });
      expect(await walletCodeAsync(() => service.fees('BitcoinTestnet4'))).toEqual({
        status: 503,
        code: 'FeeEstimatesUnavailable',
      });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });
});

describe('fees', () => {
  it('maps Esplora estimates', async () => {
    const { service } = setup({ routes: { 'fee-estimates': { '1': 12.3, '6': 5, '144': 1.01 } } });
    await expect(service.fees('BitcoinRegtest')).resolves.toEqual({
      blockchain: 'BitcoinRegtest',
      source: 'esplora',
      unit: 'sat/vB',
      rates: { fast: 13, normal: 5, slow: 1 },
    });
  });

  it.each(['stg', 'dev', 'loc'])('falls back on %s for regtest and testnet4 without an estimate', async (env) => {
    const { service } = setup({ environment: env });
    await expect(service.fees('BitcoinRegtest')).resolves.toMatchObject({
      source: 'fallback',
      rates: { fast: 3, normal: 2, slow: 1 },
    });
    await expect(service.fees('BitcoinTestnet4')).resolves.toMatchObject({
      source: 'fallback',
      rates: { fast: 3, normal: 2, slow: 1 },
    });
  });

  it.each(['prd', 'stg', 'dev', 'loc'])('fails loud for mainnet without an estimate on %s', async (env) => {
    const { service } = setup({ environment: env });
    expect(await walletCodeAsync(() => service.fees('Bitcoin'))).toEqual({
      status: 503,
      code: 'FeeEstimatesUnavailable',
    });
  });

  it('fails loud for testnet4 without an estimate on prd', async () => {
    const { service } = setup({ environment: 'prd' });
    expect(await walletCodeAsync(() => service.fees('BitcoinTestnet4'))).toEqual({
      status: 503,
      code: 'FeeEstimatesUnavailable',
    });
  });

  it('maps an upstream failure to 502', async () => {
    const { service, routes } = setup();
    delete routes['fee-estimates'];
    expect(await walletCodeAsync(() => service.fees('BitcoinRegtest'))).toEqual({
      status: 502,
      code: 'OutboundRequestFailed',
    });
  });
});

describe('account view', () => {
  const incoming = {
    txid: txid('1'),
    vin: [{ txid: txid('0'), vout: 0, is_coinbase: false, prevout: { scriptpubkey_address: FOREIGN, value: 200_000 } }],
    vout: [
      { scriptpubkey_address: RECEIVE, value: 100_000 },
      { scriptpubkey_address: FOREIGN, value: 99_000 },
    ],
    fee: 1_000,
    status: confirmedAt(100),
  };
  const outgoing = {
    txid: txid('2'),
    vin: [{ txid: txid('1'), vout: 0, is_coinbase: false, prevout: { scriptpubkey_address: RECEIVE, value: 100_000 } }],
    vout: [
      { scriptpubkey_address: FOREIGN, value: 60_000 },
      { scriptpubkey_address: RECEIVE, value: 39_800 },
    ],
    fee: 200,
    status: { confirmed: false },
  };
  const stats = (chain: number[], mempool: number[]) => ({
    address: 'ignored',
    chain_stats: {
      funded_txo_count: 0,
      funded_txo_sum: chain[0],
      spent_txo_count: 0,
      spent_txo_sum: chain[1],
      tx_count: chain[2],
    },
    mempool_stats: {
      funded_txo_count: 0,
      funded_txo_sum: mempool[0],
      spent_txo_count: 0,
      spent_txo_sum: mempool[1],
      tx_count: mempool[2],
    },
  });
  const routes = {
    [`address/${RECEIVE}`]: stats([100_000, 0, 1], [39_800, 100_000, 1]),
    [`address/${RECEIVE}/utxo`]: [utxoRoute(39_800, '2', false, 1)],
    [`address/${RECEIVE}/txs`]: [outgoing, incoming],
    [`address/${CHANGE}`]: stats([0, 0, 0], [0, 0, 0]),
  };

  it('returns balances, UTXOs, history, and which addresses are used', async () => {
    const { service, transport } = setup({ routes });
    const view = await service.account('BitcoinRegtest', { addresses: [RECEIVE, CHANGE.toUpperCase()] });
    expect(view.balance).toEqual({ confirmed: 100_000, unconfirmed: -60_200, total: 39_800 });
    expect(view.tipHeight).toBe(105);
    expect(view.addresses).toEqual([
      { address: RECEIVE, confirmed: 100_000, unconfirmed: -60_200, total: 39_800, txCount: 2, used: true },
      { address: CHANGE, confirmed: 0, unconfirmed: 0, total: 0, txCount: 0, used: false },
    ]);
    expect(view.utxos).toEqual([
      {
        txid: txid('2'),
        vout: 1,
        value: 39_800,
        address: RECEIVE,
        confirmed: false,
        height: null,
        confirmations: 0,
      },
    ]);
    expect(view.history).toEqual([
      {
        txid: txid('2'),
        confirmed: false,
        height: null,
        time: null,
        confirmations: 0,
        netAmount: -60_200,
        fee: 200,
        direction: 'outgoing',
      },
      {
        txid: txid('1'),
        confirmed: true,
        height: 100,
        time: 1_700_000_000,
        confirmations: 6,
        netAmount: 100_000,
        fee: 1_000,
        direction: 'incoming',
      },
    ]);
    expect(view.historyComplete).toBe(true);
    expect(view.historyLimit).toBe(50);
    // An unused address costs one upstream request; a used one three; plus the tip height.
    expect(transport.request).toHaveBeenCalledTimes(5);
  });

  it('lists a zero-value UTXO next to a funded one instead of failing', async () => {
    const { service } = setup({
      routes: { ...routes, [`address/${RECEIVE}/utxo`]: [utxoRoute(39_800, '2', false, 1), utxoRoute(0, '3')] },
    });
    const view = await service.account('BitcoinRegtest', { addresses: [RECEIVE, CHANGE] });
    expect(view.utxos).toEqual([
      expect.objectContaining({ txid: txid('2'), vout: 1, value: 39_800 }),
      { txid: txid('3'), vout: 0, value: 0, address: RECEIVE, confirmed: true, height: 100, confirmations: 6 },
    ]);
    expect(view.balance.total).toBe(39_800);
  });

  it('marks the history incomplete when it is cut at the limit', async () => {
    const { service } = setup({ routes });
    const view = await service.account('BitcoinRegtest', { addresses: [RECEIVE], historyLimit: 1 });
    expect(view.history.map((entry) => entry.txid)).toEqual([txid('2')]);
    expect(view.historyComplete).toBe(false);
  });

  it('refuses a history limit outside 1 to 100 before any request', async () => {
    const { service, transport } = setup({ routes });
    for (const historyLimit of [0, 101, 1.5, -1]) {
      expect(
        await walletCodeAsync(() => service.account('BitcoinRegtest', { addresses: [RECEIVE], historyLimit })),
      ).toEqual({ status: 400, code: 'HistoryLimitInvalid' });
    }
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('marks the history incomplete when an address has more than one Esplora page', async () => {
    const { service } = setup({
      routes: { ...routes, [`address/${RECEIVE}`]: stats([100_000, 0, 30], [39_800, 100_000, 1]) },
    });
    expect((await service.account('BitcoinRegtest', { addresses: [RECEIVE] })).historyComplete).toBe(false);
  });

  it('marks a transaction between wallet addresses as self', async () => {
    const self = {
      ...outgoing,
      vout: [
        { scriptpubkey_address: CHANGE, value: 60_000 },
        { scriptpubkey_address: RECEIVE, value: 39_800 },
      ],
    };
    const { service } = setup({
      routes: {
        ...routes,
        [`address/${RECEIVE}/txs`]: [self],
        [`address/${RECEIVE}`]: stats([100_000, 0, 0], [39_800, 100_000, 1]),
      },
    });
    const view = await service.account('BitcoinRegtest', { addresses: [RECEIVE, CHANGE] });
    expect(view.history[0]).toMatchObject({ direction: 'self', netAmount: -200 });
  });

  it('refuses addresses of another network or type before any request', async () => {
    const { service, transport } = setup({ routes });
    for (const address of [p2wpkh(1, MAINNET_PARAMS), 'bcrt1qinvalid', 'x'.repeat(91), 'bcrt1q', 5 as any]) {
      expect(await walletCodeAsync(() => service.account('BitcoinRegtest', { addresses: [address] }))).toEqual({
        status: 400,
        code: 'AddressInvalid',
      });
    }
    for (const addresses of [[], new Array(51).fill(RECEIVE), 'not-an-array' as any]) {
      expect(await walletCodeAsync(() => service.account('BitcoinRegtest', { addresses }))).toEqual({
        status: 400,
        code: 'AddressInvalid',
      });
    }
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('merges duplicate addresses', async () => {
    const { service } = setup({ routes });
    const view = await service.account('BitcoinRegtest', { addresses: [RECEIVE, RECEIVE, RECEIVE.toUpperCase()] });
    expect(view.addresses.map((entry) => entry.address)).toEqual([RECEIVE]);
  });

  it('maps a malformed upstream answer to 502', async () => {
    const { service } = setup({ routes: { ...routes, [`address/${RECEIVE}`]: { chain_stats: {} } } });
    expect(await walletCodeAsync(() => service.account('BitcoinRegtest', { addresses: [RECEIVE] }))).toEqual({
      status: 502,
      code: 'OutboundRequestFailed',
    });
  });
});

describe('mapLimit', () => {
  it('keeps order and the concurrency bound', async () => {
    let running = 0;
    let peak = 0;
    const result = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (value) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      return value * 2;
    });
    expect(result).toEqual([2, 4, 6, 8, 10, 12]);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
