import { HttpException } from '@nestjs/common';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { LnurlHostList } from '../../../src/config/lnurl-hosts';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { LnurlLookupService } from '../../../src/lnurl/lnurl-lookup.service';
import { LnurlLookupStore } from '../../../src/lnurl/lnurl-lookup.store';
import {
  LNURL_LOOKUP_API_INSERT,
  LNURL_LOOKUP_CHANNEL,
  LNURL_LOOKUP_MAX_TARGET,
  LNURL_LOOKUP_SYNC_UPDATE,
  LnurlLookup1799400000000,
} from '../../../src/migrations/1799400000000-LnurlLookup';
import { LNURL_TARGET_MAX_LENGTH } from '../../../src/lnurl/lnurl-target';
import { lnurlModule } from '../../../src/sync/lnurl/lnurl-module';
import { LnurlSyncStore } from '../../../src/sync/lnurl/lnurl-store';
import { SyncMetrics } from '../../../src/sync/metrics';
import type { SyncContext } from '../../../src/sync/sync-app';
import {
  CALLBACK,
  LINK,
  NOW,
  SATS,
  dfxInvoice,
  encodeLnurl,
  ocpPayRequest,
  plainPayRequest,
} from '../../lnurl/lnurl.fixtures';
import { pollUntil } from '../../support/poll';
import { MemoryLogger } from '../support/fakes';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000b1';
const OTHER = '00000000-0000-4000-8000-0000000000b2';
const PRD = LnurlHostList.forEnvironment('prd', undefined);
const ON = { lnurl: true, openCryptoPay: true };

async function asRoleSource(role: string): Promise<DataSource> {
  const source = new DataSource({ type: 'postgres', url: testDatabaseUrl(), extra: { max: 1 } });
  await source.initialize();
  await source.query(`SET ROLE "${role}"`);
  return source;
}

async function tryAs(source: DataSource, role: string | null, sql: string, params: unknown[] = []): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    if (role) {
      await runner.query(`SET LOCAL ROLE "${role}"`);
    }
    await runner.query(sql, params);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('lnurl_lookup: table, grants, the store of the endpoints and of the sync service', () => {
  let owner: DataSource;
  let api: DataSource;
  let store: LnurlLookupStore;
  const sync = syncDatabase();
  let listener: Client;
  const notifications: { channel: string; payload: string | undefined }[] = [];

  beforeAll(async () => {
    owner = await freshSchema();
    for (const account of [ACCOUNT, OTHER]) {
      await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    }
    api = await asRoleSource(API_ROLE);
    store = new LnurlLookupStore(api);
    listener = new Client({ connectionString: testDatabaseUrl() });
    await listener.connect();
    listener.on('notification', (message) =>
      notifications.push({ channel: message.channel, payload: message.payload }),
    );
    await listener.query(`LISTEN ${LNURL_LOOKUP_CHANNEL}`);
  });

  afterAll(async () => {
    await listener?.end();
    await api?.destroy();
    await sync.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query('DELETE FROM lnurl_lookup');
    notifications.length = 0;
  });

  const insert = (status = 'pending', extra = '') =>
    owner.query(
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, status ${extra ? ', ' + extra.split('=')[0] : ''})
       VALUES ($1, 'lnurlPay', $2, $3 ${extra ? ', ' + extra.split('=')[1] : ''}) RETURNING id`,
      [ACCOUNT, LINK, status],
    );

  it('lets each side write only its own columns', async () => {
    const [{ id }] = await insert();
    const checks: [string, string, string][] = [
      [
        API_ROLE,
        `INSERT INTO lnurl_lookup (${LNURL_LOOKUP_API_INSERT.join(', ')}) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', NULL, 1, 2)`,
        'ok',
      ],
      [
        API_ROLE,
        `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, status) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 'invoice')`,
        'permission denied',
      ],
      [
        API_ROLE,
        `UPDATE lnurl_lookup SET status = 'failed', error_code = 'x', resolved_at = now() WHERE id = '${id}'`,
        'permission denied',
      ],
      [API_ROLE, `UPDATE lnurl_lookup SET target = 'https://b' WHERE id = '${id}'`, 'permission denied'],
      [API_ROLE, `DELETE FROM lnurl_lookup WHERE id = '${id}'`, 'permission denied'],
      [API_ROLE, 'SELECT * FROM lnurl_lookup', 'ok'],
      [
        SYNC_ROLE,
        `UPDATE lnurl_lookup SET ${LNURL_LOOKUP_SYNC_UPDATE.map((c) => `${c} = ${c}`).join(', ')} WHERE id = '${id}'`,
        'ok',
      ],
      [SYNC_ROLE, `UPDATE lnurl_lookup SET target = 'https://evil' WHERE id = '${id}'`, 'permission denied'],
      [SYNC_ROLE, `UPDATE lnurl_lookup SET amount_sats = 1 WHERE id = '${id}'`, 'permission denied'],
      [
        SYNC_ROLE,
        `INSERT INTO lnurl_lookup (wallet_account_id, kind, target) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a')`,
        'permission denied',
      ],
      [SYNC_ROLE, `DELETE FROM lnurl_lookup WHERE id = '${id}'`, 'ok'],
      [SYNC_ROLE, 'SELECT * FROM lnurl_lookup', 'ok'],
    ];
    for (const [role, sql, expected] of checks) {
      expect({ role, sql, result: await tryAs(owner, role, sql) }).toEqual({
        role,
        sql,
        result: expected === 'ok' ? 'ok' : expect.stringContaining(expected),
      });
    }
  });

  it('keeps a row whole: kind, status, time, code, offer, address and amounts', async () => {
    const bad = [
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target) VALUES ('${ACCOUNT}', 'lnurlWithdraw', 'https://a')`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target) VALUES ('${ACCOUNT}', 'lnurlPay', '')`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target) VALUES ('${ACCOUNT}', 'lnurlPay', repeat('a', 2049))`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, amount_sats) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 0)`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, seen_amount_sats) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', -1)`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target) VALUES ('${ACCOUNT}', 'lightningAddress', 'https://a')`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, address) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 'a@b.c')`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, status) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 'done')`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, status, error_code) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 'failed', 'x')`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, resolved_at) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', now())`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, status, resolved_at) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 'failed', now())`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, status, resolved_at) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 'invoice', now())`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, status, resolved_at, error_code, offer) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 'invoice', now(), 'x', '{}')`,
    ];
    for (const sql of bad) {
      expect({ sql, result: await tryAs(owner, null, sql) }).toEqual({
        sql,
        result: expect.stringMatching(/violates|invalid/),
      });
    }
    const good = [
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, address) VALUES ('${ACCOUNT}', 'lightningAddress', 'https://a', 'a@b.c')`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, status, resolved_at, error_code) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 'failed', now(), 'x')`,
      `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, status, resolved_at, offer) VALUES ('${ACCOUNT}', 'lnurlPay', 'https://a', 'amountRequired', now(), '{}')`,
    ];
    for (const sql of good) {
      expect(await tryAs(owner, null, sql)).toBe('ok');
    }
  });

  it('writes lookups up to the pending cap of the account, notifies the sync service and answers only the account', async () => {
    const lookup = { kind: 'lnurlPay' as const, target: LINK, address: null, amountSats: SATS, seenAmountSats: null };
    const first = await store.create(ACCOUNT, lookup, 2);
    expect(first).toMatchObject({
      status: 'pending',
      target: LINK,
      amountSats: SATS,
      seenAmountSats: null,
      offer: null,
    });
    expect(await store.create(ACCOUNT, lookup, 2)).toBeDefined();
    expect(await store.create(ACCOUNT, lookup, 2)).toBeUndefined();
    // Another account has its own cap.
    expect(await store.create(OTHER, lookup, 2)).toBeDefined();
    // No deadline of its own, and it ends with the test (test/support/poll.ts).
    await pollUntil(() => notifications.length >= 3, 10);
    expect(notifications.map((n) => n.channel)).toEqual([
      LNURL_LOOKUP_CHANNEL,
      LNURL_LOOKUP_CHANNEL,
      LNURL_LOOKUP_CHANNEL,
    ]);
    expect(notifications[0].payload).toBe(first?.id);
    expect(await store.lookup(ACCOUNT, first!.id)).toMatchObject({ id: first!.id });
    expect(await store.lookup(OTHER, first!.id)).toBeUndefined();
    // A resolved lookup no longer counts against the cap.
    await owner.query(
      `UPDATE lnurl_lookup SET status = 'failed', error_code = 'x', resolved_at = now() WHERE id = $1`,
      [first!.id],
    );
    expect(await store.create(ACCOUNT, lookup, 2)).toBeDefined();
  });

  it('refuses with 400 a scan whose stored target would be longer than the table holds, and writes it up to the limit', async () => {
    const service = new LnurlLookupService(store, PRD, ON);
    expect(LNURL_TARGET_MAX_LENGTH).toBe(LNURL_LOOKUP_MAX_TARGET);
    // The text fits the route (at most 2048 characters); its stored form, the percent-encoded URL, does not.
    const long = `${LINK}?x=${'ä'.repeat(700)}`;
    expect(new URL(long).toString().length).toBeGreaterThan(LNURL_LOOKUP_MAX_TARGET);
    const refused = (await service.create(ACCOUNT, { input: long }).catch((error: unknown) => error)) as HttpException;
    expect(refused).toBeInstanceOf(HttpException);
    expect([refused.getStatus(), (refused.getResponse() as { code?: string }).code]).toEqual([
      400,
      'DestinationUnrecognized',
    ]);
    expect(await owner.query('SELECT count(*)::int AS n FROM lnurl_lookup')).toEqual([{ n: 0 }]);
    // Exactly the limit is written: the check of the table and the one of the service agree.
    const fits = `${LINK}?x=${'a'.repeat(LNURL_LOOKUP_MAX_TARGET - LINK.length - 3)}`;
    expect(await service.create(ACCOUNT, { input: fits })).toMatchObject({ status: 'pending', target: fits });
    expect(await owner.query('SELECT length(target) AS n FROM lnurl_lookup')).toEqual([{ n: LNURL_LOOKUP_MAX_TARGET }]);
  });

  it('keeps the cap when many lookups of one account arrive at the same time', async () => {
    const lookup = { kind: 'lnurlPay' as const, target: LINK, address: null, amountSats: null, seenAmountSats: null };
    const sources = await Promise.all(Array.from({ length: 6 }, () => asRoleSource(API_ROLE)));
    try {
      const results = await Promise.all(
        sources.map((source) => new LnurlLookupStore(source).create(ACCOUNT, lookup, 3)),
      );
      expect(results.filter(Boolean)).toHaveLength(3);
    } finally {
      await Promise.all(sources.map((source) => source.destroy()));
    }
  });

  it('lets the sync service answer a pending lookup once, end overdue ones and purge old ones', async () => {
    const syncStore = new LnurlSyncStore(sync);
    const [{ id }] = await insert();
    const [{ id: old }] = await insert();
    await owner.query(`UPDATE lnurl_lookup SET requested_at = now() - interval '2 minutes' WHERE id = $1`, [old]);
    expect((await syncStore.pending(10, ON)).map((row) => row.id)).toEqual([old, id]);
    expect((await syncStore.pending(1, ON)).map((row) => row.id)).toEqual([old]);
    expect(await syncStore.expire(60_000)).toBe(1);
    expect(await syncStore.pending(10, ON)).toHaveLength(1);
    const offer = { kind: 'lnurlPay', minSendableMsat: 1000 } as never;
    expect(await syncStore.resolve(id, { status: 'amountRequired', offer })).toBe(true);
    // Once: the second answer changes nothing.
    expect(await syncStore.resolve(id, { status: 'failed', code: 'refused' })).toBe(false);
    const rows = await owner.query(
      'SELECT id, status, error_code, offer, resolved_at FROM lnurl_lookup ORDER BY requested_at',
    );
    expect(rows).toEqual([
      { id: old, status: 'failed', error_code: 'unreachable', offer: null, resolved_at: expect.any(Date) },
      { id, status: 'amountRequired', error_code: null, offer, resolved_at: expect.any(Date) },
    ]);
    const [{ id: failing }] = await insert();
    expect(await syncStore.resolve(failing, { status: 'failed', code: 'noLightning', offer })).toBe(true);
    expect(await syncStore.resolve(failing, { status: 'failed', code: 'refused' })).toBe(false);
    // A failure with an offer (the "not supported" state of a link without Lightning) keeps it for the app.
    expect(await owner.query('SELECT error_code, offer FROM lnurl_lookup WHERE id = $1', [failing])).toEqual([
      { error_code: 'noLightning', offer },
    ]);
    const [{ id: bare }] = await insert();
    expect(await syncStore.resolve(bare, { status: 'failed', code: 'refused' })).toBe(true);
    expect((await owner.query('SELECT offer FROM lnurl_lookup WHERE id = $1', [bare]))[0].offer).toBeNull();
    await owner.query(`UPDATE lnurl_lookup SET requested_at = now() - interval '25 hours' WHERE id = $1`, [old]);
    expect(await syncStore.purge(24 * 60 * 60 * 1000)).toBe(1);
    expect(await syncStore.purge(24 * 60 * 60 * 1000)).toBe(0);
  });

  it('gives a batch only lookups whose switch is on, also with a whole batch of the others ahead of them', async () => {
    const syncStore = new LnurlSyncStore(sync);
    const links = [LINK, `${LINK}?x=1`, 'https://api.dfx.swiss/v1/plp?r=1&a=2'];
    const others = [
      'https://api.dfx.swiss/v1/lnurlp/deposit1',
      'https://api.dfx.swiss/v1/lnurlp/deposit1?next=/v1/plp',
      'https://api.dfx.swiss/.well-known/lnurlp/bob',
    ];
    const at = (target: string, seconds: number) =>
      owner.query(
        `INSERT INTO lnurl_lookup (wallet_account_id, kind, target, requested_at)
         VALUES ($1, 'lnurlPay', $2, now() - make_interval(secs => $3))`,
        [ACCOUNT, target, seconds],
      );
    const targets = async (limit: number, openCryptoPay: boolean, lnurl: boolean) =>
      (await syncStore.pending(limit, { openCryptoPay, lnurl })).map((row) => row.target);
    for (const [off, on, openCryptoPay] of [
      [others, links, true],
      [links, others, false],
    ] as const) {
      await owner.query('DELETE FROM lnurl_lookup');
      for (let index = 0; index < 12; index++) {
        await at(off[index % off.length], 50 - index);
      }
      for (const [index, target] of on.entries()) {
        await at(target, 10 - index);
      }
      expect(await targets(10, openCryptoPay, !openCryptoPay)).toEqual(on);
      expect(await targets(1, openCryptoPay, !openCryptoPay)).toEqual([on[0]]);
      expect(await targets(100, true, true)).toHaveLength(15);
      expect(await targets(100, false, false)).toEqual([]);
    }
  });

  it('carries a scan from the endpoint through the sync job back to the endpoint', async () => {
    const service = new LnurlLookupService(store, PRD, ON, () => NOW);
    const created = await service.create(ACCOUNT, { input: `https://app.dfx.swiss/pl?lightning=${encodeLnurl(LINK)}` });
    expect(created).toMatchObject({ status: 'pending', kind: 'lnurlPay', target: LINK });
    const fetch = jest.fn(async (url: string) =>
      url.startsWith(CALLBACK) ? json({ pr: dfxInvoice() }) : json(ocpPayRequest()),
    );
    const context: SyncContext = {
      env: {},
      config: {
        environment: 'prd',
        databaseUrl: testDatabaseUrl(),
        health: { host: '127.0.0.1', port: 0 },
        staleAfterMs: 1,
      },
      db: sync,
      metrics: new SyncMetrics(),
      log: new MemoryLogger(),
      trigger: () => undefined,
    };
    const module = await lnurlModule({ switches: () => ON, fetch, now: () => NOW })(context);
    await module.jobs[0].run();
    const answered = await service.lookup(ACCOUNT, created.id);
    expect(answered).toMatchObject({
      status: 'invoice',
      errorCode: null,
      offer: {
        kind: 'openCryptoPay',
        fiat: { asset: 'CHF', amount: 4.5 },
        invoice: { bolt11: dfxInvoice(), amountSats: SATS },
      },
      resolvedAt: expect.any(String),
    });
  });

  it('ends a fixed amount that is no whole number of sats as malformedAnswer, and renews such a lookup', async () => {
    const service = new LnurlLookupService(store, PRD, ON, () => NOW);
    const created = await service.create(ACCOUNT, { input: LINK });
    // A plain pay request of the listed host with a fixed amount of 1500 msat, and its invoice of 1500 msat.
    const fetch = jest.fn(async (url: string) =>
      url.startsWith(CALLBACK)
        ? json({ pr: dfxInvoice({ hrp: 'lnbc15n' }) })
        : json(plainPayRequest({ minSendable: 1500, maxSendable: 1500 })),
    );
    const context: SyncContext = {
      env: {},
      config: {
        environment: 'prd',
        databaseUrl: testDatabaseUrl(),
        health: { host: '127.0.0.1', port: 0 },
        staleAfterMs: 1,
      },
      db: sync,
      metrics: new SyncMetrics(),
      log: new MemoryLogger(),
      trigger: () => undefined,
    };
    const module = await lnurlModule({ switches: () => ON, fetch, now: () => NOW })(context);
    await module.jobs[0].run();
    // The renewal stores a new lookup with no amount the user saw: nothing of 1.5 sats reaches the bigint column.
    const renewed = await service.renew(ACCOUNT, created.id);
    expect(renewed).toMatchObject({ status: 'pending', target: LINK, seenAmountSats: null });
    expect(await service.lookup(ACCOUNT, created.id)).toMatchObject({
      status: 'failed',
      errorCode: 'malformedAnswer',
      offer: null,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([LINK]);
  });

  it('migrates down and up again', async () => {
    const runner = owner.createQueryRunner();
    try {
      await new LnurlLookup1799400000000().down(runner);
      expect(await owner.query(`SELECT to_regclass('lnurl_lookup') AS t`)).toEqual([{ t: null }]);
      await new LnurlLookup1799400000000().up(runner);
      expect(await owner.query(`SELECT to_regclass('lnurl_lookup')::text AS t`)).toEqual([{ t: 'lnurl_lookup' }]);
    } finally {
      await runner.release();
    }
  });
});
