import { INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource, QueryRunner } from 'typeorm';
import { configureWalletApp } from '../../src/app-setup';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletNetwork, WalletNetworks } from '../../src/config/wallet-networks';
import { EvmAccountService, decodeEvmCursor, encodeEvmCursor } from '../../src/evm/evm-account.service';
import { checksumAddress } from '../../src/evm/evm-address';
import { EvmAddressRequests } from '../../src/evm/evm-address-requests';
import { ADDRESS_ASKED, EVM_ADDRESS_CHANNEL } from '../../src/evm/evm-channels';
import type { Hex } from '../../src/evm/evm-hex';
import { EvmNetworkGuard } from '../../src/evm/evm-network.guard';
import { EvmPayments } from '../../src/evm/evm-payments';
import { EvmReadStore } from '../../src/evm/evm-read.store';
import { EvmController } from '../../src/evm/evm.controller';
import { EvmReceive1799548800000 } from '../../src/migrations/1799548800000-EvmReceive';
import { EvmSend1799580120000 } from '../../src/migrations/1799580120000-EvmSend';
import { errorBody } from '../wallet-error.fixtures';
import { allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

// The statements themselves run on a migrated database in test/sync/evm/evm-read.db-spec.ts.

const PRF_ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const PASSWORD_ACCOUNT = '00000000-0000-4000-8000-0000000000e2';
const ADDRESS: Hex = '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed';
const OTHER: Hex = '0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359';
const SYNCED_AT = new Date('2026-12-30T10:00:00.000Z');

const STATE = { address: ADDRESS, synced_at: SYNCED_AT, complete: true, refreshing: false };
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const row = (n: number, rest: object = {}) => ({
  id: `${hash(n)}:log:1`,
  hash: hash(n),
  kind: 'token',
  asset_id: 'Base:USDC',
  amount: '-1500000',
  counterparty: OTHER,
  block_time: new Date(Date.UTC(2026, 11, 30, 9, 0, 60 - n)),
  fee: '21000',
  feeKnown: true,
  success: true,
  confirmations: '31',
  ...rest,
});

type Options = {
  families?: WalletFamilies;
  off?: Partial<Record<WalletNetwork, boolean>>;
  environment?: string;
  accountId?: string;
  state?: object | null;
  movements?: object[];
  /** The signed payments; their statement runs in test/sync/evm/evm-payments.db-spec.ts. */
  outgoing?: { state: string }[];
  /** Whether one of all its payments, listed or not, is unresolved. */
  unresolved?: boolean;
  /** The real requests of the address, on the same recorded database; this is what their statement does. */
  request?: () => Promise<unknown[]>;
};

async function withApp(
  options: Options,
  run: (app: {
    get: (path: string, session?: boolean) => Promise<{ status: number; body: unknown; cache: string | null }>;
    query: jest.Mock;
    requireAccountId: jest.Mock;
    reloaded: jest.Mock;
    /** What ran in a transaction of its own, in order: its statements, and the reads of the payments. */
    inSnapshot: string[];
  }) => Promise<void>,
) {
  const families = options.families ?? allFamiliesOn();
  const state = options.state === undefined ? { ...STATE, balances: [] } : options.state;
  const query = jest.fn(async (sql: string, _params: unknown[]) => {
    if (options.request && sql.includes('UPDATE "evm_account_address"')) {
      return options.request();
    }
    if (state === null || !sql.includes('FROM "evm_transfer"')) {
      return state === null ? [] : [state];
    }
    // An address without a movement has one row.
    const { movements = [] } = options;
    return (movements.length === 0 ? [{ id: null }] : movements).map((movement) => ({ ...state, ...movement }));
  });
  const inSnapshot: string[] = [];
  const runner = {
    connect: async () => undefined as void,
    release: async () => void inSnapshot.push('released'),
    query: async (sql: string, params: unknown[]) => {
      const isRead = params !== undefined;
      inSnapshot.push(isRead ? 'address' : sql);
      return isRead ? query(sql, params) : undefined;
    },
  };
  const ofPayments =
    <T>(name: string, answer: T) =>
    async (_account: string, _network: string, db: unknown) => {
      inSnapshot.push(db === runner ? name : `${name} outside`);
      return answer;
    };
  const requireAccountId = jest.fn(async () => options.accountId ?? PRF_ACCOUNT);
  const reloaded = jest.fn(async () => undefined);
  const moduleRef = await Test.createTestingModule({
    controllers: [EvmController],
    providers: [
      { provide: WalletFamilies, useValue: families },
      { provide: WalletNetworks, useValue: networksWith(options.off, { families }) },
      { provide: SessionAccountService, useValue: { requireAccountId } },
      { provide: DataSource, useValue: { query, createQueryRunner: () => runner } },
      { provide: ConfigService, useValue: { get: () => options.environment ?? 'dev' } },
      options.request ? EvmAddressRequests : { provide: EvmAddressRequests, useValue: { reloaded } },
      {
        provide: EvmPayments,
        useValue: {
          outgoing: ofPayments('outgoing', options.outgoing ?? []),
          unresolved: ofPayments('unresolved', options.unresolved ?? false),
        },
      },
      EvmReadStore,
      EvmAccountService,
      EvmNetworkGuard,
      SessionGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  configureWalletApp(app, 'loc', undefined);
  await app.listen(0, '127.0.0.1');
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  try {
    await run({
      query,
      requireAccountId,
      reloaded,
      inSnapshot,
      get: async (path, session = true) => {
        const headers: Record<string, string> = session ? { authorization: 'Bearer token' } : {};
        const response = await fetch(`${baseUrl}/v1/wallet/evm/${path}`, { headers });
        return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
      },
    });
  } finally {
    await app.close();
  }
}

describe('GET /v1/wallet/evm/:network/account', () => {
  // The seed protection of the account is never read: the one statement is that of the address.
  it.each([
    ['prf', PRF_ACCOUNT],
    ['password', PASSWORD_ACCOUNT],
  ])('answers a %s account its address and balances, and notes the request', (_kind, accountId) => {
    const balances = [
      { assetId: 'Base:ETH', amount: '0' },
      { assetId: 'Base:USDC', amount: '115792089237316195423570985008687907853269984665640564039457' },
    ];
    return withApp({ accountId, state: { ...STATE, balances } }, async ({ get, query, reloaded }) => {
      expect(await get('Base/account')).toEqual({
        status: 200,
        cache: 'no-store',
        body: {
          network: 'Base',
          address: checksumAddress(ADDRESS),
          chainId: 900008453,
          syncedAt: '2026-12-30T10:00:00.000Z',
          complete: true,
          refreshing: false,
          balances,
          outgoing: [],
          unresolved: false,
        },
      });
      expect(query.mock.calls).toEqual([[expect.stringContaining('"evm_balance"'), [accountId, 'Base']]]);
      expect(reloaded.mock.calls).toEqual([[accountId]]);
    });
  });

  it('reads the balances and the payments in one snapshot, and gives its connection back also without an address', async () => {
    const start = 'START TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY';
    await withApp({}, async ({ get, inSnapshot }) => {
      await get('Base/account');
      expect(inSnapshot).toEqual([start, 'address', 'outgoing', 'unresolved', 'COMMIT', 'released']);
    });
    await withApp({ state: null }, async ({ get, inSnapshot }) => {
      await get('Base/account');
      expect(inSnapshot).toEqual([start, 'address', 'ROLLBACK', 'released']);
    });
  });

  it('writes the request of the address before its answer is read, and wakes the sync service with a NOTIFY', () =>
    withApp({ request: async () => [] }, async ({ get, query }) => {
      expect((await get('Base/account')).status).toBe(200);
      expect(query).toHaveBeenCalledTimes(2);
      const [sql, params] = query.mock.calls[0];
      expect(query.mock.calls[1][0]).toContain('AS "refreshing"');
      // The moment of the write, and never back: not `now()`, the start of the transaction.
      expect(sql).toContain(
        'SET "asked_at" = greatest("asked_at", clock_timestamp()), ' +
          '"last_requested_at" = greatest("last_requested_at", clock_timestamp())',
      );
      expect(sql).toContain(`pg_notify('${EVM_ADDRESS_CHANNEL}', '${ADDRESS_ASKED}')`);
      expect(params).toEqual([PRF_ACCOUNT]);
      // A page of the history is no reload: paging would ask the provider for nothing new.
      query.mockClear();
      await get('Base/transactions');
      expect(query.mock.calls.map(([statement]) => statement).join()).not.toContain('pg_notify');
    }));

  it.each([true, false])('says whether the comparison is still running: %s, as the history does', (refreshing) =>
    withApp({ state: { ...STATE, refreshing, balances: [] } }, async ({ get }) => {
      expect((await get('Base/account')).body).toMatchObject({ refreshing });
      expect((await get('Base/transactions')).body).toMatchObject({ refreshing });
    }),
  );

  it('asks for no comparison with refresh=false, the read after a live event', () =>
    withApp({}, async ({ get, reloaded, query }) => {
      expect((await get('Base/account?refresh=false')).status).toBe(200);
      expect(reloaded).not.toHaveBeenCalled();
      expect((await get('Base/account?refresh=true')).status).toBe(200);
      expect(reloaded).toHaveBeenCalledTimes(1);
      query.mockClear();
      for (const search of ['refresh=', 'refresh=no', 'refresh=false&refresh=false']) {
        expect(await get(`Base/account?${search}`)).toMatchObject({ status: 400, body: { code: 'BadRequest' } });
      }
      expect(query).not.toHaveBeenCalled();
      expect(reloaded).toHaveBeenCalledTimes(1);
    }));

  it('fails when the reload cannot be noted, as nothing would be compared, while a read after an event answers', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const request = async () => Promise.reject(new Error('down'));
    try {
      await withApp({ request }, async ({ get }) => {
        expect((await get('Base/account')).status).toBe(500);
        expect((await get('Base/account?refresh=false')).status).toBe(200);
      });
    } finally {
      error.mockRestore();
    }
  });

  it('answers what the address holds of an asset the wallet does not receive, without reading that flag', () => {
    const balances = [
      { assetId: 'Base:ETH', amount: '0' },
      { assetId: 'Base:ZCHF', amount: '7' },
    ];
    return withApp({ state: { ...STATE, balances } }, async ({ get, query }) => {
      expect((await get('Base/account')).body).toMatchObject({ address: checksumAddress(ADDRESS), balances });
      expect(query.mock.calls[0][0]).not.toContain('receive');
    });
  });

  it('answers the real chain id on prd', () =>
    withApp({ environment: 'prd' }, async ({ get }) => {
      expect((await get('Base/account')).body).toMatchObject({ chainId: 8453 });
      expect((await get('Ethereum/account')).body).toMatchObject({ chainId: 1 });
    }));

  it('says that nothing is known before the first sync', () =>
    withApp({ state: { ...STATE, synced_at: null, complete: false, balances: [] } }, async ({ get }) => {
      expect((await get('Base/account')).body).toMatchObject({ syncedAt: null, complete: false, balances: [] });
    }));

  it('says that what it answers is partial while the history or a difference is open', () =>
    withApp({ state: { ...STATE, complete: false, balances: [] } }, async ({ get }) => {
      expect((await get('Base/account')).body).toMatchObject({ syncedAt: SYNCED_AT.toISOString(), complete: false });
    }));

  it.each([
    // A page of the newest, which need not have the one that is queued.
    [true, ['broadcast', 'confirmed']],
    [false, ['broadcast', 'queued', 'confirmed']],
  ])('answers the signed payments, and as unresolved what holds for all of them: %s', (unresolved, states) => {
    const outgoing = states.map((state) => ({ state, cancel: { possible: true } }));
    return withApp({ outgoing, unresolved }, async ({ get }) => {
      expect((await get('Base/account')).body).toMatchObject({ outgoing, unresolved });
    });
  });

  it('answers 409 AddressNotRegistered to an account without an EVM address', () =>
    withApp({ state: null }, async ({ get }) => {
      expect(await get('Base/account')).toMatchObject({ status: 409, body: errorBody(409, 'AddressNotRegistered') });
    }));
});

describe('GET /v1/wallet/evm/:network/transactions', () => {
  it.each([
    ['prf', PRF_ACCOUNT],
    ['password', PASSWORD_ACCOUNT],
  ])('answers a %s account the movements of its address', (_kind, accountId) =>
    withApp(
      {
        accountId,
        movements: [
          row(1),
          row(2, { kind: 'native', asset_id: 'Base:ETH', amount: '7', fee: null, confirmations: '1' }),
          row(3, { id: `${hash(3)}:fee`, kind: 'fee', asset_id: 'Base:ETH', counterparty: null, success: false }),
          row(4, { id: 'adjustment:Base:ETH:9', kind: 'adjustment', hash: null, counterparty: null, fee: null }),
        ],
      },
      async ({ get, query }) => {
        const { status, body, cache } = await get('Base/transactions');
        expect({ status, cache }).toEqual({ status: 200, cache: 'no-store' });
        expect(body).toEqual({
          entries: [
            {
              id: `${hash(1)}:log:1`,
              hash: hash(1),
              kind: 'token',
              assetId: 'Base:USDC',
              amount: '-1500000',
              counterparty: checksumAddress(OTHER),
              fee: '21000',
              feeKnown: true,
              time: '2026-12-30T09:00:59.000Z',
              confirmations: 31,
              success: true,
            },
            expect.objectContaining({ kind: 'native', amount: '7', fee: null, confirmations: 1 }),
            expect.objectContaining({ kind: 'fee', counterparty: null, success: false }),
            expect.objectContaining({ kind: 'adjustment', hash: null, counterparty: null, fee: null }),
          ],
          nextCursor: null,
          syncedAt: '2026-12-30T10:00:00.000Z',
          complete: true,
          refreshing: false,
        });
        // One statement, so the entries and what is said of them are of one moment.
        expect(query.mock.calls.map(([, params]) => params)).toEqual([[accountId, 'Base', 51]]);
      },
    ),
  );

  it('answers a page with the cursor of the next one, which goes on after its last entry', () =>
    withApp({ movements: [row(1), row(2), row(3)] }, async ({ get, query }) => {
      const first = (await get('Base/transactions?limit=2')).body as { entries: { id: string }[]; nextCursor: string };
      expect(first.entries.map(({ id }) => id)).toEqual([row(1).id, row(2).id]);
      query.mockClear();
      await get(`Base/transactions?limit=100&assetId=Base:USDC&cursor=${first.nextCursor}`);
      const [[sql, params]] = query.mock.calls;
      expect(params).toEqual([PRF_ACCOUNT, 'Base', 101, 'Base:USDC', '2026-12-30T09:00:58.000Z', row(2).id]);
      expect(sql).toContain('"asset_id" = $4');
      expect(sql).toContain('"block_time" <= $5::timestamptz AND ("block_time" < $5::timestamptz OR "id" > $6)');
    }));

  it('says of a fee with an unknown part that it is not known, and never answers the known part as the fee', () => {
    const lacking = { fee: null, feeKnown: false };
    const movements = [row(1, lacking), row(1, { ...lacking, id: `${hash(1)}:fee`, kind: 'fee', amount: '-20000' })];
    return withApp({ movements }, async ({ get, query }) => {
      expect((await get('Base/transactions')).body).toMatchObject({
        entries: [
          { kind: 'token', fee: null, feeKnown: false },
          { kind: 'fee', amount: '-20000', fee: null, feeKnown: false },
        ],
      });
      expect(query.mock.calls[0][0]).toContain('AND x."fee_known" THEN x."fee"');
    });
  });

  it('says that the history is partial', () =>
    withApp({ state: { ...STATE, synced_at: null, complete: false } }, async ({ get }) => {
      expect((await get('Base/transactions')).body).toEqual({
        entries: [],
        nextCursor: null,
        syncedAt: null,
        complete: false,
        refreshing: false,
      });
    }));

  it('answers 409 AddressNotRegistered to an account without an EVM address', () =>
    withApp({ state: null }, async ({ get, query }) => {
      expect(await get('Base/transactions')).toMatchObject({
        status: 409,
        body: errorBody(409, 'AddressNotRegistered'),
      });
      expect(query).toHaveBeenCalledTimes(1);
    }));

  it.each([
    'limit=0',
    'limit=101',
    'limit=1.5',
    'limit=1&limit=2',
    'limit=',
    'cursor=',
    'cursor=x',
    `cursor=${'A'.repeat(513)}`,
    `cursor=${Buffer.from('{"t":"2026-12-30T10:00:00.000Z"}').toString('base64url')}`,
    // A time JavaScript knows and the database refuses: it would answer 500.
    `cursor=${encodeEvmCursor({ time: '0000-01-01T00:00:00.000Z', id: 'a' })}`,
    'assetId=',
    'assetId=USDC',
    'assetId=Ethereum:USDC',
    'assetId=Base:US%00DC',
  ])('answers 400 BadRequest to ?%s, before the database', (search) =>
    withApp({}, async ({ get, query }) => {
      expect(await get(`Base/transactions?${search}`)).toMatchObject({ status: 400, body: { code: 'BadRequest' } });
      expect(query).not.toHaveBeenCalled();
    }),
  );
});

describe('the cursor of the history', () => {
  const position = { time: '2026-12-30T09:00:58.000Z', id: 'adjustment:Base:ETH:9' };
  const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

  it('comes back as it was written', () => {
    expect(decodeEvmCursor(encodeEvmCursor(position))).toEqual(position);
  });

  it.each([
    ['a day that does not exist', { t: '2026-02-30T09:00:58.000Z', i: 'a' }],
    ['the year 0000', { t: '0000-06-01T00:00:00.000Z', i: 'a' }],
    ['a year before it', { t: '-000001-06-01T00:00:00.000Z', i: 'a' }],
    ['a year of six digits', { t: '+275760-09-13T00:00:00.000Z', i: 'a' }],
    ['no time', { t: 'now', i: 'a' }],
    ['another form of a time', { t: '2026-12-30', i: 'a' }],
    ['a number as time', { t: 5, i: 'a' }],
    ['no id', { t: position.time }],
    ['an empty id', { t: position.time, i: '' }],
    ['a zero byte', { t: position.time, i: 'a\u0000' }],
    ['an id that is too long', { t: position.time, i: 'a'.repeat(257) }],
    ['null', null],
  ])('is refused with %s', (_name, value) => {
    expect(decodeEvmCursor(encoded(value))).toBeNull();
  });
});

describe.each(['account', 'transactions'])('the switches of GET %s', (route) => {
  it('answers 403 WalletFamilyDisabled while evm is off, before everything else', () =>
    withApp({ families: launchFamilies() }, async ({ get, query, requireAccountId, reloaded }) => {
      for (const path of [`Base/${route}`, `Litecoin/${route}`, `Base/${route}?limit=0`]) {
        for (const session of [true, false]) {
          expect(await get(path, session)).toMatchObject({ status: 403, body: errorBody(403, 'WalletFamilyDisabled') });
        }
      }
      for (const work of [query, requireAccountId, reloaded]) {
        expect(work).not.toHaveBeenCalled();
      }
    }));

  it('answers 403 WalletNetworkDisabled only for the network that is off', () =>
    withApp({ off: { Base: false } }, async ({ get, query, requireAccountId }) => {
      expect(await get(`Base/${route}`)).toMatchObject({ status: 403, body: errorBody(403, 'WalletNetworkDisabled') });
      expect(requireAccountId).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect((await get(`Optimism/${route}`)).status).toBe(200);
    }));

  it('answers 404 EvmNetworkUnknown for another id, and 401 without a session', () =>
    withApp({}, async ({ get, query }) => {
      expect(await get(`Bitcoin/${route}`)).toMatchObject({ status: 404, body: errorBody(404, 'EvmNetworkUnknown') });
      expect(await get(`Base/${route}`, false)).toMatchObject({ status: 401, body: errorBody(401, 'SessionRequired') });
      expect(query).not.toHaveBeenCalled();
    }));
});

describe('the migrations that let the wallet receive and send the EVM assets', () => {
  it.each([
    ['receive', new EvmReceive1799548800000()],
    ['send', new EvmSend1799580120000()],
  ])('change `%s` of the six networks alone, but for four ZCHF entries, and take it back', async (flag, migration) => {
    const statements: string[] = [];
    const runner = { query: async (sql: string) => void statements.push(sql) } as unknown as QueryRunner;
    await migration.up(runner);
    await migration.down(runner);
    const networks = `('Ethereum', 'BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base')`;
    const off = `('BinanceSmartChain:ZCHF', 'Arbitrum:ZCHF', 'Optimism:ZCHF', 'Base:ZCHF')`;
    expect(statements).toEqual([
      `UPDATE "wallet_asset" SET "${flag}" = true WHERE "network_id" IN ${networks} AND "id" NOT IN ${off}`,
      `UPDATE "wallet_asset" SET "${flag}" = false WHERE "network_id" IN ${networks}`,
    ]);
  });
});
