import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { AccountLimiter } from '../src/bitcoin/account-limiter';
import { BitcoinFamilyGuard } from '../src/bitcoin/bitcoin-family.guard';
import { ACCOUNT_REQUESTS_PER_WINDOW } from '../src/bitcoin/bitcoin-limits';
import { BitcoinSendService } from '../src/bitcoin/bitcoin-send.service';
import { BitcoinController } from '../src/bitcoin/bitcoin.controller';
import { ChainService } from '../src/bitcoin/chain/chain.service';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { walletCode } from './bitcoin-fixtures';
import { RECEIVE } from './bitcoin-service.fixtures';
import { allFamiliesOn } from './wallet-families.fixtures';
import { errorBody } from './wallet-error.fixtures';
import { WalletNetworks } from '../src/config/wallet-networks';
import { allNetworksOn } from './wallet-networks.fixtures';

// POST /v1/wallet/bitcoin/:blockchain/account: the per-account budget applies after the guards and the ValidationPipe
// and before the service, so a refused request reads and writes nothing in the database.
describe('POST /v1/wallet/bitcoin/:blockchain/account per-account limit', () => {
  let app: INestApplication;
  // The shape ChainService.account answers: the history rows and what the route read alongside on the same snapshot
  // (README.md "Sales": the account's sales as well).
  const chain = {
    account: jest.fn(async () => ({
      history: [],
      alongside: { outgoing: [], unresolvedPayment: null, sales: new Map(), swaps: new Map() },
    })),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BitcoinController],
      providers: [
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: WalletNetworks, useValue: allNetworksOn(allFamiliesOn()) },
        { provide: SessionAccountService, useValue: { requireAccountId: async (token: string) => token } },
        { provide: ChainService, useValue: chain },
        // What `POST account` calls of the send service: the reservations and the history as they are.
        {
          provide: BitcoinSendService,
          useValue: {
            historyWithSpeedUp: (view: unknown) => view,
            speedUpReservations: async (): Promise<ReadonlySet<string> | undefined> => undefined,
            sales: async () => new Map(),
            swaps: async () => new Map(),
          },
        },
        AccountLimiter,
        SessionGuard,
        BitcoinFamilyGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    const filter = new WalletExceptionFilter();
    app.use(json({ limit: '1mb' }));
    app.use(walletParserErrorMiddleware(filter));
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(filter);
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  async function account(walletAccount: string, body: Record<string, unknown> = { addresses: [RECEIVE] }) {
    const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/BitcoinRegtest/account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${walletAccount}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  it('answers 429 AccountRateLimited to an account over its budget before the service runs', async () => {
    for (let index = 0; index < ACCOUNT_REQUESTS_PER_WINDOW; index += 1) {
      await expect(account('account-a')).resolves.toMatchObject({ status: 200, body: { outgoing: [] } });
    }
    await expect(account('account-a')).resolves.toEqual({
      status: 429,
      body: errorBody(429, 'AccountRateLimited'),
    });
    expect(chain.account).toHaveBeenCalledTimes(ACCOUNT_REQUESTS_PER_WINDOW);
    await expect(account('account-b')).resolves.toMatchObject({ status: 200 });
  });

  it('does not use the budget for a body that fails the type check', async () => {
    for (let index = 0; index < ACCOUNT_REQUESTS_PER_WINDOW + 1; index += 1) {
      await expect(account('account-c', { addresses: RECEIVE })).resolves.toMatchObject({ status: 400 });
    }
    await expect(account('account-c')).resolves.toMatchObject({ status: 200 });
  });
});

describe('AccountLimiter', () => {
  it('answers 429 AccountRateLimited beyond the budget of the account', () => {
    const limiter = new AccountLimiter();
    for (let index = 0; index < ACCOUNT_REQUESTS_PER_WINDOW; index += 1) {
      limiter.take('a');
    }
    expect(walletCode(() => limiter.take('a'))).toEqual({ status: 429, code: 'AccountRateLimited' });
    expect(() => limiter.take('b')).not.toThrow();
  });
});
