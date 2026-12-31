import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { LNURL_LOCAL_ORIGINS_VARIABLE } from '../../../src/config/lnurl-hosts';
import { BITCOIN_METHOD_ID, HANDOVER_MARGIN_MS } from '../../../src/open-crypto-pay/open-crypto-pay';
import { LNURL_TIMEOUT_MS } from '../../../src/sync/lnurl/lnurl-client';
import { SyncMetrics } from '../../../src/sync/metrics';
import {
  OPEN_CRYPTO_PAY_JOBS,
  OPEN_CRYPTO_PAY_SYNC_LIMITS,
  OpenCryptoPayModuleDependencies,
  handoverRetryMs,
  openCryptoPayModule,
  openCryptoPayOn,
} from '../../../src/sync/open-crypto-pay/open-crypto-pay-module';
import type { SyncContext } from '../../../src/sync/sync-app';
import { p2wpkh } from '../../bitcoin-fixtures';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { CALLBACK, LINK, NOW, QUOTE_EXPIRATION, ocpPayRequest } from '../../lnurl/lnurl.fixtures';
import { PAYMENT, PROVIDER_ADDRESS, TXID, activation, offer } from '../../open-crypto-pay/open-crypto-pay.fixtures';
import { pollUntil } from '../../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../support/fakes';

const OUTGOING = '00000000-0000-4000-8000-00000000d009';
const RAW_HEX = '02000000deadbeef';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function setup(
  answer: (sql: string) => unknown[],
  deps: OpenCryptoPayModuleDependencies = {},
  config: Partial<SyncContext['config']> = {},
  env: SyncContext['env'] = {},
) {
  const db = new RecordingDb(answer);
  const log = new MemoryLogger();
  const triggered: string[] = [];
  const context: SyncContext = {
    env,
    config: {
      environment: 'prd',
      databaseUrl: 'postgres://x',
      health: { host: '127.0.0.1', port: 0 },
      staleAfterMs: 120000,
      ...config,
    },
    db: db as unknown as SyncContext['db'],
    metrics: new SyncMetrics(),
    log,
    trigger: (job) => triggered.push(job),
  };
  const module = async () => openCryptoPayModule({ enabled: () => true, now: () => NOW, ...deps })(context);
  const run = async (name: string) => (await module()).jobs.find((job) => job.name === name)?.run();
  return { db, log, triggered, module, run };
}

/** The answers of the database for one transaction to hand over. */
function handoverRows(row: Record<string, unknown> = {}) {
  const due = [
    { id: OUTGOING, txid: TXID, rawHex: RAW_HEX, attempts: 1, offer: offer(), previousSentAt: null, ...row },
  ];
  return (sql: string) => (sql.includes('WITH due') ? due.splice(0, 1) : []);
}

describe('the OpenCryptoPay module of the sync service', () => {
  it('has jobs only while openCryptoPay and a network that can pay a link are on, whatever evm says', async () => {
    const fetch = jest.fn();
    for (const evm of [true, false]) {
      for (const [openCryptoPay, spark, bitcoin, lightningNetwork, bitcoinNetwork, on] of [
        [true, true, true, true, true, true],
        [true, true, false, true, true, true],
        [true, false, true, true, true, true],
        [true, false, false, true, true, false],
        [true, true, true, false, false, false],
        [true, true, false, false, true, false],
        [false, true, true, true, true, false],
      ]) {
        const switches = {
          walletFamilies: { spark, bitcoin, evm },
          walletFeatures: { openCryptoPay },
          walletNetworks: { Lightning: lightningNetwork, Bitcoin: bitcoinNetwork },
        };
        await withSwitchesAsync('prd', switches, async () => {
          expect(openCryptoPayOn('prd')).toBe(on);
          const { module, db, log } = setup(() => [], { enabled: undefined, fetch });
          const { jobs, start, stop } = await module();
          expect(jobs.map((job) => job.name)).toEqual(on ? Object.values(OPEN_CRYPTO_PAY_JOBS) : []);
          expect([start === undefined, stop === undefined]).toEqual([!on, !on]);
          expect([db.calls, log.entries]).toEqual([[], []]);
        });
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  // `loc` with a test profile (WALLET_LOC_PROFILE): the switches of the profile, the networks of `loc`.
  it('takes a regtest address on loc, also with the profile dev, and a mainnet address everywhere else', async () => {
    const mainnet = PROVIDER_ADDRESS;
    const regtest = p2wpkh(4, REGTEST_PARAMS);
    await withSwitchesAsync('dev', { walletFeatures: { openCryptoPay: true } }, async () => {
      expect(openCryptoPayOn('dev', 'loc')).toBe(true);
      const local = 'http://localhost:3000';
      const pair = { [LNURL_LOCAL_ORIGINS_VARIABLE]: `${local}=http://dfx-api:3000` };
      for (const [environment, switches, origin, taken] of [
        ['loc', 'dev', local, regtest],
        ['dev', undefined, 'https://dev.api.dfx.swiss', mainnet],
        ['stg', undefined, 'https://stg.api.dfx.swiss', mainnet],
        ['prd', undefined, 'https://api.dfx.swiss', mainnet],
      ] as const) {
        const offered = offer({ callback: CALLBACK.replace('https://api.dfx.swiss', origin) });
        for (const address of [mainnet, regtest]) {
          const uri = `bitcoin:${address}?amount=0.00005742`;
          const { db, run } = setup(
            (sql) =>
              sql.includes('SELECT "id", "selected_method"')
                ? [{ id: OUTGOING, methodId: BITCOIN_METHOD_ID, offer: offered }]
                : [],
            { fetch: async () => json({ expiryDate: QUOTE_EXPIRATION, blockchain: 'Bitcoin', uri }) },
            { environment, switches },
            environment === 'loc' ? pair : {},
          );
          await run(OPEN_CRYPTO_PAY_JOBS.payments);
          expect([environment, address, db.calls[db.calls.length - 1].params]).toEqual([
            environment,
            address,
            address === taken
              ? [OUTGOING, BITCOIN_METHOD_ID, JSON.stringify(activation({ address })), null]
              : [OUTGOING, BITCOIN_METHOD_ID, null, 'malformedAnswer'],
          ]);
        }
      }
    });
  });

  it('reads the pending links, activates the chosen ways and writes each result', async () => {
    const urls: string[] = [];
    const fetch = jest.fn(async (url: string) => {
      urls.push(url);
      return url.startsWith(LINK)
        ? json(ocpPayRequest())
        : json({
            expiryDate: QUOTE_EXPIRATION,
            blockchain: 'Bitcoin',
            uri: `bitcoin:${PROVIDER_ADDRESS}?amount=0.00005742`,
          });
    });
    const { db, run } = setup(
      (sql) =>
        sql.includes('SELECT "id", "link"')
          ? [{ id: PAYMENT, link: LINK }]
          : sql.includes('SELECT "id", "selected_method"')
            ? [{ id: OUTGOING, methodId: BITCOIN_METHOD_ID, offer: offer() }]
            : [],
      { fetch },
    );
    await run(OPEN_CRYPTO_PAY_JOBS.payments);
    const { batch, timeoutMs } = OPEN_CRYPTO_PAY_SYNC_LIMITS;
    expect(db.calls.slice(0, 4).map((call) => call.params)).toEqual([
      [timeoutMs],
      [[BITCOIN_METHOD_ID], timeoutMs],
      [batch],
      [[BITCOIN_METHOD_ID], batch],
    ]);
    const written = db.calls.slice(4).map((call) => call.params);
    expect(written).toHaveLength(2);
    expect(written).toContainEqual([PAYMENT, JSON.stringify(offer())]);
    expect(written).toContainEqual([OUTGOING, BITCOIN_METHOD_ID, JSON.stringify(activation()), null]);
    expect(urls).toHaveLength(2);
  });

  it('writes why a link or a way cannot be paid, and nothing while the provider takes no request', async () => {
    const answer = (sql: string) =>
      sql.includes('SELECT "id", "link"')
        ? [{ id: PAYMENT, link: LINK }]
        : sql.includes('SELECT "id", "selected_method"')
          ? [{ id: OUTGOING, methodId: BITCOIN_METHOD_ID, offer: offer() }]
          : [];
    const paid = setup(answer, { fetch: async () => json({}, 409) });
    await paid.run(OPEN_CRYPTO_PAY_JOBS.payments);
    const written = paid.db.calls.slice(4).map((call) => call.params);
    expect(written).toHaveLength(2);
    expect(written).toContainEqual([PAYMENT, 'alreadyPaid']);
    expect(written).toContainEqual([OUTGOING, BITCOIN_METHOD_ID, null, 'alreadyPaid']);

    const busy = setup(answer, { fetch: async () => json({}, 429) });
    await busy.run(OPEN_CRYPTO_PAY_JOBS.payments);
    expect(busy.db.calls).toHaveLength(4);
  });

  it('hands a transaction over once and marks it broadcast by the provider', async () => {
    const urls: string[] = [];
    const { db, log, run } = setup(handoverRows(), {
      fetch: async (url) => {
        // The hand-over is recorded before the request goes out.
        expect(db.calls[0].sql).toContain('"handover_sent_at" = now()');
        urls.push(url);
        return json({ txId: TXID });
      },
    });
    await run(OPEN_CRYPTO_PAY_JOBS.handovers);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('/v1/lnurlp/tx/');
    expect(db.calls[0].params).toEqual([OPEN_CRYPTO_PAY_SYNC_LIMITS.leaseMs]);
    const last = db.calls[db.calls.length - 1];
    expect(last.sql).toContain(`"status" = 'broadcast'`);
    expect(last.params).toEqual([OUTGOING]);
    expect(log.entries).toEqual([]);
  });

  it('keeps a transaction whose answer never came queued, and hands it over again later', async () => {
    const { db, log, run } = setup(handoverRows({ attempts: 3 }), {
      fetch: async () => Promise.reject(new TypeError('fetch failed')),
    });
    await run(OPEN_CRYPTO_PAY_JOBS.handovers);
    const last = db.calls[db.calls.length - 1];
    expect(last.sql).not.toMatch(/SET "status"/);
    expect(last.params).toEqual([OUTGOING, 'LNURL request failed: unreachable', false, null, handoverRetryMs(3), 3]);
    expect(log.entries).toMatchObject([{ level: 'warn', fields: { txid: TXID, outcome: 'unknown' } }]);
    expect(JSON.stringify(log.entries)).not.toContain(RAW_HEX);
  });

  it('keeps the hand-over of a transaction the provider answered with 429, so its coins stay reserved', async () => {
    for (const previousSentAt of [null, new Date(NOW)]) {
      const { db, log, run } = setup(handoverRows({ previousSentAt }), { fetch: async () => json({}, 429) });
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      const { sql, params } = db.calls[db.calls.length - 1];
      expect(sql).not.toMatch(/SET "status"/);
      // False: `handover_sent_at` stays the time of this hand-over.
      expect([params[0], params[2]]).toEqual([OUTGOING, false]);
      expect(log.entries).toMatchObject([{ level: 'warn', fields: { outcome: 'unknown' } }]);
    }
  });

  it('ends every hand-over that began before it fails, and leaves no failure unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      const row = { id: OUTGOING, txid: TXID, rawHex: RAW_HEX, attempts: 1, offer: offer(), previousSentAt: null };
      const steps: string[] = [];
      let answer: (response: Response) => void = () => undefined;
      const slow = new Promise<Response>((resolve) => (answer = resolve));
      const { db, log, run } = setup(() => [], {
        // The first request fails at once, the second one is answered long after everything else failed.
        fetch: async (url) => (url.includes('hex=01') ? Promise.reject(new TypeError('fetch failed')) : slow),
      });
      const due = [
        { ...row, id: 'first', rawHex: '01' },
        { ...row, id: 'second', rawHex: '02' },
      ];
      jest.spyOn(db, 'query').mockImplementation(async (sql, params = []) => {
        if (!sql.includes('WITH due')) {
          steps.push(`write ${params[0]}`);
          if (params[0] === 'first') {
            throw new Error('write failed');
          }
          return [];
        }
        const next = due.shift();
        if (next) {
          return [next] as never[];
        }
        // The write of the first one failed long before the job waits for it.
        await pollUntil(() => steps.includes('write first'));
        await new Promise((resolve) => setImmediate(resolve));
        steps.push('claim fails');
        throw new Error('connection lost');
      });
      const job = run(OPEN_CRYPTO_PAY_JOBS.handovers).finally(() => steps.push('ended'));
      const failure = expect(job).rejects.toThrow('write failed');
      await pollUntil(() => steps.includes('claim fails'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(steps).toEqual(['write first', 'claim fails']);

      answer(json({ txId: TXID }));
      await failure;
      expect(steps).toEqual(['write first', 'claim fails', 'write second', 'ended']);
      // The job runner logs the one it gets; the other one is logged here.
      expect(log.entries.filter(({ level }) => level === 'error')).toMatchObject([
        { message: 'OpenCryptoPay hand-over failed', fields: { error: new Error('connection lost') } },
      ]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });

  it('restores the hand-over before when no connection was made', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    for (const previousSentAt of [null, new Date(NOW)]) {
      const { db, run } = setup(handoverRows({ previousSentAt }), { fetch: async () => Promise.reject(refused) });
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(db.calls[db.calls.length - 1].params.slice(2, 4)).toEqual([true, previousSentAt]);
    }
  });

  it('ends a transaction the provider refused on the first hand-over, and never one refused later', async () => {
    const fetch = async () => json({ message: 'Method Bitcoin is not offered' }, 400);
    const first = setup(handoverRows(), { fetch });
    await first.run(OPEN_CRYPTO_PAY_JOBS.handovers);
    const ended = first.db.calls[first.db.calls.length - 1];
    expect(ended.sql).toContain(`"status" = 'rejected'`);
    expect(ended.params).toEqual([OUTGOING, 'Method Bitcoin is not offered', 1]);

    const later = setup(handoverRows({ attempts: 2, previousSentAt: new Date(NOW) }), { fetch });
    await later.run(OPEN_CRYPTO_PAY_JOBS.handovers);
    expect(later.db.calls[later.db.calls.length - 1].sql).not.toMatch(/SET "status"/);
  });

  // On a database: open-crypto-pay-store.db-spec.ts, with two leases whose results arrive in reverse order.
  it('writes every outcome but an acceptance only while its hand-over is the last one', async () => {
    for (const [fetch, fenced] of [
      [async () => json({ txId: TXID }), false],
      [async () => json({ message: 'Invalid transaction hex' }, 400), true],
      [async () => json({ message: 'something new' }, 400), true],
      [async () => json({}, 429), true],
    ] as const) {
      const { db, run } = setup(handoverRows({ attempts: 7 }), { fetch });
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      const { sql, params } = db.calls[db.calls.length - 1];
      expect(/AND "attempts" = \$\d/.test(sql)).toBe(fenced);
      expect(params[params.length - 1] === 7).toBe(fenced);
    }
  });

  it('takes at most one batch of transactions in a run', async () => {
    const row = { id: OUTGOING, txid: TXID, rawHex: RAW_HEX, attempts: 1, offer: offer(), previousSentAt: null };
    const fetch = jest.fn(async () => json({ txId: TXID }));
    const { run } = setup((sql) => (sql.includes('WITH due') ? [row] : []), { fetch });
    await run(OPEN_CRYPTO_PAY_JOBS.handovers);
    expect(fetch).toHaveBeenCalledTimes(OPEN_CRYPTO_PAY_SYNC_LIMITS.batch);
  });

  it('waits longer after every hand-over without a known outcome, up to a minute', () => {
    expect([1, 2, 3, 4, 5, 50].map(handoverRetryMs)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    // The lease outlives a request, so no second instance takes the transaction while its answer is awaited.
    expect(OPEN_CRYPTO_PAY_SYNC_LIMITS.leaseMs).toBeGreaterThan(LNURL_TIMEOUT_MS);
    // A request that begins just before the last moment ends before the quote does.
    expect(HANDOVER_MARGIN_MS).toBeGreaterThanOrEqual(LNURL_TIMEOUT_MS);
  });

  it('removes old payments', async () => {
    const { db, run } = setup(() => []);
    await run(OPEN_CRYPTO_PAY_JOBS.purge);
    expect(db.calls.map((call) => call.params)).toEqual([[OPEN_CRYPTO_PAY_SYNC_LIMITS.keepMs]]);
  });

  it('wakes its jobs on the notifications of wallet-api', async () => {
    const listen = new FakeListenClient();
    const { module, triggered } = setup(() => [], {
      listenClient: () => listen,
      listenOptions: { minBackoffMs: 10, maxBackoffMs: 20 },
    });
    const { start, stop } = await module();
    await start?.();
    try {
      await pollUntil(() => listen.queries.length >= 2);
      expect([...listen.queries].sort()).toEqual(['LISTEN "btc_outgoing"', 'LISTEN "open_crypto_pay"']);
      triggered.length = 0;
      listen.emit('notification', { channel: 'open_crypto_pay', payload: PAYMENT });
      listen.emit('notification', { channel: 'btc_outgoing', payload: 'Bitcoin' });
      expect(triggered).toEqual([OPEN_CRYPTO_PAY_JOBS.payments, OPEN_CRYPTO_PAY_JOBS.handovers]);
    } finally {
      await stop?.();
    }
    expect(listen.ended).toBe(true);
  });
});
