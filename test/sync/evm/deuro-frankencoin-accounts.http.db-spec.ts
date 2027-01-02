import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { WalletFamilies } from '../../../src/config/wallet-families';
import { WalletFeatures } from '../../../src/config/wallet-features';
import { WalletNetworks } from '../../../src/config/wallet-networks';
import { ContractStateStore } from '../../../src/deuro-frankencoin/contract-state.store';
import { checksumAddress } from '../../../src/evm/evm-address';
import { registerEvmAddress } from '../../../src/evm/evm-address-requests';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { LiveEventsHub } from '../../../src/live-events/live-events.hub';
import { RELOADS_PER_MINUTE } from '../../../src/migrations/1799555000000-DeuroFrankencoinReload';
import { DeuroFrankencoinShares1799579400000 } from '../../../src/migrations/1799579400000-DeuroFrankencoinShares';
import { Queryable, SyncDatabase } from '../../../src/sync/database';
import { AccountState, DeuroFrankencoinAccountsStore } from '../../../src/sync/evm/deuro-frankencoin-accounts-store';
import { ContractState, DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import { EvmHeadJob } from '../../../src/sync/evm/evm-head.job';
import { recordReorg } from '../../../src/sync/evm/deuro-frankencoin-reorgs';
import type { EvmBlock, EvmProvider } from '../../../src/sync/evm/evm-provider';
import { EvmStore } from '../../../src/sync/evm/evm-store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { TestAuthenticator } from '../../architecture/test-authenticator';
import { events, openSse } from '../../live-events/live-events.fixtures';
import { pollUntil } from '../../support/poll';
import { allFamiliesOn } from '../../wallet-families.fixtures';
import { featuresWith } from '../../wallet-features.fixtures';
import { networksWith } from '../../wallet-networks.fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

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

  /** Each test makes its own chain, state of the contracts and reorgs, and leaves none to the next one. */
  afterEach(async () => {
    await owner.query('TRUNCATE "frankencoin_state", "deuro_savings_state", "deuro_frankencoin_reorg"');
    for (const table of ['evm_block', 'evm_chain_head', 'evm_fee']) {
      await owner.query(`DELETE FROM "${table}" WHERE "network_id" = 'Ethereum'`);
    }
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

  /** Makes this the block of its height on the chain the head job knows. */
  async function checkpoint(height: number, { fork = 0, ageSeconds = 0 } = {}): Promise<EvmBlock> {
    const hash: Hex = `0x${`${fork + 1}${height}`.padStart(64, '0')}`;
    await owner.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Ethereum', $1, $2)
       ON CONFLICT ("network_id", "height") DO UPDATE SET "hash" = EXCLUDED."hash"`,
      [height, hash],
    );
    return { height, hash, time: new Date((Math.floor(Date.now() / 1000) - ageSeconds) * 1000) };
  }

  const position = { ticks: 1n, accruedInterest: 3n, claimableInterest: 0n, nonCompounding: false };
  const stateOf = (address: Hex, changes: Partial<AccountState> = {}): AccountState => ({
    address,
    fps: 100n,
    wfps: 5n,
    zchfAllowance: 0n,
    fpsAllowance: 0n,
    deuroAllowance: 0n,
    canRedeem: true,
    holdingDuration: 8_000_000n,
    savings: [{ version: 'v3', saved: 9n, ...position }],
    ...changes,
  });
  type Transactions = Pick<SyncDatabase, 'query' | 'transaction'>;
  const saveState = (address: Hex, block: EvmBlock, changes?: Partial<AccountState>, on: Transactions = db) =>
    new DeuroFrankencoinAccountsStore(on).save(block, [stateOf(address, changes)]);

  /** How a wallet-sync of before `1799579400000-DeuroFrankencoinShares` stores a state: it knows no balances. */
  const saveStateBefore = (address: Hex, { height, hash, time }: EvmBlock, on: Queryable = db) =>
    on.query(
      `INSERT INTO "deuro_frankencoin_account" ("address", "zchf_allowance", "fps_allowance", "deuro_allowance",
         "can_redeem", "holding_duration", "height", "block_hash", "block_time")
       VALUES ($1, 0, 0, 0, true, 8000000, $2, $3, $4)
       ON CONFLICT ("address") DO UPDATE SET "can_redeem" = EXCLUDED."can_redeem",
         "holding_duration" = EXCLUDED."holding_duration", "height" = EXCLUDED."height",
         "block_hash" = EXCLUDED."block_hash", "block_time" = EXCLUDED."block_time"
       WHERE "deuro_frankencoin_account"."height" <= EXCLUDED."height"`,
      [address, height, hash, time],
    );

  const answerOf = async (session: string) => {
    const { status, body } = await call('GET', `${BASE}/account`, session);
    expect(status).toBe(200);
    return body;
  };

  const changes = (text: string) => events(text).filter(({ event }) => event === 'changed');

  /** The stream of the account once the service listens to the database. */
  async function openStream(session: string) {
    await pollUntil(() => app.get(LiveEventsHub).listening);
    const stream = await openSse(`${baseUrl}/v1/wallet/events`, session);
    await stream.until((text) => events(text).some(({ event }) => event === 'ready'));
    return stream;
  }

  /** Stores the state of the contracts at the block the chain has at this height, or at one it gets for it. */
  async function saveContracts(height: number, state: Omit<ContractState, 'block'>): Promise<void> {
    await owner.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Ethereum', $1, $2) ON CONFLICT DO NOTHING`,
      [height, `0x${String(height).padStart(64, 'e')}`],
    );
    const [{ hash }] = await owner.query(
      `SELECT "hash" FROM "evm_block" WHERE "network_id" = 'Ethereum' AND "height" = $1`,
      [height],
    );
    expect(await store.save({ ...state, block: { height, hash, time: new Date() } })).toMatchObject({ height });
  }

  /**
   * How a wallet-sync of before `1799579400000-DeuroFrankencoinShares` stores the state of the contracts, in one
   * transaction: it looks no block up and does not say which one it read.
   */
  const saveRatesBefore = (ratePpm: number, height: number) =>
    db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO "frankencoin_state" ("id", "equity", "total_supply", "price", "height", "block_time")
         VALUES (1, 3000000000000000000000, 1000000000000000000, 9000000000000000000000, $1, now())
         ON CONFLICT ("id") DO UPDATE SET "equity" = EXCLUDED."equity", "total_supply" = EXCLUDED."total_supply",
           "price" = EXCLUDED."price", "height" = EXCLUDED."height", "block_time" = EXCLUDED."block_time"
         WHERE "frankencoin_state"."height" <= EXCLUDED."height"`,
        [height],
      );
      await tx.query(
        `INSERT INTO "deuro_savings_state" ("version", "current_rate_ppm", "next_rate_ppm", "next_change",
           "apply_change_fails", "current_ticks", "deuro_equity", "height", "block_time")
         SELECT v, $2::bigint, $2::bigint, 1700000000, false, 1, 1, $1, now() FROM unnest(ARRAY['v2', 'v3']) v
         ON CONFLICT ("version") DO UPDATE SET "current_rate_ppm" = EXCLUDED."current_rate_ppm",
           "next_rate_ppm" = EXCLUDED."next_rate_ppm", "height" = EXCLUDED."height",
           "block_time" = EXCLUDED."block_time"
         WHERE "deuro_savings_state"."height" <= EXCLUDED."height"`,
        [height, ratePpm],
      );
    });

  const saveRates = (currentRatePpm: bigint, height = 1) =>
    saveContracts(height, {
      frankencoin: { equity: 3_000n * 10n ** 18n, totalSupply: 10n ** 18n, price: 9_000n * 10n ** 18n },
      savings: (['v2', 'v3'] as const).map((version) => ({
        version,
        currentRatePpm,
        nextRatePpm: currentRatePpm,
        nextChange: 1_700_000_000n,
        currentTicks: 1n,
        applyChangeFails: false,
        deuroEquity: 1n,
      })),
    });

  it.each(KINDS)('a %s account hears of every change of its answer alone, and reads it then', async (kind) => {
    const { id, session } = await signUpAccount(kind);
    const other = await signUpAccount(KINDS.find((value) => value !== kind));
    const [address, otherAddress] = [randomAddress(), randomAddress()];
    await registerEvmAddress(owner, other.id, otherAddress);
    await saveRates(60_000n);
    const stream = await openStream(session);
    const otherStream = await openStream(other.session);
    const change = { event: 'changed', data: { kinds: ['deuroFrankencoin'] } };
    const known = { shares: { fps: '100', wfps: '5', redeemable: true }, state: { block: 101 } };
    const unknown = { savings: null as null, shares: null as null, state: null as null };
    const first = await checkpoint(101);
    const ratesAre = (ratePpm: number) => ({ savings: [{ rate: { ratePpm } }, { rate: { ratePpm } }] });
    try {
      let heard = 0;
      // Nothing but the write itself tells the stream: the test starts no job and no reload.
      for (const [write, answer] of [
        [() => registerEvmAddress(owner, id, address), { address: checksumAddress(address), state: null }],
        [() => saveState(address, first), known],
        [() => saveState(address, first, { fps: 60n }), { shares: { fps: '60' } }],
        [() => saveState(address, first, { fps: null }), { shares: { fps: null, redeemable: null } }],
        [() => saveState(address, first), known],
        [() => saveRates(70_000n), ratesAre(70_000)],
        [() => recordReorg(db, 100), unknown],
        // The same block came back, and the next read has the same values.
        [async () => saveState(address, await checkpoint(101)), known],
        [async () => saveStateBefore(address, await checkpoint(102)), unknown],
        [async () => saveState(address, await checkpoint(102)), { ...known, state: { block: 102 } }],
      ] as const) {
        await write();
        heard += 1;
        const text = await stream.until((text) => changes(text).length >= heard);
        expect(changes(text)).toEqual(Array.from({ length: heard }, () => change));
        expect(await answerOf(session)).toMatchObject(answer);
      }
      // The other account heard of the rates and of the reorg, which every open app does, and now of its own address.
      await saveState(otherAddress, first);
      await otherStream.until((text) => changes(text).length >= 3);
      expect(changes(otherStream.text())).toHaveLength(3);
      expect(changes(stream.text())).toHaveLength(heard);
    } finally {
      stream.close();
      otherStream.close();
    }
  });

  /** Every state the stored row of an address can be in, and what is answered of it. */
  describe('answers one row of one block, or that it is not known', () => {
    type Ask = Partial<AccountState> & { fork?: number; ageSeconds?: number };
    type Steps = {
      ask: (height: number, options?: Ask) => Promise<unknown>;
      askBefore: (height: number, options?: { fork?: number }) => Promise<unknown>;
      reorg: (forkHeight: number) => Promise<unknown>;
    };
    const NONE = { saved: '0', interest: '0', claimableInterest: '0', nonCompounding: false };
    const SAVED = [
      { version: 'v2', ...NONE },
      { version: 'v3', ...NONE, saved: '9', interest: '3' },
    ];
    const ALL = { fps: '100', wfps: '5', redeemable: true, redeemableFrom: null as null };
    const NO_FPS = { fps: null as null, wfps: '5', redeemable: null as null, redeemableFrom: null as null };
    const at = (block: number, stale = false) => ({ block, stale });
    const UNKNOWN = [null, null, null] as const;

    /** What is stored and how it came to be, then the savings, the shares and the state that are answered. */
    const STATES: [string, (steps: Steps) => Promise<unknown>, unknown, unknown, unknown][] = [
      ['never read', async () => undefined, null, null, null],
      [
        'read, without a position, FPS or WFPS',
        ({ ask }) => ask(101, { fps: 0n, wfps: 0n, savings: [] }),
        [
          { version: 'v2', ...NONE },
          { version: 'v3', ...NONE },
        ],
        // The contract says that an address without FPS can redeem; there is nothing to redeem.
        { fps: '0', wfps: '0', redeemable: false, redeemableFrom: null },
        at(101),
      ],
      ['read, with FPS that can be redeemed', ({ ask }) => ask(101), SAVED, ALL, at(101)],
      [
        'read, with FPS that can be redeemed later',
        ({ ask }) => ask(101, { canRedeem: false, holdingDuration: 7_000_000n }),
        SAVED,
        { ...ALL, redeemable: false, redeemableFrom: expect.any(String) },
        at(101),
      ],
      [
        'read, with FPS whose time has passed since',
        ({ ask }) => ask(101, { canRedeem: false, holdingDuration: 7_775_900n, ageSeconds: 200 }),
        SAVED,
        { ...ALL, redeemable: false },
        at(101, true),
      ],
      ['read more than 60 seconds ago', ({ ask }) => ask(101, { ageSeconds: 90 }), SAVED, ALL, at(101, true)],
      ['FPS did not answer', ({ ask }) => ask(101, { fps: null }), SAVED, NO_FPS, at(101)],
      ['WFPS did not answer', ({ ask }) => ask(101, { wfps: null }), SAVED, { ...ALL, wfps: null }, at(101)],
      ['neither answered', ({ ask }) => ask(101, { fps: null, wfps: null }), SAVED, { ...NO_FPS, wfps: null }, at(101)],
      [
        'FPS did not answer and had a balance at the block before',
        async ({ ask }) => {
          await ask(100);
          await ask(101, { fps: null });
        },
        SAVED,
        NO_FPS,
        at(101),
      ],
      [
        'all FPS and the position left since the block before, and the contract answers for an empty address',
        async ({ ask }) => {
          await ask(100);
          await ask(101, { fps: 0n, savings: [] });
        },
        [
          { version: 'v2', ...NONE },
          { version: 'v3', ...NONE },
        ],
        { ...ALL, fps: '0', redeemable: false },
        at(101),
      ],
      [
        'an older block came after a newer one',
        async ({ ask }) => {
          await ask(101);
          await ask(100, { fps: 1n });
        },
        SAVED,
        ALL,
        at(101),
      ],
      [
        'a reorg took the block back',
        async ({ ask, reorg }) => {
          await ask(101);
          await reorg(100);
        },
        ...UNKNOWN,
      ],
      [
        'FPS did not answer after an earlier balance, then a reorg took the block back',
        async ({ ask, reorg }) => {
          await ask(100);
          await ask(101, { fps: null });
          await reorg(100);
        },
        ...UNKNOWN,
      ],
      [
        'a reorg took a state older than 60 seconds back',
        async ({ ask, reorg }) => {
          await ask(101, { ageSeconds: 90 });
          await reorg(100);
        },
        ...UNKNOWN,
      ],
      [
        'a reorg of later blocks',
        async ({ ask, reorg }) => {
          await ask(101);
          await reorg(101);
        },
        SAVED,
        ALL,
        at(101),
      ],
      ...[100, 101, 102].map((height): (typeof STATES)[number] => [
        `a reorg, and read again at the other block ${height}`,
        async ({ ask, reorg }) => {
          await ask(101);
          await reorg(99);
          await ask(height, { fork: 1, fps: 60n });
        },
        SAVED,
        { ...ALL, fps: '60' },
        at(height),
      ]),
      [
        'a reorg, and FPS did not answer at the other block of the height',
        async ({ ask, reorg }) => {
          await ask(101);
          await reorg(100);
          await ask(101, { fork: 1, fps: null });
        },
        SAVED,
        NO_FPS,
        at(101),
      ],
      [
        'a reorg, and read again at the same block, which came back',
        async ({ ask, reorg }) => {
          await ask(101);
          await reorg(100);
          await ask(101);
        },
        SAVED,
        ALL,
        at(101),
      ],
      [
        'read after a reorg, and a later reorg of later blocks',
        async ({ ask, reorg }) => {
          await ask(101);
          await reorg(99);
          await ask(101, { fork: 1, fps: 60n });
          await reorg(101);
        },
        SAVED,
        { ...ALL, fps: '60' },
        at(101),
      ],
      [
        'below a reorg, and a later reorg that went deeper',
        async ({ ask, reorg }) => {
          await ask(101);
          await reorg(102);
          await reorg(100);
        },
        ...UNKNOWN,
      ],
      [
        'read after a reorg, and a later reorg that took it back as well',
        async ({ ask, reorg }) => {
          await ask(101);
          await reorg(100);
          await ask(102, { fork: 1 });
          await reorg(101);
        },
        ...UNKNOWN,
      ],
      ['stored by a wallet-sync of before alone', ({ askBefore }) => askBefore(101), ...UNKNOWN],
      [
        'written over by a wallet-sync of before at a later block',
        async ({ ask, askBefore }) => {
          await ask(100);
          await askBefore(101);
        },
        ...UNKNOWN,
      ],
      [
        'written over by a wallet-sync of before at the same block',
        async ({ ask, askBefore }) => {
          await ask(101);
          await askBefore(101);
        },
        SAVED,
        ALL,
        at(101),
      ],
      [
        'a reorg, and a wallet-sync of before read the other block of the height',
        async ({ ask, askBefore, reorg }) => {
          await ask(101);
          await reorg(100);
          await askBefore(101, { fork: 1 });
        },
        ...UNKNOWN,
      ],
      [
        'read again after a wallet-sync of before',
        async ({ ask, askBefore }) => {
          await askBefore(101);
          await ask(101);
        },
        SAVED,
        ALL,
        at(101),
      ],
    ];

    const stepsOf = (address: Hex): Steps => ({
      ask: async (height, { fork, ageSeconds, ...state } = {}) =>
        saveState(address, await checkpoint(height, { fork, ageSeconds }), state),
      askBefore: async (height, options) => saveStateBefore(address, await checkpoint(height, options)),
      reorg: (forkHeight) => recordReorg(db, forkHeight),
    });
    let accounts: { id: string; session: string }[] = [];

    beforeAll(async () => {
      accounts = [await signUpAccount('prf'), await signUpAccount('password')];
    }, 60_000);

    /** An address of both accounts, which give up the one they had. */
    async function newAddress(): Promise<Hex> {
      const ids = accounts.map(({ id }) => id);
      await owner.query(`DELETE FROM "evm_account_address" WHERE "wallet_account_id" = ANY($1::uuid[])`, [ids]);
      const address = randomAddress();
      for (const id of ids) {
        await registerEvmAddress(owner, id, address);
      }
      return address;
    }

    const like = (value: unknown): unknown => {
      if (value === null) {
        return null;
      }
      return Array.isArray(value) ? value.map(like) : expect.objectContaining(value as object);
    };

    it.each(STATES)('%s', async (_state, arrange, savings, shares, state) => {
      const address = await newAddress();
      await arrange(stepsOf(address));
      for (const { session } of accounts) {
        const answer = await answerOf(session);
        expect(answer).toEqual({
          address: checksumAddress(address),
          savings: like(savings),
          shares: shares && { ...(shares as object) },
          state: like(state),
        });
      }
    });

    it('stored before the migration of the balances, until it is read again', async () => {
      const migration = new DeuroFrankencoinShares1799579400000();
      const address = await newAddress();
      const runner = owner.createQueryRunner();
      try {
        await migration.down(runner);
        await stepsOf(address).ask(101);
      } finally {
        await migration.up(runner);
        await runner.release();
      }
      for (const { session } of accounts) {
        expect(await answerOf(session)).toMatchObject({ savings: null, shares: null, state: null });
      }
      await stepsOf(address).ask(101);
      for (const { session } of accounts) {
        expect(await answerOf(session)).toMatchObject({ savings: SAVED, shares: ALL, state: at(101) });
      }
    });

    it('is unknown, and the app hears it, while a reorg still takes the account data of all addresses back', async () => {
      const address = await newAddress();
      const orphan = await checkpoint(1101);
      await saveState(address, orphan);
      const head: EvmBlock = { height: 1101, hash: `0x${'c1'.repeat(32)}`, time: new Date() };
      const stream = await openStream(accounts[1].session);
      const holder = owner.createQueryRunner();
      await holder.startTransaction();
      let reorganised: Promise<void>;
      try {
        // The transaction that stores the new head cannot end.
        await holder.query('LOCK TABLE "evm_chain_head" IN EXCLUSIVE MODE');
        reorganised = new EvmStore(db).saveHead('Ethereum', 1n, head, { forkHeight: 1100, anchor: null });
        await stream.until((text) => changes(text).length > 0);
        for (const { session } of accounts) {
          expect(await answerOf(session)).toMatchObject({ savings: null, shares: null, state: null });
        }
        // Nothing of the replaced block is stored any more, nor of the new one before it is the head.
        expect([await saveState(address, orphan), await saveState(address, head)]).toEqual([null, null]);
      } finally {
        await holder.rollbackTransaction();
        await holder.release();
        stream.close();
      }
      await reorganised;
      expect(await answerOf(accounts[0].session)).toMatchObject({ state: null });
      await saveState(address, head);
      for (const { session } of accounts) {
        expect(await answerOf(session)).toMatchObject({ savings: SAVED, shares: ALL, state: at(1101) });
      }
    });

    /**
     * The app reads the account while a reorg and the next state of the contracts are stored: between the read of the
     * address and that of the rates.
     */
    it('has its positions and the rates of one chain, also when a reorg and the next rates come between both reads', async () => {
      const address = await newAddress();
      await checkpoint(1300);
      const ratesOf = (ratePpm: number) => ({ savings: [{ rate: { ratePpm } }, { rate: { ratePpm } }] });
      const { savingsRates } = ContractStateStore.prototype;
      const between = jest.spyOn(ContractStateStore.prototype, 'savingsRates');
      try {
        for (const [index, { session }] of accounts.entries()) {
          const orphan = await checkpoint(1301);
          await saveState(address, orphan);
          await saveRates(50_000n, 1301);
          const head: EvmBlock = { height: 1301, hash: `0x${`c${index + 3}`.repeat(32)}`, time: new Date() };
          between.mockImplementationOnce(async function (this: ContractStateStore) {
            await new EvmStore(db).saveHead('Ethereum', 1n, head, { forkHeight: 1300, anchor: null });
            await saveRates(60_000n, 1301);
            return savingsRates.call(this);
          });
          // All of it is from before the reorg; the event of the reorg has the app read again.
          expect(await answerOf(session)).toMatchObject({ ...ratesOf(50_000), shares: ALL, state: at(1301) });
          expect(await answerOf(session)).toMatchObject({ savings: null, shares: null, state: null });
          expect(await call('GET', `${BASE}/savings/rates`, session)).toMatchObject({
            status: 200,
            body: { rates: [{ ratePpm: 60_000 }, { ratePpm: 60_000 }] },
          });
          await saveState(address, head);
          expect(await answerOf(session)).toMatchObject({ ...ratesOf(60_000), shares: ALL, state: at(1301) });
        }
      } finally {
        between.mockRestore();
      }
    });

    const NOT_SYNCED = { status: 503, body: { code: 'ContractStateNotSynced' } };
    const ratesAre = async (expected: object) => {
      for (const { session } of accounts) {
        expect(await call('GET', `${BASE}/savings/rates`, session)).toMatchObject(expected);
      }
    };
    const quoteIs = async (expected: object) => {
      for (const { session } of accounts) {
        const path = `${BASE}/exchange/quote?route=zchfToFps&amount=${10n ** 18n}`;
        expect(await call('GET', path, session)).toMatchObject(expected);
      }
    };
    /** Both accounts were read at this block, and have this rate beside their positions. */
    const accountsHaveRate = async (ratePpm: number | null, block: number) => {
      const rate = ratePpm === null ? null : expect.objectContaining({ ratePpm });
      for (const { session } of accounts) {
        expect(await answerOf(session)).toMatchObject({ savings: [{ rate }, { rate }], shares: ALL, state: at(block) });
      }
    };
    const contractsAreUnknown = async (block: number) => {
      await ratesAre(NOT_SYNCED);
      await quoteIs(NOT_SYNCED);
      await accountsHaveRate(null, block);
    };
    const contractsHaveRate = async (ratePpm: number, block: number) => {
      await ratesAre({ status: 200, body: { rates: [{ ratePpm }, { ratePpm }] } });
      await quoteIs({ status: 200 });
      await accountsHaveRate(ratePpm, block);
    };
    const hears = (stream: Awaited<ReturnType<typeof openStream>>) => (count: number) =>
      stream.until(
        (text) => changes(text).filter(({ data }) => JSON.stringify(data).includes('deuroFrankencoin')).length >= count,
      );

    /**
     * A wallet-sync of before read the contracts before a reorg and ends its write after this version has finished that
     * reorg and read the accounts on the new chain. Nothing of it is answered until this version reads the contracts.
     */
    it.each([
      ['of the replaced block, whose height the new one has as well', 1401],
      ['of a block above the new head', 1402],
      ['of the last block both chains have', 1400],
    ])('has no rates of a wallet-sync of before that come after a finished reorg, %s', async (_case, height) => {
      const address = await newAddress();
      await checkpoint(1400);
      await saveState(address, await checkpoint(1401));
      await saveRates(50_000n, 1401);
      await contractsHaveRate(50_000, 1401);
      const head: EvmBlock = { height: 1401, hash: `0x${'d1'.repeat(32)}`, time: new Date() };
      await new EvmStore(db).saveHead('Ethereum', 1n, head, { forkHeight: 1400, anchor: null });
      expect(await owner.query(`SELECT "is_done" AS "done" FROM "deuro_frankencoin_reorg"`)).toEqual([{ done: true }]);
      await saveState(address, head);
      await contractsAreUnknown(1401);
      const stream = await openStream(accounts[1].session);
      const heard = hears(stream);
      try {
        await saveRatesBefore(50_000, height);
        expect(await owner.query(`SELECT "height"::integer FROM "frankencoin_state"`)).toEqual([{ height }]);
        await heard(1);
        await contractsAreUnknown(1401);
        await saveRates(70_000n, 1401);
        await heard(2);
        await contractsHaveRate(70_000, 1401);
      } finally {
        stream.close();
      }
    });

    it('loses the rates when a wallet-sync of before writes over them, and hears it, also without a reorg', async () => {
      await saveState(await newAddress(), await checkpoint(1401));
      await saveRates(50_000n, 1401);
      await contractsHaveRate(50_000, 1401);
      const stream = await openStream(accounts[1].session);
      const heard = hears(stream);
      try {
        // The same values of the same height: nothing but what is known of the block differs.
        await saveRatesBefore(50_000, 1401);
        await heard(1);
        await contractsAreUnknown(1401);
        await saveRates(50_000n, 1401);
        await heard(2);
        await contractsHaveRate(50_000, 1401);
      } finally {
        stream.close();
      }
    });

    /**
     * A wallet-sync of before stores the rates of the replaced block once more between both parts of a reorg: they are
     * answered at no time. The second part removes them, and no read of the contracts follows, as while the provider does
     * not answer.
     */
    it('has no rates from a reorg on until a valid state is stored, whatever is written between its parts', async () => {
      await saveState(await newAddress(), await checkpoint(1200));
      await checkpoint(1201);
      await saveRates(50_000n, 1201);
      const head: EvmBlock = { height: 1201, hash: `0x${'c2'.repeat(32)}`, time: new Date() };
      const stream = await openStream(accounts[0].session);
      const heard = hears(stream);
      let parts = 0;
      const between: SyncDatabase = Object.assign(Object.create(db), {
        transaction: async <T>(work: (tx: Queryable) => Promise<T>) => {
          if ((parts += 1) === 2) {
            await heard(1);
            await contractsAreUnknown(1200);
            await saveRatesBefore(60_000, 1201);
            await heard(2);
            expect(await owner.query(`SELECT "height" FROM "frankencoin_state"`)).toEqual([{ height: '1201' }]);
            await contractsAreUnknown(1200);
          }
          return db.transaction(work);
        },
      });
      try {
        await new EvmStore(between).saveHead('Ethereum', 1n, head, { forkHeight: 1200, anchor: null });
        await heard(3);
        await contractsAreUnknown(1200);
        // The state of the new chain is an answer again.
        await saveRates(70_000n, 1201);
        await heard(4);
        await contractsHaveRate(70_000, 1200);
      } finally {
        stream.close();
      }
    });

    /**
     * The state is of a block that a reorg replaced. The head job is told of the block after the other one, while the
     * node it asks for a height still answers what is stored. The state of the account is not read again in between.
     */
    it('read at a block that the parent of the next told block replaces, whatever a node answers for its height', async () => {
      const address = await newAddress();
      await checkpoint(1080);
      await checkpoint(1100);
      await stepsOf(address).ask(1101);
      await saveRates(50_000n, 1101);
      const withRate = (ratePpm: number, block: number) =>
        SAVED.map((position) => ({ ...position, rate: { ratePpm, state: { block } } }));
      for (const { session } of accounts) {
        const savings = withRate(50_000, 1101);
        expect(await answerOf(session)).toMatchObject({ savings, shares: ALL, state: at(1101) });
      }
      const other: EvmBlock = { height: 1101, hash: `0x${'b1'.repeat(32)}`, time: new Date() };
      const told: EvmBlock = { height: 1102, hash: `0x${'b2'.repeat(32)}`, parentHash: other.hash, time: new Date() };
      const storedAt = async (height: number): Promise<Hex | undefined> => {
        const rows = await owner.query(
          `SELECT "hash" FROM "evm_block" WHERE "network_id" = 'Ethereum' AND "height" = $1`,
          [height],
        );
        return rows[0]?.hash;
      };
      const replaced = await storedAt(1101);
      const provider: Partial<EvmProvider> = {
        header: async (height) => {
          const { hash, parentHash } = await provider.block(height);
          return { hash, parentHash };
        },
        block: async (height) => {
          if (height === 'latest') {
            return told;
          }
          const hash = await storedAt(height);
          return hash === undefined ? null : { height, hash, parentHash: `0x${'00'.repeat(32)}`, time: new Date() };
        },
        fees: async () => ({ baseFee: 1n, slow: 1n, normal: 1n, fast: 1n, height: told.height }),
        l1DataFee: async () => 0n,
      };
      const stream = await openStream(accounts[0].session);
      try {
        expect((await provider.block(1101)).hash).toBe(replaced);
        await new EvmHeadJob({
          network: EVM_NETWORKS.Ethereum,
          chainId: EVM_NETWORKS.Ethereum.simulatedChainId,
          provider: provider as EvmProvider,
          store: new EvmStore(db),
          confirmChain: async () => undefined,
          heads: {
            take: () => told,
            takeAsked: () => false,
            found: () => undefined,
            foundRequest: () => undefined,
            askAgain: () => undefined,
          },
          metrics: new SyncMetrics(),
          log: new MemoryLogger(),
        }).run();
        await stream.until((text) => changes(text).length > 0);
        expect([await storedAt(1080), await storedAt(1100), await storedAt(1101), await storedAt(1102)]).toEqual([
          expect.any(String),
          undefined,
          undefined,
          told.hash,
        ]);
        for (const { session } of accounts) {
          expect(await answerOf(session)).toEqual({
            address: checksumAddress(address),
            savings: null,
            shares: null,
            state: null,
          });
        }
        await saveState(address, told, { fps: 60n });
        for (const { session } of accounts) {
          const savings = SAVED.map((position) => ({ ...position, rate: null as null }));
          expect(await answerOf(session)).toMatchObject({ savings, shares: { ...ALL, fps: '60' }, state: at(1102) });
          expect(await call('GET', `${BASE}/savings/rates`, session)).toMatchObject({
            status: 503,
            body: { code: 'ContractStateNotSynced' },
          });
        }
        await saveRates(70_000n, 1102);
        for (const { session } of accounts) {
          expect(await answerOf(session)).toMatchObject({ savings: withRate(70_000, 1102), state: at(1102) });
        }
      } finally {
        stream.close();
      }
    });
  });

  it.each(KINDS)('a %s account without an EVM address gets nulls', async (kind) => {
    const nothing: object = { address: null, savings: null, shares: null, state: null };
    expect(await answerOf(await signUp(kind))).toEqual(nothing);
  });

  /**
   * An account registers an address that another account has already, while what is stored of that address changes. The
   * app of the account reads the route only when it hears an event.
   */
  describe('the registration of an address beside a write of its state', () => {
    type Write = (address: Hex, block: EvmBlock, on: Transactions) => Promise<unknown>;
    const unknown = { shares: null as null, state: null as null };
    const WRITES: [string, Write, object][] = [
      ['a state', (address, block, on) => saveState(address, block, { fps: 2n }, on), { shares: { fps: '2' } }],
      ['a state by a wallet-sync of before', (address, block, on) => saveStateBefore(address, block, on), unknown],
      ['a reorg', (_address, _block, on) => recordReorg(on, 199), unknown],
    ];
    const ORDERS = (['the registration', 'the write'] as const).flatMap((first) =>
      (['the registration', 'the write'] as const).map((committed) => [first, committed] as const),
    );

    /** Runs the work in a transaction up to its commit, which it leaves to the caller. */
    async function upToCommit(work: (tx: Queryable) => Promise<unknown>): Promise<() => Promise<void>> {
      let commit: () => void;
      const mayCommit = new Promise<void>((resolve) => (commit = resolve));
      let over: Promise<void>;
      await new Promise<void>((resolve, reject) => {
        over = db.transaction(async (tx) => {
          await work(tx);
          resolve();
          await mayCommit;
        });
        over.catch(reject);
      });
      return () => {
        commit();
        return over;
      };
    }

    describe.each(WRITES)('with %s', (_name, write, expected) => {
      it.each(ORDERS)('%s first, and %s committed first', async (first, committed) => {
        const { id, session } = await signUpAccount('prf');
        const earlier = await signUpAccount('password');
        const address = randomAddress();
        await registerEvmAddress(owner, earlier.id, address);
        await saveState(address, await checkpoint(200), { fps: 1n });
        const next = await checkpoint(201);
        const stream = await openStream(session);
        let heard = 0;
        /** What the app reads at its next event. */
        const readAtEvent = async () => {
          const text = await stream.until((text) => changes(text).length > heard);
          heard = changes(text).length;
          return answerOf(session);
        };
        try {
          const works = {
            'the registration': () => upToCommit((tx) => registerEvmAddress(tx, id, address)),
            'the write': () =>
              upToCommit((tx) => write(address, next, { query: tx.query, transaction: (work) => work(tx) })),
          };
          const second = first === 'the write' ? 'the registration' : 'the write';
          // Neither waits for the other: each is done while the transaction of the other one is open.
          const commits = { [first]: await works[first](), [second]: await works[second]() };
          await commits[committed]();
          if (committed === 'the registration') {
            expect(await readAtEvent()).toMatchObject({ shares: { fps: '1' }, state: { block: 200 } });
          }
          await commits[committed === 'the write' ? 'the registration' : 'the write']();
          expect(await readAtEvent()).toMatchObject({ address: checksumAddress(address), ...expected });
        } finally {
          stream.close();
        }
      });
    });

    it('is answered over HTTP while the transaction of the state is open', async () => {
      const { session } = await signUpAccount('password');
      const address = randomAddress();
      const block = await checkpoint(200);
      const commit = await upToCommit((tx) =>
        saveState(address, block, {}, { query: tx.query, transaction: (work) => work(tx) }),
      );
      try {
        expect((await call('PUT', '/v1/wallet/addresses', session, { chain: 'ethereum', address })).status).toBe(200);
        expect(await answerOf(session)).toMatchObject({ address: checksumAddress(address), state: null });
      } finally {
        await commit();
      }
      expect(await answerOf(session)).toMatchObject({ shares: { fps: '100' }, state: { block: 200 } });
    });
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
    await saveContracts(26_744_281, {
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
