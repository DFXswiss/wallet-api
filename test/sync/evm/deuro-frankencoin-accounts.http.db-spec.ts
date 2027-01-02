import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { WalletFamilies } from '../../../src/config/wallet-families';
import { WalletFeatures } from '../../../src/config/wallet-features';
import { WalletNetworks } from '../../../src/config/wallet-networks';
import { registerEvmAddress } from '../../../src/evm/evm-address-requests';
import type { Hex } from '../../../src/evm/evm-hex';
import { LiveEventsHub } from '../../../src/live-events/live-events.hub';
import { RELOADS_PER_MINUTE } from '../../../src/migrations/1799555000000-DeuroFrankencoinReload';
import { SyncDatabase } from '../../../src/sync/database';
import { DeuroFrankencoinAccountsStore } from '../../../src/sync/evm/deuro-frankencoin-accounts-store';
import { DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import { TestAuthenticator } from '../../architecture/test-authenticator';
import { events, openSse } from '../../live-events/live-events.fixtures';
import { pollUntil } from '../../support/poll';
import { allFamiliesOn } from '../../wallet-families.fixtures';
import { featuresWith } from '../../wallet-features.fixtures';
import { networksWith } from '../../wallet-networks.fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';

/**
 * Feature dEUROFrankencoin over HTTP on Postgres, for an account whose seed is protected by the PRF of its passkey and
 * for one whose passkey has no PRF and whose seed a personal password protects (CONTRIBUTING.md, "Password accounts are
 * equal to PRF accounts"): each signs up over HTTP and uses its own session. AppModule with a software passkey, and the
 * switches of the test. No sync service runs: the test does its part with the store of the job.
 */

const ORIGIN = 'http://localhost:3000';
const BASE = '/v1/wallet/deuro-frankencoin';
const RELOAD = `${BASE}/reload`;
const KINDS = ['prf', 'password'] as const;
type Kind = (typeof KINDS)[number];
const randomAddress = (): Hex => `0x${randomBytes(20).toString('hex')}`;

describe('dEUROFrankencoin of a prf and of a password account (Postgres, HTTP)', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let store: DeuroFrankencoinStore;
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    owner = await freshSchema();
    db = syncDatabase();
    store = new DeuroFrankencoinStore(db);
    Object.assign(process.env, {
      ENVIRONMENT: 'loc',
      DATABASE_URL: testDatabaseUrl(),
      WALLET_SESSION_SECRET: 'deuro-frankencoin-accounts-test-secret-32',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: ORIGIN,
    });
    const { AppModule } = await import('../../../src/app.module');
    const { configureWalletApp } = await import('../../../src/app-setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      .overrideProvider(WalletFeatures)
      .useValue(featuresWith({ dEUROFrankencoin: true, liveUpdates: true }))
      .overrideProvider(WalletNetworks)
      .useValue(networksWith({ Ethereum: true }))
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', ORIGIN);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.close();
    await owner?.destroy();
  });

  async function call(method: string, path: string, session?: string, json?: unknown) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(session ? { authorization: `Bearer ${session}` } : {}),
        ...(json === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    return { status: response.status, body: (await response.json()) as any };
  }

  const signUp = async (kind: Kind): Promise<string> => (await signUpAccount(kind)).session;

  /** Signs an account up and gives its session. */
  async function signUpAccount(kind: Kind): Promise<{ id: string; session: string }> {
    const passkey = new TestAuthenticator('localhost', ORIGIN);
    const begin = await call('POST', '/v1/wallet/register/begin', undefined, {});
    const finish = await call('POST', '/v1/wallet/register/finish', undefined, {
      challengeId: begin.body.challengeId,
      response: passkey.register(begin.body.challenge),
      ...(kind === 'password' ? { seedProtection: kind } : {}),
    });
    expect(finish.status).toBe(200);
    const [{ protection }] = await owner.query(
      `SELECT "seed_protection" AS "protection" FROM "wallet_account" WHERE "id" = $1`,
      [finish.body.accountId],
    );
    expect(protection).toBe(kind);
    return { id: finish.body.accountId, session: finish.body.token };
  }

  /** What a run of the sync job does with the reloads. */
  const complete = async () => store.completeReloads(await store.pendingReloads());

  it.each(KINDS)('a %s account asks for a reload, follows it, and hears of its start and its end', async (kind) => {
    const session = await signUp(kind);
    const other = await signUp(KINDS.find((value) => value !== kind));
    // A stream says `ready` when it opens, also before the service listens to the database.
    await pollUntil(() => app.get(LiveEventsHub).listening);
    const [stream, otherStream] = [
      await openSse(`${baseUrl}/v1/wallet/events`, session),
      await openSse(`${baseUrl}/v1/wallet/events`, other),
    ];
    const changes = (text: string) => events(text).filter(({ event }) => event === 'changed');
    const heard = (reader: typeof stream, count: number) => reader.until((text) => changes(text).length >= count);
    const change = { event: 'changed', data: { kinds: ['deuroFrankencoin'] } };
    try {
      for (const reader of [stream, otherStream]) {
        expect(reader.status).toBe(200);
        await reader.until((text) => events(text).some(({ event }) => event === 'ready'));
      }
      const never = { requestedAt: null, doneAt: null };
      expect(await call('GET', RELOAD, session)).toEqual({ status: 200, body: never });

      const asked = await call('POST', RELOAD, session);
      expect(asked).toEqual({ status: 202, body: { requestedAt: expect.any(String), doneAt: null } });
      expect(changes(await heard(stream, 1))).toEqual([change]);
      expect(await call('GET', RELOAD, session)).toEqual({ status: 200, body: asked.body });
      expect(await call('GET', RELOAD, other)).toEqual({ status: 200, body: never });

      await complete();
      expect(changes(await heard(stream, 2))).toEqual([change, change]);
      const done = await call('GET', RELOAD, session);
      expect(done.body).toEqual({ requestedAt: asked.body.requestedAt, doneAt: expect.any(String) });

      // The other account heard of none of this: its first event is that of its own request.
      expect((await call('POST', RELOAD, other)).status).toBe(202);
      expect(changes(await heard(otherStream, 1))).toEqual([change]);
      expect(changes(stream.text())).toHaveLength(2);
    } finally {
      stream.close();
      otherStream.close();
    }
  });

  it.each(KINDS)('a %s account is refused after its ten reloads of a minute, and no other is', async (kind) => {
    const session = await signUp(kind);
    const other = await signUp(KINDS.find((value) => value !== kind));
    let last: Awaited<ReturnType<typeof call>>;
    for (let count = 0; count < RELOADS_PER_MINUTE; count += 1) {
      last = await call('POST', RELOAD, session);
      expect(last.status).toBe(202);
    }
    expect(await call('POST', RELOAD, session)).toMatchObject({
      status: 429,
      body: { code: 'ContractReloadRateLimited' },
    });
    // The refused request changed nothing, and the reload of the last accepted one is still followed and ended.
    expect(await call('GET', RELOAD, session)).toEqual({ status: 200, body: last.body });
    await complete();
    expect((await call('GET', RELOAD, session)).body).toEqual({ ...last.body, doneAt: expect.any(String) });
    expect((await call('POST', RELOAD, other)).status).toBe(202);
  });

  it.each(KINDS)('a %s account hears of a write of the state of its address, no other does', async (kind) => {
    const { id, session } = await signUpAccount(kind);
    const other = await signUpAccount(KINDS.find((value) => value !== kind));
    const [address, otherAddress] = [randomAddress(), randomAddress()];
    await registerEvmAddress(owner, id, address);
    await registerEvmAddress(owner, other.id, otherAddress);
    const states = new DeuroFrankencoinAccountsStore(db);
    const hash: Hex = `0x${'ab'.repeat(32)}`;
    // The block the head job knows; nothing is stored at another one.
    await owner.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Ethereum', 1, $1) ON CONFLICT DO NOTHING`,
      [hash],
    );
    const saveAt = (height: number, of: Hex, saved: bigint) => {
      const savings = { ticks: 1n, accruedInterest: 0n, claimableInterest: 0n, nonCompounding: false };
      return states.save({ height, hash, time: new Date() }, [
        {
          address: of,
          zchfAllowance: 0n,
          fpsAllowance: 0n,
          deuroAllowance: 0n,
          canRedeem: true,
          holdingDuration: 0n,
          savings: [{ version: 'v3', saved, ...savings }],
        },
      ]);
    };
    await pollUntil(() => app.get(LiveEventsHub).listening);
    const [stream, otherStream] = [
      await openSse(`${baseUrl}/v1/wallet/events`, session),
      await openSse(`${baseUrl}/v1/wallet/events`, other.session),
    ];
    const changes = (text: string) => events(text).filter(({ event }) => event === 'changed');
    const change = { event: 'changed', data: { kinds: ['deuroFrankencoin'] } };
    try {
      for (const reader of [stream, otherStream]) {
        await reader.until((text) => events(text).some(({ event }) => event === 'ready'));
      }
      // Nothing but the write itself tells the stream: the test starts no job and no reload.
      await saveAt(1, address, 5n);
      expect(changes(await stream.until((text) => changes(text).length >= 1))).toEqual([change]);
      // The first event of the other account is that of its own address.
      await saveAt(1, otherAddress, 0n);
      expect(changes(await otherStream.until((text) => changes(text).length >= 1))).toEqual([change]);
      expect(changes(stream.text())).toHaveLength(1);
    } finally {
      stream.close();
      otherStream.close();
    }
  });

  it.each(KINDS)('a %s account hears 503 while its own row is locked, and no other account waits', async (kind) => {
    const session = await signUp(kind);
    const other = await signUp(KINDS.find((value) => value !== kind));
    const asked = await call('POST', RELOAD, session);
    await db.transaction(async (tx) => {
      // The end of the reload has not committed, as when the sync service stalls.
      await tx.query('UPDATE "deuro_frankencoin_reload" SET "done_at" = now() WHERE "done_at" IS NULL');
      expect(await call('POST', RELOAD, session)).toMatchObject({
        status: 503,
        body: { code: 'ContractReloadBusy', retryAfter: 1 },
      });
      expect((await call('POST', RELOAD, other)).status).toBe(202);
      expect(await call('GET', RELOAD, session)).toEqual({ status: 200, body: asked.body });
    });
    expect((await call('POST', RELOAD, session)).status).toBe(202);
  });

  it('a prf and a password account get the same quote and the same rates', async () => {
    const savings = { currentRatePpm: 70_000n, nextRatePpm: 70_000n, nextChange: 1_700_000_000n, currentTicks: 1n };
    await store.save({
      block: { height: 26_744_281, time: new Date() },
      frankencoin: {
        equity: 3749470758246899516121859n,
        totalSupply: 8495386643587633223381n,
        price: 1324061251906770474102n,
      },
      savings: (['v2', 'v3'] as const).map((version) => ({
        version,
        ...savings,
        applyChangeFails: false,
        deuroEquity: 1n,
      })),
    });
    for (const kind of KINDS) {
      const session = await signUp(kind);
      const quote = await call('GET', `${BASE}/exchange/quote?route=zchfToFps&amount=${1000n * 10n ** 18n}`, session);
      expect([kind, quote.status, quote.body.quote?.expected]).toEqual([kind, 200, '752919581922014451']);
      const rates = await call('GET', `${BASE}/savings/rates`, session);
      const answered = rates.body.rates?.map((rate: { version: string; ratePpm: number }) => [
        rate.version,
        rate.ratePpm,
      ]);
      expect([kind, rates.status, answered]).toEqual([
        kind,
        200,
        [
          ['v2', 70_000],
          ['v3', 70_000],
        ],
      ]);
    }
  });
});
