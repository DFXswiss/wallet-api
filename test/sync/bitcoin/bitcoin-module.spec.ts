import * as addressKeyJobs from '../../../src/sync/bitcoin/address-keys';
import * as keySetJobs from '../../../src/sync/bitcoin/key-sets';
import { GENESIS_HASHES } from '../../../src/sync/bitcoin/bitcoin-config';
import { bitcoinJobName, bitcoinModule } from '../../../src/sync/bitcoin/bitcoin-module';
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

function context(env: Record<string, string>) {
  const triggered: string[] = [];
  /** The payments nobody tried to send yet. */
  const queued = ['row'];
  // One transaction connection: the broadcaster finds its due rows in it.
  const client = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FOR UPDATE SKIP LOCKED') && during.fails) {
        during.fails = false;
        throw new Error('the database is away');
      }
      if (sql.includes('UPDATE "btc_outgoing_transaction"') && queued.includes(params[0] as string)) {
        queued.splice(queued.indexOf(params[0] as string), 1);
        during.taken?.('queued');
      }
      if (sql.includes('DELETE FROM "key_release_work"')) {
        const done = params[2] as string[];
        releaseWork.splice(0, Infinity, ...releaseWork.filter((id) => !done.includes(id)));
        during.taken?.('releases');
      }
      return {
        rows: sql.includes('FOR UPDATE SKIP LOCKED')
          ? queued
              .slice(0, 1)
              .map((id) => ({ id, txid: 'ab'.repeat(32), rawHex: '00', status: 'queued', attempts: 0, ageMs: 1 }))
          : [],
      };
    }),
    release: jest.fn(),
  };
  /** The rows of `address_request_work`. */
  const requestWork: { id: string; at: Date }[] = [];
  /** The rows of `key_release_work`, all of one key. */
  const releaseWork: string[] = [];
  /** Where the address job began to look for newer requests, per run. */
  const cursors: (Date | null)[] = [];
  /** The marks of the address `marked` the jobs keys (`wallets_left`) and gaps (`gaps_left`) follow, by their column. */
  const marks = new Map<string, string>();
  /** The wallets the job gaps has to extend (`extend_at`), and whether it planned their time itself. */
  const due = new Map<string, boolean>();
  /** Runs when a job takes its work away, with what it took. */
  const during: { taken?: (what: string) => void; fails?: boolean } = {};
  const db = new SyncDatabase({
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      const read = /SELECT "address", "(\w+_left)" AS "mark"/.exec(sql)?.[1];
      if (read) {
        return { rows: marks.has(read) && params[1] === '' ? [{ address: 'marked', mark: marks.get(read) }] : [] };
      }
      const present = /SELECT "(\w+_left)"::text AS "id"/.exec(sql)?.[1];
      if (present) {
        return { rows: marks.has(present) ? [{ id: marks.get(present) }] : [] };
      }
      if (sql.includes('"extend_at"::text AS "mark"')) {
        const rows = [...due].map(([id, planned]) => ({ id, walletAccountId: 'account', mark: 'then', planned }));
        return { rows: rows.filter(({ id }) => id > (params[1] as string)) };
      }
      if (sql.includes('SET "extend_at" = NULL')) {
        due.delete(params[0] as string);
      }
      const taken = /SET "(\w+_left)" = NULL/.exec(sql)?.[1];
      if (taken && marks.get(taken) === params[2]) {
        marks.delete(taken);
        during.taken?.(taken);
      }
      if (sql.includes('"wallet_address_next"')) {
        return { rows: [{ last: null }] };
      }
      if (sql.includes('o."attempts" = 0')) {
        return { rows: queued.map((id) => ({ id })) };
      }
      if (sql.includes('SELECT "id", "first_requested_at"')) {
        return { rows: [...requestWork] };
      }
      if (sql.includes('array_agg("id"::text)')) {
        const first = params[1] === '00000000-0000-0000-0000-000000000000';
        return { rows: first && releaseWork.length > 0 ? [{ keyId: 'key', ids: [...releaseWork] }] : [] };
      }
      if (sql.includes('SELECT "id"::text AS "id" FROM "key_release_work"')) {
        return { rows: releaseWork.map((id) => ({ id })) };
      }
      if (sql.includes('DELETE FROM "address_request_work"')) {
        const done = params[1] as string[];
        requestWork.splice(0, Infinity, ...requestWork.filter(({ id }) => !done.includes(id)));
        during.taken?.('requests');
      }
      if (sql.includes('w."synced_at" < r."first_requested_at"')) {
        cursors.push(params[1] as Date | null);
      }
      return {
        rows: sql.includes('count(*)') ? [{ count: '0' }] : sql.includes('SELECT now()') ? [{ now: new Date() }] : [],
      };
    }),
    connect: jest.fn(async () => client),
    end: jest.fn(async () => undefined),
  });
  return {
    triggered,
    queued,
    requestWork,
    releaseWork,
    cursors,
    marks,
    due,
    during,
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
    const { value, triggered, queued, requestWork, releaseWork, cursors, marks, due, during } = context({
      SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
      SYNC_BITCOINREGTEST_ELECTRUM_URL: `tcp://127.0.0.1:${port}`,
      SYNC_BITCOIN_TIP_INTERVAL_SECONDS: '2',
    });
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
        ['bitcoin.BitcoinRegtest.keys', 60000],
        ['bitcoin.BitcoinRegtest.gaps', 60000],
        ['bitcoin.BitcoinRegtest.releases', 60000],
      ]);
      await module.start?.();
      // The listener uses the sync service's own database URL and wakes the broadcaster: once after it connected,
      // then on every notification for its blockchain.
      // The waits of this test have no deadline of their own and end with the test (test/support/poll.ts).
      await pollUntil(() => triggered.includes('bitcoin.BitcoinRegtest.broadcast'));
      expect(urls).toEqual(['postgres://x@y/z']);
      expect(listen.queries).toEqual([
        'LISTEN "btc_outgoing"',
        'LISTEN "btc_address_requested"',
        'LISTEN "btc_wallet_keys"',
        'LISTEN "btc_wallet_gaps"',
        'LISTEN "btc_key_releases"',
      ]);
      const wakes = (kind = 'broadcast') => triggered.filter((job) => job === `bitcoin.BitcoinRegtest.${kind}`).length;
      expect(wakes()).toBe(1);
      // The notification of a commit wakes the job that has its work, of its blockchain alone; nothing waits.
      for (const [channel, kind] of [
        ['btc_address_requested', 'addresses'],
        ['btc_wallet_keys', 'keys'],
        ['btc_wallet_gaps', 'gaps'],
        ['btc_key_releases', 'releases'],
      ]) {
        const before = wakes(kind);
        listen.emit('notification', { channel, payload: 'Bitcoin:work' });
        expect(wakes(kind)).toBe(before);
        listen.emit('notification', { channel, payload: 'BitcoinRegtest:work' });
        expect(wakes(kind)).toBe(before + 1);
      }
      // A queued payment: the notification of its row, and the one of wallet-api that names only the blockchain.
      for (const payload of ['Bitcoin', 'Bitcoin:row', '']) {
        listen.emit('notification', { channel: 'btc_outgoing', payload });
        expect(wakes()).toBe(1);
      }
      listen.emit('notification', { channel: 'btc_outgoing', payload: 'BitcoinRegtest:row' });
      listen.emit('notification', { channel: 'btc_outgoing', payload: 'BitcoinRegtest' });
      expect(wakes()).toBe(3);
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
      // The address job waits for its own connection.
      let addresses: unknown;
      await pollUntil(async () => {
        addresses = await module.jobs[2].run().catch((error: Error) => error);
        return !(addresses instanceof Error);
      });
      expect(addresses).toBeUndefined();
      expect(value.metrics.get('wallet_sync_bitcoin_failing_addresses', { blockchain: 'BitcoinRegtest' })).toBe(0);
      // The transaction of a request began an hour ago and ends only now, after that run, and its notification is lost:
      // the next run looks at the requests from there on, takes the work away and logs the lost event as a defect.
      const defects = () =>
        value.log.messages('warn').filter((message) => message.startsWith('work found without an event')).length;
      expect(defects()).toBe(0);
      const at = new Date(Date.now() - 60 * 60 * 1_000);
      requestWork.push({ id: 'late', at });
      cursors.length = 0;
      await module.jobs[2].run();
      expect(cursors).toEqual([new Date(at.getTime() - 1)]);
      expect(requestWork).toEqual([]);
      expect(defects()).toBe(1);
      // Nothing is left, so the next one goes on where the last run ended.
      await module.jobs[2].run();
      expect((cursors[1] as Date).getTime()).toBeGreaterThan(at.getTime());
      expect(defects()).toBe(1);
      // The broadcaster sends over the chain connection (this mock does not know the method: tried again later); its
      // batch of one is full, so it wakes itself for the rest.
      await expect(module.jobs[3].run()).resolves.toEqual({ lagSeconds: 0 });
      expect(wakes()).toBe(4);
      expect([queued, defects()]).toEqual([[], 1]);
      // The jobs of the public keys, of the gaps and of the bound keys need the database alone.
      await expect(module.jobs[4].run()).resolves.toBeUndefined();
      // A key set that fails leaves the wallet addresses their part of the run.
      const keySets = jest.spyOn(keySetJobs, 'syncKeySets').mockRejectedValueOnce(new Error('refused'));
      const addressKeys = jest.spyOn(addressKeyJobs, 'syncAddressKeys');
      await expect(module.jobs[4].run()).rejects.toThrow('refused');
      expect(addressKeys).toHaveBeenCalledTimes(1);
      keySets.mockRestore();
      addressKeys.mockRestore();
      await expect(module.jobs[5].run()).resolves.toBeUndefined();
      await expect(module.jobs[6].run()).resolves.toBeUndefined();
      // The event of some work is lost, and a notification of its channel comes while the job works on it: of the job's own
      // writes, or of a further request. The lost event is logged, and the notification announces the work it names.
      const work = {
        requests: [2, 'btc_address_requested', (id: string) => requestWork.push({ id, at: new Date() })],
        queued: [3, 'btc_outgoing', (id: string) => queued.push(id)],
        wallets_left: [4, 'btc_wallet_keys', (id: string) => marks.set('wallets_left', id)],
        gaps_left: [5, 'btc_wallet_gaps', (id: string) => marks.set('gaps_left', id)],
        releases: [6, 'btc_key_releases', (id: string) => releaseWork.push(id)],
      } as const;
      /** The defects each job logged: in the run with the lost event, the one after it, and for an event that came late. */
      const logged: Record<string, number[]> = {};
      value.log.entries.length = 0;
      for (const [what, [index, channel, leave]] of Object.entries(work)) {
        const count = async () => {
          await module.jobs[index].run();
          const found = value.log.entries.filter(({ fields }) => fields?.job === module.jobs[index].name);
          (logged[what] ??= []).push(found.length);
          expect(found.every(({ fields }) => fields?.found === 1)).toBe(true);
        };
        leave('lost');
        during.taken = (taken) => {
          expect(taken).toBe(what);
          during.taken = undefined;
          leave('meanwhile');
          listen.emit('notification', { channel, payload: 'BitcoinRegtest:meanwhile' });
        };
        await count();
        await count();
        expect([requestWork.length, queued.length, marks.size, releaseWork.length]).toEqual([0, 0, 0, 0]);
        // A notification still on its way when the job reads the work it announces arrives before the job judges it.
        leave('late');
        const query = listen.query.bind(listen);
        listen.query = async (sql) => {
          listen.query = query;
          listen.emit('notification', { channel, payload: 'BitcoinRegtest:late' });
          return query(sql);
        };
        await count();
        // Work the listener finds when it connects, and work of another id, lost in a run a notification woke.
        leave('present');
        listen.emit('error', new Error('connection reset'));
        const kind = ['', '', 'addresses', 'broadcast', 'keys', 'gaps', 'releases'][index];
        const connects = wakes(kind);
        await pollUntil(() => wakes(kind) > connects);
        await count();
        leave('lost too');
        listen.emit('notification', { channel, payload: 'BitcoinRegtest:another' });
        await count();
      }
      const expected = [1, 1, 1, 1, 2];
      expect(logged).toEqual({
        requests: expected,
        queued: expected,
        wallets_left: expected,
        gaps_left: expected,
        releases: expected,
      });
      // A run of the broadcaster that fails logs the lost event, and the next ones, each with room for one payment, do not
      // log the same again.
      value.log.entries.length = 0;
      queued.push('lost', 'lost as well');
      during.fails = true;
      await expect(module.jobs[3].run()).rejects.toThrow('the database is away');
      const broadcasterDefects = () =>
        value.log.entries.filter(({ message }) => message.startsWith('work found without')).map(({ fields }) => fields);
      expect(broadcasterDefects()).toEqual([{ job: 'bitcoin.BitcoinRegtest.broadcast', found: 2 }]);
      await module.jobs[3].run();
      await module.jobs[3].run();
      expect(queued).toEqual([]);
      expect(broadcasterDefects()).toHaveLength(1);
      // At the time a wallet was planned for, its row is no lost event; the one of a wallet that was added is.
      value.log.entries.length = 0;
      due.set('a-planned', true);
      await module.jobs[5].run();
      expect([defects(), due.size]).toEqual([0, 0]);
      due.set('a-planned', true).set('b-added', false);
      await module.jobs[5].run();
      expect([defects(), due.size]).toEqual([1, 0]);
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
