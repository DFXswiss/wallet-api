import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { BitcoinFamilyGuard } from '../src/bitcoin/bitcoin-family.guard';
import {
  PREPARE_CHECK_REQUESTS_PER_WINDOW,
  PREPARE_REQUESTS_PER_WINDOW,
  SUBMIT_REQUESTS_PER_WINDOW,
} from '../src/bitcoin/bitcoin-limits';
import { BitcoinSendController } from '../src/bitcoin/bitcoin-send.controller';
import { BitcoinSendService } from '../src/bitcoin/bitcoin-send.service';
import { PrepareCheckLimiter } from '../src/bitcoin/prepare-check-limiter';
import { PrepareLimiter } from '../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../src/bitcoin/submit-limiter';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { walletCode } from './bitcoin-fixtures';
import { CHANGE, DESTINATION, RECEIVE } from './bitcoin-service.fixtures';
import { allFamiliesOn } from './wallet-families.fixtures';
import { errorBody } from './wallet-error.fixtures';
import { WalletNetworks } from '../src/config/wallet-networks';
import { allNetworksOn } from './wallet-networks.fixtures';

// POST /v1/wallet/bitcoin/:blockchain/prepare: the per-account budget applies after the guards and the
// ValidationPipe and before the service, so a refused request reads nothing from the database.
describe('POST /v1/wallet/bitcoin/:blockchain/prepare per-account limit', () => {
  let app: INestApplication;
  const service = {
    prepare: jest.fn(async () => ({ prepareId: 'p' })),
    submit: jest.fn(async () => ({ httpStatus: 202, body: { prepareId: 'p', status: 'queued' } })),
    check: jest.fn(async () => undefined),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BitcoinSendController],
      providers: [
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: WalletNetworks, useValue: allNetworksOn(allFamiliesOn()) },
        { provide: SessionAccountService, useValue: { requireAccountId: async (token: string) => token } },
        { provide: BitcoinSendService, useValue: service },
        PrepareCheckLimiter,
        PrepareLimiter,
        SubmitLimiter,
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

  async function prepare(account: string, body: Record<string, unknown> = {}) {
    const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/BitcoinRegtest/prepare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${account}` },
      body: JSON.stringify({
        addresses: [RECEIVE, CHANGE],
        changeAddress: CHANGE,
        destination: DESTINATION,
        amount: '40000',
        feeRateSatPerVb: 2,
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  }

  it('answers 429 PrepareRateLimited to an account over its budget before the service runs', async () => {
    for (let index = 0; index < PREPARE_REQUESTS_PER_WINDOW; index += 1) {
      await expect(prepare('account-a')).resolves.toMatchObject({ status: 201 });
    }
    await expect(prepare('account-a')).resolves.toEqual({
      status: 429,
      body: errorBody(429, 'PrepareRateLimited'),
    });
    expect(service.prepare).toHaveBeenCalledTimes(PREPARE_REQUESTS_PER_WINDOW);
    await expect(prepare('account-b')).resolves.toMatchObject({ status: 201 });
  });

  it('does not use the budget for a body that fails the type check', async () => {
    for (let index = 0; index < PREPARE_REQUESTS_PER_WINDOW + 1; index += 1) {
      await expect(prepare('account-c', { amount: 40000 })).resolves.toMatchObject({ status: 400 });
    }
    await expect(prepare('account-c')).resolves.toMatchObject({ status: 201 });
  });

  async function submit(account: string, body: Record<string, unknown> = { prepareId: 'p' }) {
    const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/BitcoinRegtest/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${account}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  // POST submit: a submit may wait for the spend lock every account shares, so it has a budget of its own, apart from
  // the one of prepare.
  it('answers 429 SubmitRateLimited to an account over its submit budget before the service runs', async () => {
    for (let index = 0; index < SUBMIT_REQUESTS_PER_WINDOW; index += 1) {
      await expect(submit('account-d')).resolves.toMatchObject({ status: 202 });
    }
    await expect(submit('account-d')).resolves.toEqual({
      status: 429,
      body: errorBody(429, 'SubmitRateLimited'),
    });
    expect(service.submit).toHaveBeenCalledTimes(SUBMIT_REQUESTS_PER_WINDOW);
    await expect(submit('account-e')).resolves.toMatchObject({ status: 202 });
    // The budgets are separate: the account that used up its submits still prepares.
    await expect(prepare('account-d')).resolves.toMatchObject({ status: 201 });
  });

  it('does not use the submit budget for a body that fails the type check', async () => {
    for (let index = 0; index < SUBMIT_REQUESTS_PER_WINDOW + 1; index += 1) {
      await expect(submit('account-f', { prepareId: 1 })).resolves.toMatchObject({ status: 400 });
    }
    await expect(submit('account-f')).resolves.toMatchObject({ status: 202 });
  });

  // POST prepare/:prepareId/check: asked before each signature, so it uses up neither the prepares nor the submits.
  it('answers 429 SubmitRateLimited to an account over its check budget, and it still submits', async () => {
    const check = async (account: string) => {
      const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
      const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/BitcoinRegtest/prepare/p/check`, {
        method: 'POST',
        headers: { authorization: `Bearer ${account}` },
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };
    for (let index = 0; index < PREPARE_CHECK_REQUESTS_PER_WINDOW; index += 1) {
      await expect(check('account-g')).resolves.toEqual({ status: 204, body: null });
    }
    await expect(check('account-g')).resolves.toEqual({ status: 429, body: errorBody(429, 'SubmitRateLimited') });
    expect(service.check).toHaveBeenCalledTimes(PREPARE_CHECK_REQUESTS_PER_WINDOW);
    await expect(submit('account-g')).resolves.toMatchObject({ status: 202 });
    await expect(check('account-h')).resolves.toMatchObject({ status: 204 });
  });
});

describe('SubmitLimiter', () => {
  it('answers 429 SubmitRateLimited beyond the budget of the account', () => {
    const limiter = new SubmitLimiter();
    for (let index = 0; index < SUBMIT_REQUESTS_PER_WINDOW; index += 1) {
      limiter.take('a');
    }
    expect(walletCode(() => limiter.take('a'))).toEqual({ status: 429, code: 'SubmitRateLimited' });
    expect(() => limiter.take('b')).not.toThrow();
  });
});

describe('PrepareLimiter', () => {
  it('answers 429 PrepareRateLimited beyond the budget of the account', () => {
    const limiter = new PrepareLimiter();
    for (let index = 0; index < PREPARE_REQUESTS_PER_WINDOW; index += 1) {
      limiter.take('a');
    }
    expect(walletCode(() => limiter.take('a'))).toEqual({ status: 429, code: 'PrepareRateLimited' });
    expect(() => limiter.take('b')).not.toThrow();
  });
});
