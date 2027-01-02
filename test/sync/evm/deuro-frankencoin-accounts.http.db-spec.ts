import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { WalletFamilies } from '../../../src/config/wallet-families';
import { WalletFeatures } from '../../../src/config/wallet-features';
import { WalletNetworks } from '../../../src/config/wallet-networks';
import { checksumAddress } from '../../../src/evm/evm-address';
import { registerEvmAddress } from '../../../src/evm/evm-address-requests';
import type { Hex } from '../../../src/evm/evm-hex';
import { LiveEventsHub } from '../../../src/live-events/live-events.hub';
import { RELOADS_PER_MINUTE } from '../../../src/migrations/1799555000000-DeuroFrankencoinReload';
import { DeuroFrankencoinReorgEvents1799578800000 } from '../../../src/migrations/1799578800000-DeuroFrankencoinReorgEvents';
import { DeuroFrankencoinShares1799579400000 } from '../../../src/migrations/1799579400000-DeuroFrankencoinShares';
import { SyncDatabase } from '../../../src/sync/database';
import { DeuroFrankencoinAccountsStore } from '../../../src/sync/evm/deuro-frankencoin-accounts-store';
import { DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import { EvmAccountStore, type EvmSnapshot } from '../../../src/sync/evm/evm-account-store';
import { rollBackAccounts } from '../../../src/sync/evm/evm-ledger-store';
import type { EvmBlock } from '../../../src/sync/evm/evm-provider';
import { TestAuthenticator } from '../../architecture/test-authenticator';
import { events, openSse } from '../../live-events/live-events.fixtures';
import { pollUntil } from '../../support/poll';
import { allFamiliesOn } from '../../wallet-families.fixtures';
import { featuresWith } from '../../wallet-features.fixtures';
import { networksWith } from '../../wallet-networks.fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { saveReadBefore } from './support/accounts.fixtures';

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
    const time = new Date(Math.floor(Date.now() / 1000) * 1000);
    const saveAt = (height: number, of: Hex, saved: bigint) => {
      const savings = { ticks: 1n, accruedInterest: 0n, claimableInterest: 0n, nonCompounding: false };
      return states.save({ height, hash, time }, [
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

      // A reorg takes the state back, and the next read has the same values: the app hears of both and reads again. The
      // second time with the plain writes of a wallet-sync of before, which sends nothing itself.
      const block = async () => (await call('GET', `${BASE}/account`, session)).body.state.block;
      expect(await block()).toBe(1);
      const heightOf = (height: number) =>
        owner.query(`UPDATE "deuro_frankencoin_account" SET "height" = $2 WHERE "address" = $1`, [address, height]);
      let heard = 1;
      for (const [write, answered] of [
        [() => rollBackAccounts(db, 'Ethereum', 0), null],
        [() => saveAt(1, address, 5n), 1],
        [() => heightOf(0), null],
        [() => heightOf(1), 1],
      ] as const) {
        await write();
        heard += 1;
        const text = await stream.until((text) => changes(text).length >= heard);
        expect(changes(text)).toEqual(Array.from({ length: heard }, () => change));
        expect(await block()).toBe(answered);
      }
    } finally {
      stream.close();
      otherStream.close();
    }
  });

  it.each(KINDS)('a %s account reads its own savings and shares, from nothing stored to a reorg', async (kind) => {
    const { id, session } = await signUpAccount(kind);
    const other = await signUp(KINDS.find((value) => value !== kind));
    const read = async (token: string) => {
      const { status, body } = await call('GET', `${BASE}/account`, token);
      expect(status).toBe(200);
      return body;
    };
    const nothing = { savings: null as null, shares: null as null, state: null as null };
    expect(await read(session)).toEqual({ address: null, ...nothing });
    const address = randomAddress();
    await registerEvmAddress(owner, id, address);
    expect(await read(session)).toEqual({ address: checksumAddress(address), ...nothing });

    const block = {
      height: 2,
      hash: `0x${'cd'.repeat(32)}` as Hex,
      time: new Date(Math.floor(Date.now() / 1000) * 1000),
    };
    await owner.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Ethereum', 2, $1) ON CONFLICT DO NOTHING`,
      [block.hash],
    );
    const position = { saved: 100n, ticks: 7n, accruedInterest: 3n, claimableInterest: 0n, nonCompounding: false };
    const saveAt = (at: typeof block, canRedeem: boolean, holdingDuration: bigint) =>
      new DeuroFrankencoinAccountsStore(db).save(at, [
        {
          address,
          zchfAllowance: 0n,
          fpsAllowance: 0n,
          deuroAllowance: 0n,
          canRedeem,
          holdingDuration,
          savings: [
            { version: 'v2', ...position },
            { version: 'v3', ...position, saved: 2n ** 191n, claimableInterest: 5n, nonCompounding: true },
          ],
        },
      ]);
    await saveAt(block, true, 8_000_000n);
    // The balances were not read yet: that is no balance of zero.
    expect(await read(session)).toMatchObject({
      savings: [
        { version: 'v2', saved: '100', interest: '3', claimableInterest: '0', nonCompounding: false },
        { version: 'v3', saved: String(2n ** 191n), interest: '3', claimableInterest: '5', nonCompounding: true },
      ],
      shares: { fps: null, wfps: null, balancesReadAt: null, redeemable: null, redeemableFrom: null },
      state: { block: 2, readAt: block.time.toISOString(), stale: false },
    });

    await owner.query(
      `INSERT INTO "evm_address" ("network_id", "address", "synced_height", "synced_at")
       VALUES ('Ethereum', $1, 2, now())`,
      [address],
    );
    await owner.query(
      `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height")
       VALUES ('Ethereum', $1, 'Ethereum:FPS', 100, 2), ('Ethereum', $1, 'Ethereum:ETH', 1, 2)`,
      [address],
    );
    // WFPS has no row: it was not read, which is no balance of zero.
    const some = { fps: '100', wfps: null as null, balancesCurrent: false, redeemable: true };
    expect((await read(session)).shares).toMatchObject(some);
    await owner.query(
      `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height")
       VALUES ('Ethereum', $1, 'Ethereum:WFPS', 0, 2)`,
      [address],
    );
    expect((await read(session)).shares).toEqual({
      fps: '100',
      wfps: '0',
      balancesReadAt: expect.any(String),
      balancesCurrent: true,
      redeemable: true,
      redeemableFrom: null,
    });

    // The balances were read at a later block. The transfers do not say yet what happened, and the contract was not asked
    // since: the FPS may have just come in, and what it said of the block before is not said of them.
    const set = (table: string, change: string) =>
      owner.query(`UPDATE "${table}" SET ${change} WHERE "address" = $1`, [address]);
    /** A read writes the balances, and then what it says of the address. */
    const setRead = async (change: string) => {
      await set('evm_balance', change);
      await set('evm_address', '"synced_height" = 3');
    };
    const shares = async () => (await read(session)).shares;
    const unknown = { redeemable: null as null, redeemableFrom: null as null };
    await setRead(`"height" = 3, "amount" = CASE "asset_id" WHEN 'Ethereum:FPS' THEN 150 ELSE "amount" END`);
    expect(await shares()).toMatchObject({ fps: '150', balancesCurrent: true, ...unknown });

    // The contract was asked at that block: its answer counts as it is.
    const next = { height: 3, hash: `0x${'ce'.repeat(32)}` as Hex, time: new Date(block.time.getTime() + 1_000) };
    await owner.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Ethereum', 3, $1) ON CONFLICT DO NOTHING`,
      [next.hash],
    );
    await saveAt(next, false, 7_000_000n);
    const answered = {
      fps: '150',
      balancesCurrent: true,
      redeemable: false,
      redeemableFrom: new Date(next.time.getTime() + 776_000_000).toISOString(),
    };
    expect(await shares()).toMatchObject(answered);

    for (const [change, back, kept] of [
      // The contract of FPS did not answer at the last read: the balance is that of the read before.
      [
        () => setRead(`"height" = CASE "asset_id" WHEN 'Ethereum:FPS' THEN 2 ELSE 3 END`),
        () => setRead('"height" = 3'),
        { fps: '150', wfps: '0' },
      ],
      // A reorg took the block of the balances back; a new chain of that height says nothing of them until they are read.
      [
        async () => {
          await set('evm_address', '"synced_height" = 2');
          await set('evm_address', '"synced_height" = 3');
        },
        () => setRead('"height" = 3'),
        { fps: null, wfps: null },
      ],
    ] as const) {
      await change();
      expect(await shares()).toMatchObject({ ...kept, ...unknown, balancesCurrent: false });
      await back();
      expect(await shares()).toMatchObject(answered);
    }

    // The time has passed since, but the contract was not asked again.
    await set('deuro_frankencoin_account', `"block_time" = "block_time" - interval '9 days'`);
    expect(await shares()).toMatchObject({ fps: '150', redeemable: false, redeemableFrom: null });
    await set('deuro_frankencoin_account', `"block_time" = "block_time" + interval '9 days'`);

    // What a reorg does with the state: neither the savings nor the redemption are known until the address is read again.
    await rollBackAccounts(db, 'Ethereum', 2);
    const rolledBack = await read(session);
    expect(rolledBack.state).toMatchObject({ block: null, readAt: next.time.toISOString(), stale: false });
    expect(rolledBack.savings).toBeNull();
    expect(rolledBack.shares).toMatchObject({ fps: null, wfps: null, balancesCurrent: false, ...unknown });
    expect(await read(other)).toEqual({ address: null, ...nothing });
  });

  /** What the address job stores of a read; FPS null: its contract did not answer. */
  async function saveRead(
    address: Hex,
    block: EvmBlock,
    fps: bigint | null,
    index: EvmSnapshot['index'] = 'notAsked',
    wfps: bigint | null = 0n,
  ) {
    const snapshot: EvmSnapshot = {
      address,
      historyAt: null,
      nonce: 0,
      balances: new Map([
        ['Ethereum:ETH', 1n],
        ['Ethereum:FPS', fps],
        ['Ethereum:WFPS', wfps],
      ]),
      transactions: [],
      movements: [],
      gone: [],
      waiting: false,
      hasMoreLost: false,
      index,
      lacksSent: 0,
      toHistory: false,
    };
    const registry = { native: 'Ethereum:ETH', tokens: new Map<Hex, string>(), version: '' };
    expect(await new EvmAccountStore(db).saveSnapshots('Ethereum', block, registry, [snapshot])).toBe(true);
  }
  /** Makes this the block of its height on the chain the head job knows. */
  async function checkpoint(height: number, fork = 0): Promise<EvmBlock> {
    const hash: Hex = `0x${`${fork}${height}`.padStart(64, '0')}`;
    await owner.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Ethereum', $1, $2)
       ON CONFLICT ("network_id", "height") DO UPDATE SET "hash" = EXCLUDED."hash"`,
      [height, hash],
    );
    return { height, hash, time: new Date(Math.floor(Date.now() / 1000) * 1000) };
  }
  const addAddress = (address: Hex) =>
    owner.query(`INSERT INTO "evm_address" ("network_id", "address") VALUES ('Ethereum', $1)`, [address]);
  const saveState = (address: Hex, block: EvmBlock, saved = 0n) =>
    new DeuroFrankencoinAccountsStore(db).save(block, [
      {
        address,
        zchfAllowance: 0n,
        fpsAllowance: 0n,
        deuroAllowance: 0n,
        canRedeem: true,
        holdingDuration: 8_000_000n,
        // Nothing saved is no position.
        savings: [
          { version: 'v3', saved, ticks: 1n, accruedInterest: 0n, claimableInterest: 0n, nonCompounding: false },
        ],
      },
    ]);

  /** Every state the stored data of an address can be in, as either version of wallet-sync leaves it. */
  describe('answers only what is certain', () => {
    type Version = 'of now' | 'of before';
    type Amount = bigint | null;
    type Steps = {
      read: (
        height: number,
        fps: Amount,
        wfps?: Amount,
        options?: { fork?: number; isOpen?: boolean },
      ) => Promise<void>;
      ask: (height: number, options?: { fork?: number; ageSeconds?: number }) => Promise<void>;
      reorg: (forkHeight: number) => Promise<void>;
    };
    type Row = [string, (steps: Steps) => Promise<void>, (version: Version) => [unknown, unknown, unknown]];
    const NO_REDEMPTION = { redeemable: null as null, redeemableFrom: null as null };
    const ALL = { fps: '100', wfps: '5', balancesCurrent: true, redeemable: true, redeemableFrom: null as null };
    const LACKS = { balancesCurrent: false, ...NO_REDEMPTION };
    const NO_BALANCES = { fps: null as null, wfps: null as null, balancesReadAt: null as null, ...LACKS };
    const ASKED = { block: 101, stale: false };
    const SAVED = [{ version: 'v2' }, { version: 'v3', saved: '9' }];

    /** What is stored, how it came to be, and the savings, the shares and the state that are answered. */
    const STATES: Row[] = [
      ['never read', async () => undefined, () => [null, null, null]],
      ['balances, the contracts never asked', ({ read }) => read(101, 100n), () => [null, null, null]],
      ['the contracts asked, no balance', ({ ask }) => ask(101), () => [SAVED, NO_BALANCES, ASKED]],
      [
        'balances newer than the answer of the contracts',
        async ({ ask, read }) => {
          await ask(100);
          await read(101, 100n);
        },
        () => [SAVED, { ...ALL, ...NO_REDEMPTION }, { block: 100 }],
      ],
      [
        'the contracts asked at the block of the balances',
        async ({ read, ask }) => {
          await read(101, 100n);
          await ask(101);
        },
        () => [SAVED, ALL, ASKED],
      ],
      [
        'the contracts asked after the block of the balances',
        async ({ read, ask }) => {
          await read(100, 100n);
          await ask(101);
        },
        () => [SAVED, ALL, ASKED],
      ],
      [
        'no FPS',
        async ({ read, ask }) => {
          await read(101, 0n);
          await ask(101);
        },
        // Wallet-sync of before keeps no row of a zero, so after it a zero is not known.
        (version) => [
          SAVED,
          version === 'of now' ? { ...ALL, fps: '0', redeemable: false } : { fps: null, wfps: '5', ...LACKS },
          ASKED,
        ],
      ],
      ...[false, true].flatMap((isOpen): Row[] => {
        const look = isOpen ? ', with an open look at the index' : '';
        return [
          [
            `FPS did not answer and had no balance${look}`,
            async ({ read, ask }) => {
              await read(101, null, 5n, { isOpen });
              await ask(101);
            },
            () => [SAVED, { fps: null, wfps: '5', ...LACKS }, ASKED],
          ],
          [
            `FPS did not answer and had a balance${look}`,
            async ({ read, ask }) => {
              await read(100, 100n);
              await read(101, null, 5n, { isOpen });
              await ask(101);
            },
            () => [SAVED, { fps: '100', wfps: '5', ...LACKS }, ASKED],
          ],
          [
            `FPS did not answer and had a balance of zero${look}`,
            async ({ read, ask }) => {
              await read(100, 0n);
              await read(101, null, 5n, { isOpen });
              await ask(101);
            },
            (version) => [SAVED, { fps: version === 'of now' ? '0' : null, wfps: '5', ...LACKS }, ASKED],
          ],
          [
            `WFPS did not answer and had no balance${look}`,
            async ({ read, ask }) => {
              await read(101, 100n, null, { isOpen });
              await ask(101);
            },
            () => [SAVED, { ...ALL, wfps: null, balancesCurrent: false }, ASKED],
          ],
          [
            `WFPS did not answer and had a balance${look}`,
            async ({ read, ask }) => {
              await read(100, 100n);
              await read(101, 100n, null, { isOpen });
              await ask(101);
            },
            () => [SAVED, { ...ALL, balancesCurrent: false }, ASKED],
          ],
        ];
      }),
      [
        'an answer of the contracts older than 60 seconds',
        async ({ read, ask }) => {
          await read(101, 100n);
          await ask(101, { ageSeconds: 90 });
        },
        () => [SAVED, ALL, { block: 101, stale: true }],
      ],
      [
        'a reorg took the answer of the contracts back and left the balances',
        async ({ read, ask, reorg }) => {
          await read(100, 100n);
          await ask(101);
          await reorg(100);
        },
        () => [null, { ...ALL, ...NO_REDEMPTION }, { block: null }],
      ],
      [
        'a reorg took the balances back and left the answer of the contracts',
        async ({ read, ask, reorg }) => {
          await ask(100);
          await read(101, 100n);
          await reorg(100);
        },
        () => [SAVED, NO_BALANCES, { block: 100 }],
      ],
      [
        'a reorg took both back',
        async ({ read, ask, reorg }) => {
          await read(101, 100n);
          await ask(101);
          await reorg(100);
        },
        () => [null, NO_BALANCES, { block: null }],
      ],
      ...[101, 102].map((height): Row => [
        `a reorg took both back, and FPS did not answer at the new block ${height}`,
        async ({ read, ask, reorg }) => {
          await read(101, 100n);
          await ask(101);
          await reorg(100);
          await read(height, null, 6n, { fork: 1 });
          await ask(height, { fork: 1 });
        },
        () => [SAVED, { fps: null, wfps: '6', ...LACKS }, { block: height, stale: false }],
      ]),
      [
        'a reorg took both back, and everything was read again at a lower block',
        async ({ read, ask, reorg }) => {
          await read(102, 100n);
          await ask(102);
          await reorg(100);
          await read(101, 60n, 6n, { fork: 1 });
          await ask(101, { fork: 1 });
        },
        () => [SAVED, { ...ALL, fps: '60', wfps: '6' }, ASKED],
      ],
    ];

    /** What the writes of this wallet-sync do to the address. */
    const stepsOf = (address: Hex, version: Version): Steps => ({
      read: async (height, fps, wfps = 5n, { fork = 0, isOpen = false } = {}) => {
        const block = await checkpoint(height, fork);
        if (version === 'of now') {
          await saveRead(address, block, fps, isOpen ? 'pending' : 'notAsked', wfps);
          return;
        }
        const answered = Object.entries({ 'Ethereum:ETH': 1n, 'Ethereum:FPS': fps, 'Ethereum:WFPS': wfps }).filter(
          ([, amount]) => amount !== null,
        );
        expect(await saveReadBefore(db, address, block, Object.fromEntries(answered), isOpen)).toBe(true);
      },
      ask: async (height, { fork = 0, ageSeconds = 0 } = {}) => {
        const block = await checkpoint(height, fork);
        const time = new Date(block.time.getTime() - ageSeconds * 1_000);
        expect(await saveState(address, { ...block, time }, 9n)).toEqual([address]);
      },
      reorg: async (forkHeight) => {
        await owner.query(`DELETE FROM "evm_block" WHERE "network_id" = 'Ethereum' AND "height" > $1`, [forkHeight]);
        await rollBackAccounts(db, 'Ethereum', forkHeight);
      },
    });
    const answerOf = async (session: string) => {
      const { status, body } = await call('GET', `${BASE}/account`, session);
      expect(status).toBe(200);
      return body;
    };
    let accounts: { id: string; session: string }[] = [];

    beforeAll(async () => {
      accounts = [await signUpAccount('prf'), await signUpAccount('password')];
    }, 60_000);

    /** The address of the state, for the first account; both give up the one they had. */
    async function newAddress(): Promise<Hex> {
      await owner.query(`DELETE FROM "evm_account_address" WHERE "wallet_account_id" = ANY($1::uuid[])`, [
        accounts.map(({ id }) => id),
      ]);
      const address = randomAddress();
      await registerEvmAddress(owner, accounts[0].id, address);
      await addAddress(address);
      return address;
    }
    const like = (value: unknown): unknown => {
      if (value === null) {
        return null;
      }
      return Array.isArray(value) ? value.map(like) : expect.objectContaining(value as object);
    };
    async function expectAnswer(address: Hex, savings: unknown, shares: unknown, state: unknown): Promise<void> {
      const answer = await answerOf(accounts[0].session);
      expect(answer).toEqual({
        address: checksumAddress(address),
        savings: like(savings),
        shares: like(shares),
        state: like(state),
      });
      // An account that registers the address now gets the same answer at once.
      await registerEvmAddress(owner, accounts[1].id, address);
      const second = await answerOf(accounts[1].session);
      expect({ ...second, state: null }).toEqual({ ...answer, state: null });
      expect(second.state?.block).toBe(answer.state?.block);
    }

    describe.each(['of now', 'of before'] as const)('by a wallet-sync %s', (version) => {
      it.each(STATES)('%s', async (_state, arrange, expected) => {
        const address = await newAddress();
        await arrange(stepsOf(address, version));
        await expectAnswer(address, ...expected(version));
      });

      it.each(STATES)('before the migrations: %s', async (_state, arrange, expected) => {
        const reorgEvents = new DeuroFrankencoinReorgEvents1799578800000();
        const shares = new DeuroFrankencoinShares1799579400000();
        const address = await newAddress();
        const runner = owner.createQueryRunner();
        try {
          await shares.down(runner);
          await reorgEvents.down(runner);
          await arrange(stepsOf(address, version));
        } finally {
          await runner.startTransaction();
          await reorgEvents.up(runner);
          await shares.up(runner);
          await runner.commitTransaction();
          await runner.release();
        }
        // No balance is known until it is read again itself; what the contracts answered counts while its block does.
        const [savings, , state] = expected(version);
        await expectAnswer(address, savings, state && NO_BALANCES, state);
      });
    });
  });

  it.each(KINDS)('a %s account gets a balance only from a read whose block is on the chain', async (kind) => {
    const { id, session } = await signUpAccount(kind);
    const address = randomAddress();
    await registerEvmAddress(owner, id, address);
    await addAddress(address);
    const shares = async () => (await call('GET', `${BASE}/account`, session)).body.shares;
    const unknown = { fps: null as null, wfps: null as null, balancesCurrent: false, redeemable: null as null };
    const known = { wfps: '0', balancesCurrent: true, redeemable: true };

    // FPS did not answer and has no earlier balance, and the look at the index is still open.
    const first = await checkpoint(100);
    await saveRead(address, first, null, 'pending');
    await saveState(address, first);
    const [{ reads }] = await owner.query(
      `SELECT "incomplete_reads" AS "reads" FROM "evm_address" WHERE "address" = $1`,
      [address],
    );
    expect(reads).toBe(0);
    expect(await shares()).toMatchObject({ ...unknown, wfps: '0' });
    await saveRead(address, first, 0n);
    expect(await shares()).toMatchObject({ ...known, fps: '0', redeemable: false });

    const second = await checkpoint(101);
    await saveRead(address, second, 100n);
    await saveState(address, second);
    expect(await shares()).toMatchObject({ ...known, fps: '100' });

    // Another block of the same height: FPS does not answer there, and everything else does.
    await rollBackAccounts(db, 'Ethereum', 100);
    expect(await shares()).toMatchObject(unknown);
    const other = await checkpoint(101, 1);
    await saveRead(address, other, null);
    await saveState(address, other);
    expect(await shares()).toMatchObject({ ...unknown, wfps: '0' });
    await saveRead(address, other, 60n);
    const answered = await shares();
    expect(answered).toMatchObject({ ...known, fps: '60' });

    // A new block without anything for the address starts no read, so the time stays.
    const store = new EvmAccountStore(db);
    const third = await checkpoint(102);
    await store.saveChecked('Ethereum', third, { changed: [], unchanged: [address], sent: [] });
    expect(await shares()).toEqual(answered);
  });

  it.each(KINDS)('a %s account gets no zero from a read of a wallet-sync of before', async (kind) => {
    const { id, session } = await signUpAccount(kind);
    const address = randomAddress();
    await registerEvmAddress(owner, id, address);
    await addAddress(address);
    const shares = async () => (await call('GET', `${BASE}/account`, session)).body.shares;

    // Neither FPS nor WFPS answered.
    const first = await checkpoint(100);
    await saveReadBefore(db, address, first, { 'Ethereum:ETH': 1n }, true);
    await saveState(address, first);
    const unknown = { fps: null as null, wfps: null as null, balancesCurrent: false, redeemable: null as null };
    expect(await shares()).toMatchObject(unknown);

    // Both answered zero, of which that wallet-sync keeps no row: only the one of now says so.
    const second = await checkpoint(101);
    await saveReadBefore(db, address, second, { 'Ethereum:ETH': 1n });
    await saveState(address, second);
    expect(await shares()).toMatchObject(unknown);
    await saveRead(address, second, 0n);
    expect(await shares()).toMatchObject({ fps: '0', wfps: '0', balancesCurrent: true, redeemable: false });
  });

  it.each(KINDS)('a %s account gets no balance from before the migration, whose block may be gone', async (kind) => {
    const { id, session } = await signUpAccount(kind);
    const address = randomAddress();
    await registerEvmAddress(owner, id, address);
    await addAddress(address);
    const migration = new DeuroFrankencoinShares1799579400000();
    const runner = owner.createQueryRunner();
    let other: EvmBlock;
    try {
      await migration.down(runner);
      await saveReadBefore(db, address, await checkpoint(100), { 'Ethereum:ETH': 1n, 'Ethereum:FPS': 100n });
      // A reorg, and FPS does not answer at the other block of the same height: its balance is of the block that is gone.
      await rollBackAccounts(db, 'Ethereum', 99);
      other = await checkpoint(100, 1);
      await saveReadBefore(db, address, other, { 'Ethereum:ETH': 1n });
      await saveState(address, other);
    } finally {
      await migration.up(runner);
      await runner.release();
    }
    const shares = async () => (await call('GET', `${BASE}/account`, session)).body.shares;
    const unknown = {
      fps: null as null,
      balancesCurrent: false,
      redeemable: null as null,
      redeemableFrom: null as null,
    };
    expect(await shares()).toEqual({ ...unknown, wfps: null, balancesReadAt: null });
    await saveRead(address, other, null);
    expect(await shares()).toEqual({ ...unknown, wfps: '0', balancesReadAt: expect.any(String) });
    await saveRead(address, other, 60n);
    expect(await shares()).toMatchObject({ fps: '60', wfps: '0', balancesCurrent: true, redeemable: true });
  });

  it.each(KINDS)('a %s account hears of its address, which was read for another account before', async (kind) => {
    const { id, session } = await signUpAccount(kind);
    const earlier = await signUpAccount(KINDS.find((value) => value !== kind));
    const address = randomAddress();
    await registerEvmAddress(owner, earlier.id, address);
    await addAddress(address);
    const block = await checkpoint(200);
    await saveRead(address, block, 100n);
    await saveState(address, block);
    await pollUntil(() => app.get(LiveEventsHub).listening);
    const stream = await openSse(`${baseUrl}/v1/wallet/events`, session);
    const changes = (text: string) => events(text).filter(({ event }) => event === 'changed');
    try {
      await stream.until((text) => events(text).some(({ event }) => event === 'ready'));
      const read = async () => (await call('GET', `${BASE}/account`, session)).body;
      expect(await read()).toMatchObject({ address: null, shares: null });
      await registerEvmAddress(owner, id, address);
      const heard = changes(await stream.until((text) => changes(text).length >= 1));
      expect(heard).toEqual([{ event: 'changed', data: { kinds: ['deuroFrankencoin'] } }]);
      expect(await read()).toMatchObject({
        address: checksumAddress(address),
        shares: { fps: '100', redeemable: true },
      });
    } finally {
      stream.close();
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
