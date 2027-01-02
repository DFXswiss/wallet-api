import { GENESIS_HASHES } from '../../../src/sync/bitcoin/bitcoin-config';
import {
  ADDRESS_WAKE_MISSED,
  bitcoinJobName,
  bitcoinModule,
  RELAY_FEE_WAKE_MISSED,
} from '../../../src/sync/bitcoin/bitcoin-module';
import { BitcoinStore } from '../../../src/sync/bitcoin/bitcoin-store';
import { SWAP_WAKE_WAIT_MS } from '../../../src/sync/dfx/dfx-module';
import { parseHeader } from '../../../src/sync/bitcoin/chain-data';

/** The genesis block header of Bitcoin Core's regtest. */
const REGTEST_GENESIS_HEX =
  '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4adae5494dffff7f2002000000';
import { DEFAULT_BROADCAST_SETTINGS } from '../../../src/sync/bitcoin/bitcoin-broadcaster';
import { readSyncConfig } from '../../../src/sync/config';
import { SyncDatabase } from '../../../src/sync/database';
import { SyncMetrics } from '../../../src/sync/metrics';
import type { SyncContext } from '../../../src/sync/sync-app';
import { pollUntil } from '../../support/poll';
import { ElectrumMock } from '../support/electrum-mock';
import { FakeListenClient, MemoryLogger } from '../support/fakes';

/**
 * `wakes`: the marks of the notified address requests (`btc_address_wake`), which a run of the address job takes, and
 * `questions`: those for the lowest fee rate of the node (`btc_relay_fee_request`), which the job `relayFee` takes.
 */
function context(env: Record<string, string>, wakes: { id: string }[] = [], questions: { id: string }[] = []) {
  const triggered: string[] = [];
  // One transaction connection: the broadcaster finds one due row in it.
  const client = {
    query: jest.fn(async (sql: string) => ({
      rows: sql.includes('FOR UPDATE SKIP LOCKED')
        ? [{ id: 'row', txid: 'ab'.repeat(32), rawHex: '00', status: 'queued', attempts: 0, ageMs: 1 }]
        : [],
    })),
    release: jest.fn(),
  };
  /** The parameters of every stored answer to `questions`. */
  const answers: unknown[] = [];
  const db = new SyncDatabase({
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO "btc_relay_fee"')) {
        answers.push(params);
      }
      return {
        rows: sql.startsWith('DELETE FROM "btc_address_wake"')
          ? wakes.splice(0)
          : sql.startsWith('DELETE FROM "btc_relay_fee_request"')
            ? questions.splice(0)
            : sql.includes('count(*)')
              ? [{ count: '0' }]
              : sql.includes('SELECT now()')
                ? [{ now: new Date() }]
                : [],
      };
    }),
    connect: jest.fn(async () => client),
    end: jest.fn(async () => undefined),
  });
  return {
    triggered,
    answers,
    value: {
      env,
      config: readSyncConfig({ ENVIRONMENT: 'loc', SYNC_DATABASE_URL: 'postgres://x@y/z', ...env }),
      db,
      metrics: new SyncMetrics(),
      log: new MemoryLogger(),
      trigger: (job: string) => triggered.push(job),
    },
  };
}

describe('bitcoinModule', () => {
  it('has no jobs without a configured blockchain', async () => {
    const module = await bitcoinModule()(context({}).value);
    expect(module.jobs).toEqual([]);
    await module.start?.();
    await module.stop?.();
  });

  it('builds the jobs of each blockchain and its Electrum connection', async () => {
    const mock = new ElectrumMock();
    // The genesis header of regtest, so the connection accepts the mock as a regtest server.
    expect(parseHeader(REGTEST_GENESIS_HEX).hash).toBe(GENESIS_HASHES.BitcoinRegtest);
    mock.handlers['blockchain.block.header'] = () => REGTEST_GENESIS_HEX;
    const port = await mock.listen();
    const questions: { id: string }[] = [];
    const { value, triggered, answers } = context(
      {
        SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
        SYNC_BITCOINREGTEST_ELECTRUM_URL: `tcp://127.0.0.1:${port}`,
        SYNC_BITCOIN_TIP_INTERVAL_SECONDS: '2',
      },
      [],
      questions,
    );
    const listen = new FakeListenClient();
    const urls: string[] = [];
    const source = jest.fn((_source: string, _wake: () => void) => ({ pending: () => [], answered: () => undefined }));
    const balanceReloads = { source } as unknown as SyncContext['balanceReloads'];
    const module = await bitcoinModule({
      connector: (await import('../../../src/sync/bitcoin/electrum-client')).socketConnector,
      // The request timeout is longer than the test may take, so no request fails because the work ran slowly.
      electrumOptions: { requestTimeoutMs: 60_000, pingIntervalMs: 10_000, minBackoffMs: 10, maxBackoffMs: 20 },
      listenClient: (url) => {
        urls.push(url);
        return listen;
      },
      listenOptions: { minBackoffMs: 10, maxBackoffMs: 20 },
      broadcast: { ...DEFAULT_BROADCAST_SETTINGS, batch: 1 },
    })({ ...value, balanceReloads });
    try {
      // The reload of the balances has the address job read them.
      const [[name, wake], ...others] = source.mock.calls;
      expect([name, others]).toEqual(['bitcoin.BitcoinRegtest', []]);
      wake();
      expect(triggered.splice(0)).toEqual(['bitcoin.BitcoinRegtest.addresses']);
      expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([
        ['bitcoin.BitcoinRegtest.tip', 2000],
        ['bitcoin.BitcoinRegtest.fees', 60000],
        ['bitcoin.BitcoinRegtest.addresses', 5000],
        ['bitcoin.BitcoinRegtest.broadcast', 5000],
        ['bitcoin.BitcoinRegtest.relayFee', 60000],
      ]);
      await module.start?.();
      // The listener uses the sync service's own database URL and wakes the broadcaster: once after it connected,
      // then on every notification for its blockchain.
      // The waits of this test have no deadline of their own and end with the test (test/support/poll.ts).
      await pollUntil(() => triggered.includes('bitcoin.BitcoinRegtest.broadcast'));
      expect(urls).toEqual(['postgres://x@y/z']);
      expect(listen.queries).toEqual([
        'LISTEN "btc_outgoing"',
        'LISTEN "btc_address_request"',
        'LISTEN "btc_relay_fee_request"',
      ]);
      const wakes = () => triggered.filter((job) => job === 'bitcoin.BitcoinRegtest.broadcast').length;
      expect(wakes()).toBe(1);
      listen.emit('notification', { channel: 'btc_outgoing', payload: 'Bitcoin' });
      expect(wakes()).toBe(1);
      listen.emit('notification', { channel: 'btc_outgoing', payload: 'BitcoinRegtest' });
      expect(wakes()).toBe(2);
      // An account asked for an address that has to be read: the address job of its blockchain runs at once. Counted
      // around the call, which triggers in it: a new connection of the mock triggers the job as well.
      const wokenBy = (channel: string, payload: string) => {
        const before = triggered.length;
        listen.emit('notification', { channel, payload });
        return triggered.slice(before);
      };
      expect(wokenBy('btc_address_request', 'Bitcoin:1')).toEqual([]);
      expect(wokenBy('btc_address_request', 'BitcoinRegtest:1')).toEqual(['bitcoin.BitcoinRegtest.addresses']);
      // wallet-api judges a payment and asks for the lowest fee rate of the node.
      expect(wokenBy('btc_relay_fee_request', 'Bitcoin:7')).toEqual([]);
      expect(wokenBy('btc_relay_fee_request', 'BitcoinRegtest:7')).toEqual(['bitcoin.BitcoinRegtest.relayFee']);
      // The connection is built with the sync as its handler: a new header triggers the tip job.
      await pollUntil(() => triggered.includes('bitcoin.BitcoinRegtest.tip'));
      expect(triggered).toContain('bitcoin.BitcoinRegtest.tip');
      // Three connections: the tip, the fees, and the broadcasts; the confirmed addresses; the addresses on probation.
      await pollUntil(() => mock.openConnections >= 3);
      expect(mock.connections).toBe(3);
      mock.notify('aa', 'bb');
      // Every job reaches its part of the sync (this mock knows neither headers nor fees).
      await expect(module.jobs[0].run()).rejects.toThrow('unknown blockchain.block.headers');
      await expect(module.jobs[1].run()).rejects.toThrow('unknown blockchain.estimatefee');
      // The lowest fee rate is read for a question alone, and once for all that wait; the newest one names the answer.
      let reads = 0;
      let rate = 0.00001;
      mock.handlers['blockchain.relayfee'] = () => {
        reads += 1;
        return rate;
      };
      await module.jobs[4].run();
      expect([reads, answers]).toEqual([0, []]);
      questions.push({ id: '9' }, { id: '10' }, { id: '7' });
      await module.jobs[4].run();
      // The node asks more a moment later: the next question hears that.
      rate = 0.00005;
      questions.push({ id: '11' });
      await module.jobs[4].run();
      await module.jobs[4].run();
      expect(reads).toBe(2);
      expect(answers).toEqual([
        ['BitcoinRegtest', 1, '10', 'btc_relay_fee_answer'],
        ['BitcoinRegtest', 5, '11', 'btc_relay_fee_answer'],
      ]);
      // The address job waits for its own connection.
      let addresses: unknown;
      await pollUntil(async () => {
        addresses = await module.jobs[2].run().catch((error: Error) => error);
        return !(addresses instanceof Error);
      });
      expect(addresses).toBeUndefined();
      expect(value.metrics.get('wallet_sync_bitcoin_failing_addresses', { blockchain: 'BitcoinRegtest' })).toBe(0);
      // The broadcaster sends over the chain connection (this mock does not know the method: tried again later); its
      // batch of one is full, so it wakes itself for the rest.
      await expect(module.jobs[3].run()).resolves.toEqual({ lagSeconds: 0 });
      expect(wakes()).toBe(3);
      expect(module.checks?.()).toEqual([
        { name: 'bitcoin.BitcoinRegtest.index', status: 'degraded', reason: 'index not reached yet' },
        // The run of the address job found nothing to subscribe: the start is over.
        { name: 'bitcoin.BitcoinRegtest.subscriptions', status: 'ok', subscribed: 0, total: 0 },
      ]);
      // The health of the address job is counted from the open subscriptions only while there are some.
      expect(module.jobs[2].advancedAt?.()).toBeNull();
    } finally {
      await module.stop?.();
      await mock.close();
    }
    expect(listen.ended).toBe(true);
  });

  // CONTRIBUTING.md, hard rule on events, point 6: the interval is the safety net, and what it detects is logged.
  it.each([
    ['a request for an address', 2, 'btc_address_request', ADDRESS_WAKE_MISSED],
    ['a question for the lowest fee rate', 4, 'btc_relay_fee_request', RELAY_FEE_WAKE_MISSED],
  ] as const)(
    'logs %s whose notification never arrived, and never one that is late',
    async (_, index, channel, line) => {
      const wakes: { id: string }[] = [];
      const { value, triggered } = context(
        {
          SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
          SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://127.0.0.1:1',
        },
        index === 2 ? wakes : [],
        index === 4 ? wakes : [],
      );
      const listen = new FakeListenClient();
      // A clock and a timer the test moves: nothing here waits for real time.
      let at = 0;
      let planned: { callback: () => void; at: number } | undefined;
      const advance = (ms: number) => {
        at += ms;
        if (planned && planned.at <= at) {
          const { callback } = planned;
          planned = undefined;
          callback();
        }
      };
      const module = await bitcoinModule({
        connector: (await import('../../../src/sync/bitcoin/electrum-client')).socketConnector,
        electrumOptions: { requestTimeoutMs: 60_000, pingIntervalMs: 10_000, minBackoffMs: 1_000, maxBackoffMs: 1_000 },
        listenClient: () => listen,
        safetyNet: {
          now: () => at,
          timers: {
            setTimeout: (callback, ms) => (planned = { callback, at: at + ms }),
            clearTimeout: () => (planned = undefined),
          },
        },
      })(value);
      const job = module.jobs[index];
      /** A run of the job that finds these marks; without an Electrum connection it does no more than take them. */
      const run = async (...ids: string[]) => {
        wakes.push(...ids.map((id) => ({ id })));
        await job.run().catch(() => undefined);
        expect(wakes).toEqual([]);
      };
      const notify = (id: string, blockchain = 'BitcoinRegtest') =>
        listen.emit('notification', { channel, payload: `${blockchain}:${id}` });
      const missed = () => (value.log as MemoryLogger).entries.filter((entry) => entry.message === line);
      try {
        await module.start?.();
        await pollUntil(() => triggered.includes(job.name));
        // What was sent before the listener connected is caught up with by the run its connect starts.
        await run('1');
        advance(SWAP_WAKE_WAIT_MS);
        // Notified before the run, and a moment after it.
        notify('2');
        await run('2', '3');
        advance(SWAP_WAKE_WAIT_MS - 1);
        notify('3');
        advance(10 * SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([]);
        // One of two never arrives: the other one, and that of another blockchain, stand for it no more than time does.
        notify('5');
        notify('4', 'Bitcoin');
        await run('4', '5');
        expect(missed()).toEqual([]);
        advance(SWAP_WAKE_WAIT_MS);
        // The number alone: no account, no address.
        const defect = { level: 'warn', message: line, fields: { writes: 1 } };
        expect(missed()).toEqual([defect]);
        // Logged once; a run without marks finds no defect.
        await run();
        advance(10 * SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([defect]);
      } finally {
        await module.stop?.();
      }
    },
  );

  it('finds no marks while their table is missing, and passes every other failure on', async () => {
    const failing = (code: string) =>
      new BitcoinStore(
        {
          query: async () => {
            throw Object.assign(new Error('failed'), { code });
          },
        } as never,
        'BitcoinRegtest',
      );
    for (const take of ['takeAddressWakes', 'takeRelayFeeRequests'] as const) {
      await expect(failing('42P01')[take]()).resolves.toEqual([]);
      await expect(failing('42501')[take]()).rejects.toThrow('failed');
    }
  });

  it('refuses public endpoints on prd', async () => {
    const { value } = context({
      SYNC_BITCOIN_BLOCKCHAINS: 'Bitcoin',
      SYNC_BITCOIN_ELECTRUM_URL: 'tcp://8.8.8.8:50001',
    });
    value.config = { ...value.config, environment: 'prd' };
    await expect(bitcoinModule()(value)).rejects.toThrow("is not one of DFX's own servers");
  });

  it('names the jobs', () => {
    expect(bitcoinJobName('Bitcoin', 'fees')).toBe('bitcoin.Bitcoin.fees');
    expect(bitcoinJobName('Bitcoin', 'broadcast')).toBe('bitcoin.Bitcoin.broadcast');
  });

  it('listens with a pg client by default', async () => {
    const { value } = context({
      SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
      SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://127.0.0.1:1',
    });
    const module = await bitcoinModule()(value);
    expect(module.jobs.map((job) => job.name)).toContain('bitcoin.BitcoinRegtest.broadcast');
  });
});
