import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { AccountLimiter } from '../src/bitcoin/account-limiter';
import { BitcoinFamilyGuard } from '../src/bitcoin/bitcoin-family.guard';
import { BitcoinSendController } from '../src/bitcoin/bitcoin-send.controller';
import { BitcoinSendService } from '../src/bitcoin/bitcoin-send.service';
import { BitcoinController } from '../src/bitcoin/bitcoin.controller';
import { ChainService } from '../src/bitcoin/chain/chain.service';
import { PrepareCheckLimiter } from '../src/bitcoin/prepare-check-limiter';
import { PrepareLimiter } from '../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../src/bitcoin/submit-limiter';
import { walletError } from '../src/common/wallet-error';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { WalletNetwork, WalletNetworks } from '../src/config/wallet-networks';
import { walletCode } from './bitcoin-fixtures';
import { allFamiliesOff, allFamiliesOn, launchFamilies } from './wallet-families.fixtures';
import { networksWith } from './wallet-networks.fixtures';

const VALID_TOKEN = 'valid-session-token';
const FAMILY_DISABLED = { statusCode: 403, code: 'WalletFamilyDisabled', message: 'WalletFamilyDisabled' };
const BLOCKCHAINS = ['Bitcoin', 'BitcoinTestnet4', 'BitcoinRegtest'];

// A request of the route with the given :blockchain.
function routeOf(blockchain?: string): ExecutionContext {
  const request = { params: blockchain === undefined ? {} : { blockchain } };
  return { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
}

function guard(families: WalletFamilies, switches: Partial<Record<WalletNetwork, boolean>> = {}): BitcoinFamilyGuard {
  return new BitcoinFamilyGuard(families, networksWith(switches, { families }));
}

const BITCOIN_NETWORKS = ['Bitcoin', 'BitcoinMutinynet', 'BitcoinTestnet4', 'BitcoinRegtest'] as const;
const NETWORK_OFF = { status: 403, code: 'WalletNetworkDisabled' };

describe('BitcoinFamilyGuard', () => {
  it.each([
    ['all families on', allFamiliesOn()],
    ['the launch switches', launchFamilies()],
  ])('lets a request through with %s', (_case, families) => {
    expect(guard(families).canActivate(routeOf('Bitcoin'))).toBe(true);
  });

  it('refuses with 403 WalletFamilyDisabled while bitcoin is off', () => {
    expect(walletCode(() => guard(allFamiliesOff()).canActivate(routeOf('Bitcoin')))).toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
  });

  it('refuses when only bitcoin is off', () => {
    const families = new WalletFamilies({ bitcoin: false, spark: true, evm: true });
    expect(walletCode(() => guard(families).canActivate(routeOf('Bitcoin')))).toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
  });

  it('answers the family first while the network is switched off as well', () => {
    expect(walletCode(() => guard(allFamiliesOff(), { Bitcoin: false }).canActivate(routeOf('Bitcoin')))).toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
  });

  // Each network on its own: the one switched off is refused, every other one still passes.
  it.each(BITCOIN_NETWORKS)('refuses only %s while its switch is off', (off) => {
    const subject = guard(allFamiliesOn(), { [off]: false });
    expect(walletCode(() => subject.canActivate(routeOf(off)))).toEqual(NETWORK_OFF);
    for (const other of BITCOIN_NETWORKS.filter((network) => network !== off)) {
      expect(subject.canActivate(routeOf(other))).toBe(true);
    }
  });

  it('refuses every network that is switched off, and none while all are on', () => {
    const none = guard(allFamiliesOn(), {
      Bitcoin: false,
      BitcoinMutinynet: false,
      BitcoinTestnet4: false,
      BitcoinRegtest: false,
    });
    for (const network of BITCOIN_NETWORKS) {
      expect(walletCode(() => none.canActivate(routeOf(network)))).toEqual(NETWORK_OFF);
      expect(guard(allFamiliesOn()).canActivate(routeOf(network))).toBe(true);
    }
  });

  // A network the environment does not answer at all keeps the 404 of its route, also while its switch is off.
  it('lets testnet4 and regtest through on dev to their 404, and refuses a switched-off network dev answers', () => {
    const families = allFamiliesOn();
    const off = { BitcoinMutinynet: false, BitcoinTestnet4: false, BitcoinRegtest: false };
    const subject = new BitcoinFamilyGuard(families, networksWith(off, { families, environment: 'dev' }));
    expect(subject.canActivate(routeOf('BitcoinTestnet4'))).toBe(true);
    expect(subject.canActivate(routeOf('BitcoinRegtest'))).toBe(true);
    expect(walletCode(() => subject.canActivate(routeOf('BitcoinMutinynet')))).toEqual(NETWORK_OFF);
    expect(subject.canActivate(routeOf('Bitcoin'))).toBe(true);
  });

  // An unknown id, a network of another family and a route without :blockchain keep the answer of the route itself.
  it.each([['Litecoin'], ['Waystone'], ['Spark'], ['__proto__'], [undefined]])('lets %p through', (blockchain) => {
    const subject = guard(allFamiliesOn(), { Waystone: false, Spark: false, Lightning: false });
    expect(subject.canActivate(routeOf(blockchain))).toBe(true);
  });
});

// The /v1/wallet/bitcoin routes over HTTP, with the same global ValidationPipe and filter as src/main.ts.
// The order under test: family switch, session, body validation, service.
describe.each([
  ['on', allFamiliesOn()],
  ['off', allFamiliesOff()],
])('/v1/wallet/bitcoin/:blockchain with the bitcoin family %s', (state, families) => {
  const enabled = state === 'on';
  // BitcoinMutinynet is switched off: its routes answer 403 WalletNetworkDisabled while the family is on, and the
  // other networks still work.
  const networks = networksWith({ BitcoinMutinynet: false }, { families });
  let app: INestApplication;
  let baseUrl: string;
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => {
      if (token !== VALID_TOKEN) {
        throw walletError(401, 'SessionInvalid');
      }
      return 'account';
    }),
  };
  const service = {
    prepare: jest.fn(async () => ({})),
    submit: jest.fn(async () => ({ httpStatus: 200, body: {} })),
    outgoing: jest.fn(async () => []),
  };
  // account, fees, and descriptor answer from the database (ChainService, step 3).
  const chain = {
    account: jest.fn(async () => ({})),
    fees: jest.fn(async (blockchain: string) => ({ blockchain })),
    registerDescriptor: jest.fn(async () => ({})),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BitcoinController, BitcoinSendController],
      providers: [
        { provide: WalletFamilies, useValue: families },
        { provide: WalletNetworks, useValue: networks },
        { provide: SessionAccountService, useValue: accounts },
        { provide: ChainService, useValue: chain },
        AccountLimiter,
        { provide: BitcoinSendService, useValue: service },
        PrepareCheckLimiter,
        PrepareLimiter,
        SubmitLimiter,
        SessionGuard,
        BitcoinFamilyGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  // token null sends no Authorization header; omitting it sends the valid session token.
  function call(method: string, path: string, body?: unknown, token: string | null = VALID_TOKEN): Promise<Response> {
    const headers: Record<string, string> = {};
    if (token !== null) {
      headers.authorization = `Bearer ${token}`;
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    return fetch(`${baseUrl}/v1/wallet/bitcoin/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  function expectNothingReached() {
    expect(accounts.requireAccountId).not.toHaveBeenCalled();
    expect(chain.account).not.toHaveBeenCalled();
    expect(chain.fees).not.toHaveBeenCalled();
    expect(chain.registerDescriptor).not.toHaveBeenCalled();
    expect(service.prepare).not.toHaveBeenCalled();
    expect(service.submit).not.toHaveBeenCalled();
    expect(service.outgoing).not.toHaveBeenCalled();
  }

  if (enabled) {
    it.each(BLOCKCHAINS)('answers GET %s/fees through the service with a session', async (blockchain) => {
      const response = await call('GET', `${blockchain}/fees`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ blockchain });
      expect(accounts.requireAccountId).toHaveBeenCalledWith(VALID_TOKEN);
      expect(chain.fees).toHaveBeenCalledWith(blockchain);
    });

    it.each([
      ['POST', 'BitcoinMutinynet/account', { addresses: ['tb1qexample'] }],
      ['GET', 'BitcoinMutinynet/fees', undefined],
      ['POST', 'BitcoinMutinynet/descriptor', { descriptor: 'wpkh(x)' }],
      ['POST', 'BitcoinMutinynet/prepare', { amount: 'max' }],
      ['POST', 'BitcoinMutinynet/submit', { prepareId: 'x' }],
    ])('refuses %s %s of a switched-off network with 403 before the session check', async (method, path, body) => {
      for (const token of [VALID_TOKEN, null, 'not-a-session']) {
        const response = await call(method, path, body, token);
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual({
          statusCode: 403,
          code: 'WalletNetworkDisabled',
          message: 'WalletNetworkDisabled',
        });
      }
      expectNothingReached();
    });

    it('answers 401 SessionRequired without a session', async () => {
      const response = await call('GET', 'BitcoinRegtest/fees', undefined, null);
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({
        statusCode: 401,
        code: 'SessionRequired',
        message: 'SessionRequired',
      });
      expectNothingReached();
    });

    it('answers 401 SessionInvalid for an invalid session', async () => {
      const response = await call('POST', 'BitcoinRegtest/account', { addresses: [] }, 'not-a-session');
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({ code: 'SessionInvalid' });
      expect(chain.account).not.toHaveBeenCalled();
    });
  } else {
    it.each([
      ...BLOCKCHAINS.flatMap((blockchain): Array<[string, string, unknown]> => [
        ['POST', `${blockchain}/account`, { addresses: ['bcrt1qexample'] }],
        ['GET', `${blockchain}/fees`, undefined],
        ['POST', `${blockchain}/descriptor`, { descriptor: 'wpkh(x)' }],
        ['POST', `${blockchain}/prepare`, { amount: 'max' }],
        ['POST', `${blockchain}/submit`, { prepareId: 'x' }],
      ]),
      ['GET', 'Litecoin/fees', undefined],
      ['POST', 'BitcoinRegtest/prepare', []],
    ])('refuses %s %s with 403 before the session check and any lookup', async (method, path, body) => {
      for (const token of [VALID_TOKEN, null, 'not-a-session']) {
        const response = await call(method, path, body, token);
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual(FAMILY_DISABLED);
      }
      expectNothingReached();
    });
  }
});
