import { WALLET_ENVIRONMENTS } from '../../../src/config/environment';
import { readWalletFamilies } from '../../../src/config/wallet-families';
import { readWalletFeatures } from '../../../src/config/wallet-features';
import { readWalletLookups } from '../../../src/config/wallet-lookups';
import { LnurlLookupRow } from '../../../src/lnurl/lnurl-lookup.store';
import { OPEN_CRYPTO_PAY_TARGET_PATTERN } from '../../../src/lnurl/lnurl-target';
import {
  LNURL_JOBS,
  LNURL_SYNC_LIMITS,
  lnurlLookupSwitches,
  lnurlModule,
  resolveLookup,
} from '../../../src/sync/lnurl/lnurl-module';
import { SyncMetrics } from '../../../src/sync/metrics';
import type { SyncContext } from '../../../src/sync/sync-app';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { CALLBACK, LINK, NOW, SATS, dfxInvoice, ocpPayRequest, plainPayRequest } from '../../lnurl/lnurl.fixtures';
import { pollUntil } from '../../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../support/fakes';

/** Both kinds of targets are resolved. */
const ON = { lnurl: true, openCryptoPay: true };

function context(db = new RecordingDb(), triggered: string[] = [], env: Record<string, string> = {}): SyncContext {
  return {
    env,
    config: {
      environment: 'prd',
      databaseUrl: 'postgres://x',
      health: { host: '127.0.0.1', port: 0 },
      staleAfterMs: 120000,
    },
    db: db as unknown as SyncContext['db'],
    metrics: new SyncMetrics(),
    log: new MemoryLogger(),
    trigger: (job) => triggered.push(job),
  };
}

function row(overrides: Partial<LnurlLookupRow> = {}): Record<string, unknown> {
  const lookup: LnurlLookupRow = {
    id: '00000000-0000-4000-8000-00000000c001',
    kind: 'lnurlPay',
    target: LINK,
    address: null,
    amountSats: null,
    seenAmountSats: null,
    status: 'pending',
    errorCode: null,
    offer: null,
    requestedAt: new Date(NOW),
    resolvedAt: null,
    ...overrides,
  };
  return {
    id: lookup.id,
    kind: lookup.kind,
    target: lookup.target,
    address: lookup.address,
    amount_sats: lookup.amountSats === null ? null : String(lookup.amountSats),
    seen_amount_sats: lookup.seenAmountSats === null ? null : String(lookup.seenAmountSats),
    status: lookup.status,
    error_code: lookup.errorCode,
    offer: lookup.offer,
    requested_at: lookup.requestedAt,
    resolved_at: lookup.resolvedAt,
  };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('the LNURL module of the sync service', () => {
  it('runs only while the spark family and the lookup lnurl or the feature openCryptoPay are on', async () => {
    for (const environment of WALLET_ENVIRONMENTS) {
      const { spark } = readWalletFamilies(environment);
      expect(lnurlLookupSwitches(environment)).toEqual({
        lnurl: spark && readWalletLookups(environment).lnurl,
        openCryptoPay: spark && readWalletFeatures(environment).openCryptoPay,
      });
    }
    for (const spark of [true, false]) {
      for (const lnurl of [true, false]) {
        for (const openCryptoPay of [true, false]) {
          const switches = { walletFamilies: { spark }, walletLookups: { lnurl }, walletFeatures: { openCryptoPay } };
          await withSwitchesAsync('prd', switches, async () => {
            expect(lnurlLookupSwitches('prd')).toEqual({
              lnurl: spark && lnurl,
              openCryptoPay: spark && openCryptoPay,
            });
            const module = await lnurlModule()(context());
            const on = spark && (lnurl || openCryptoPay);
            expect(module.jobs.map((job) => job.name)).toEqual(on ? [LNURL_JOBS.lookups, LNURL_JOBS.purge] : []);
            await module.stop?.();
          });
        }
      }
    }
  });

  // On a database: lnurl-lookup.db-spec.ts.
  it('requests nothing for lookups whose switch is off, also when a whole batch of them is ahead of the other kind', async () => {
    const deposit = 'https://api.dfx.swiss/v1/lnurlp/deposit1';
    const { batch } = LNURL_SYNC_LIMITS;
    const lookups = (target: string, count: number, from: number) =>
      Array.from({ length: count }, (_, index) => row({ id: `lookup-${from + index}`, target }));
    for (const [switches, off, on] of [
      [{ lnurl: false, openCryptoPay: true }, deposit, LINK],
      [{ lnurl: true, openCryptoPay: false }, LINK, deposit],
    ] as const) {
      const pending = [...lookups(off, batch, 0), ...lookups(on, 1, batch)];
      const resolved = pending[batch];
      // What the statement asks for: the switch of each target, then the limit.
      const db = new RecordingDb((sql, [limit, pattern, openCryptoPay, lnurl]) =>
        /AND CASE WHEN "target" ~ \$2 THEN \$3::boolean ELSE \$4::boolean END\s+ORDER BY .* LIMIT \$1/.test(sql)
          ? pending
              .filter(({ target }) => (new RegExp(pattern as string).test(target as string) ? openCryptoPay : lnurl))
              .slice(0, limit as number)
          : [{ id: 'x' }],
      );
      const urls: string[] = [];
      const fetch = jest.fn(async (url: string) => {
        urls.push(url);
        return json(plainPayRequest());
      });
      const module = await lnurlModule({ switches: () => switches, fetch, now: () => NOW })(context(db));
      await module.jobs[0].run();
      expect(urls).toEqual([resolved.target]);
      expect(db.calls.slice(2).map((call) => call.params[0])).toEqual([resolved.id]);
    }
  });

  it('expires, resolves the pending lookups at the listed host and writes each result; purges old rows', async () => {
    const pending = [row(), row({ id: '00000000-0000-4000-8000-00000000c002', amountSats: SATS })];
    const db = new RecordingDb((sql) => (sql.includes('ORDER BY') ? pending : [{ id: 'x' }]));
    const urls: string[] = [];
    const fetch = jest.fn(async (url: string) => {
      urls.push(url);
      return url.startsWith(CALLBACK) ? json({ pr: dfxInvoice() }) : json(ocpPayRequest());
    });
    const module = await lnurlModule({ switches: () => ON, fetch, now: () => NOW })(context(db));
    expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      ['lnurl.lookups', LNURL_SYNC_LIMITS.intervalMs],
      ['lnurl.purge', LNURL_SYNC_LIMITS.purgeIntervalMs],
    ]);
    await module.jobs[0].run();
    const statements = db.calls.map((call) => call.sql.replace(/\s+/g, ' ').trim().slice(0, 40));
    expect(statements).toEqual([
      expect.stringContaining('UPDATE "lnurl_lookup" SET "status" = \'fa'),
      expect.stringContaining('SELECT "id", "kind", "target"'),
      expect.stringContaining('UPDATE "lnurl_lookup" SET "status" = $2'),
      expect.stringContaining('UPDATE "lnurl_lookup" SET "status" = $2'),
    ]);
    expect(db.calls[0].params).toEqual([LNURL_SYNC_LIMITS.timeoutMs]);
    expect(db.calls[1].params).toEqual([LNURL_SYNC_LIMITS.batch, OPEN_CRYPTO_PAY_TARGET_PATTERN, true, true]);
    for (const call of db.calls.slice(2)) {
      expect(call.params.slice(1, 3)).toEqual(['invoice', null]);
      expect(JSON.parse(call.params[3] as string)).toMatchObject({
        kind: 'openCryptoPay',
        invoice: { amountSats: SATS },
      });
    }
    expect(urls.filter((url) => url === LINK)).toHaveLength(2);
    db.calls.length = 0;
    await module.jobs[1].run();
    expect(db.calls.map((call) => [call.sql.replace(/\s+/g, ' ').trim().slice(0, 26), call.params])).toEqual([
      ['DELETE FROM "lnurl_lookup"', [LNURL_SYNC_LIMITS.keepMs]],
    ]);
  });

  it('sends nothing to a host that is not on the list of the environment', async () => {
    const db = new RecordingDb((sql) =>
      sql.includes('ORDER BY') ? [row({ target: 'https://dev.api.dfx.swiss/v1/lnurlp/pl_1' })] : [{ id: 'x' }],
    );
    const fetch = jest.fn();
    const module = await lnurlModule({ switches: () => ON, fetch, now: () => NOW })(context(db));
    await module.jobs[0].run();
    expect(fetch).not.toHaveBeenCalled();
    expect(db.calls[2].params.slice(1, 4)).toEqual(['failed', 'hostNotAllowed', null]);
  });

  it('connects a local link to its mapped origin on loc only', async () => {
    const local = 'http://localhost:3000/v1/lnurlp/pl_1';
    const db = new RecordingDb((sql) => (sql.includes('ORDER BY') ? [row({ target: local })] : [{ id: 'x' }]));
    const urls: string[] = [];
    const fetch = jest.fn(async (url: string) => {
      urls.push(url);
      return json(plainPayRequest({ callback: 'http://localhost:3000/v1/lnurlp/cb/pl_1' }));
    });
    const loc = { ...context(db, [], { LNURL_LOCAL_ORIGINS: 'http://localhost:3000=http://api:3000' }) };
    loc.config = { ...loc.config, environment: 'loc' };
    const module = await lnurlModule({ switches: () => ON, fetch, now: () => NOW })(loc);
    await module.jobs[0].run();
    expect(urls).toEqual(['http://api:3000/v1/lnurlp/pl_1']);
    expect(db.calls[2].params[1]).toBe('amountRequired');
    // The variable stops the start of any other environment.
    expect(() =>
      lnurlModule({ switches: () => ON })(context(db, [], { LNURL_LOCAL_ORIGINS: 'http://a=http://b' })),
    ).toThrow('LNURL_LOCAL_ORIGINS is accepted only on loc');
  });

  it('wakes the lookup job on the notification of wallet-api', async () => {
    const listen = new FakeListenClient();
    const triggered: string[] = [];
    const module = await lnurlModule({
      switches: () => ON,
      listenClient: () => listen,
      listenOptions: { minBackoffMs: 10, maxBackoffMs: 20 },
    })(context(new RecordingDb(), triggered));
    await module.start?.();
    let stopped = false;
    try {
      // No deadline of its own, and it ends with the test (test/support/poll.ts).
      // The run after the connect: from then on the listener hands notifications over.
      await pollUntil(() => triggered.length >= 1);
      expect(listen.queries).toEqual(['LISTEN "lnurl_lookup"']);
      triggered.length = 0;
      listen.emit('notification', { channel: 'lnurl_lookup', payload: 'id' });
      expect(triggered).toEqual([LNURL_JOBS.lookups]);
      stopped = true;
      await module.stop?.();
      expect(listen.ended).toBe(true);
    } finally {
      // Also when a wait ended with the test: the module stops its listener.
      if (!stopped) {
        await module.stop?.();
      }
    }
  });

  it('hands the resolver the target, the amounts and the clock of the row', async () => {
    const getJson = jest.fn(async (url: URL) =>
      url.toString().startsWith(CALLBACK) ? { pr: dfxInvoice() } : plainPayRequest(),
    );
    const lookup = {
      ...(row() as never as LnurlLookupRow),
      kind: 'lightningAddress' as const,
      target: 'https://api.dfx.swiss/.well-known/lnurlp/bob',
      address: 'bob@api.dfx.swiss',
      amountSats: SATS,
      seenAmountSats: SATS,
      requestedAt: new Date(NOW),
    };
    const result = await resolveLookup(getJson, lookup, NOW);
    expect(result).toMatchObject({
      status: 'invoice',
      offer: { kind: 'lightningAddress', address: 'bob@api.dfx.swiss', invoice: { amountSats: SATS } },
    });
    expect(getJson.mock.calls.map(([url]) => url.toString())).toEqual([
      lookup.target,
      `${CALLBACK}?amount=${SATS * 1000}`,
    ]);
    // Without amounts and address, a range answers amountRequired; a fixed amount the user saw differently changes.
    const plain = { ...lookup, kind: 'lnurlPay' as const, address: null, amountSats: null, seenAmountSats: null };
    expect((await resolveLookup(getJson, plain, NOW)).status).toBe('amountRequired');
    const fixed = jest.fn(async () => ocpPayRequest());
    expect(await resolveLookup(fixed, { ...plain, seenAmountSats: SATS + 1 }, NOW)).toMatchObject({
      status: 'failed',
      code: 'amountChanged',
    });
    expect(await resolveLookup(fixed, { ...plain, seenPaymentId: 'plp_other' }, NOW)).toMatchObject({
      status: 'failed',
      code: 'expired',
    });
  });
});
