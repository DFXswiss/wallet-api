import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { AccountLimiter } from '../src/bitcoin/account-limiter';
import { BitcoinFamilyGuard } from '../src/bitcoin/bitcoin-family.guard';
import { BitcoinSendController } from '../src/bitcoin/bitcoin-send.controller';
import { BitcoinSendService, MAX_FEE_AGE_MS } from '../src/bitcoin/bitcoin-send.service';
import { BitcoinController } from '../src/bitcoin/bitcoin.controller';
import { ChainService } from '../src/bitcoin/chain/chain.service';
import { ChainStore } from '../src/bitcoin/chain/chain.store';
import { customFeeRateLimits } from '../src/bitcoin/fee-estimates';
import { PrepareCheckLimiter } from '../src/bitcoin/prepare-check-limiter';
import { PrepareLimiter } from '../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../src/bitcoin/submit-limiter';
import { walletError } from '../src/common/wallet-error';
import { WALLET_ERROR_CATALOG } from '../src/common/wallet-error-catalog';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { WalletFeatures } from '../src/config/wallet-features';
import { isolatedConfig, walletCodeAsync } from './bitcoin-fixtures';
import { ACCOUNT, CHANGE, DESTINATION, RECEIVE } from './bitcoin-service.fixtures';
import { sendSetup } from './send/send.fixtures';
import { allFamiliesOn } from './wallet-families.fixtures';
import { featuresWith } from './wallet-features.fixtures';
import { WalletNetworks } from '../src/config/wallet-networks';
import { allNetworksOn } from './wallet-networks.fixtures';

const REGTEST = 'BitcoinRegtest';

// The narrow bound of customFeeRate alone; the wide bound of nextBlockFee is in next-block-fee.spec.ts.
const ON = () => featuresWith({ customFeeRate: true, nextBlockFee: false });
const OFF = () => featuresWith({ customFeeRate: false, nextBlockFee: false });

/** The full error body of `FeeRateOutOfRange` with its bounds. */
function outOfRange(min: number, max: number) {
  const entry = WALLET_ERROR_CATALOG.FeeRateOutOfRange;
  return {
    statusCode: 422,
    code: 'FeeRateOutOfRange',
    message: 'FeeRateOutOfRange',
    userMessage: entry.userMessage,
    retryable: false,
    min,
    max,
  };
}

/** The body of a refused promise's HttpException. */
async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return (error as { getResponse: () => unknown }).getResponse();
  }
  throw new Error('Expected a wallet error');
}

describe('the bounds of a custom fee rate', () => {
  it.each<[number, number]>([
    [0.1, 10],
    [0.2, 10],
    [1, 10],
    [2, 10],
    [2.5, 12.5],
    [3, 15],
    [12.4, 62],
    [12, 60],
    [199, 995],
    [200, 1000],
    [201, 1000],
    [5000, 1000],
  ])('takes fast %s to the bounds 0.1 (the relay minimum) to %s', (fast, max) => {
    expect(customFeeRateLimits({ fast, normal: 0.1, slow: 0.1 })).toEqual({ min: 0.1, max });
  });

  it('has a fixed user sentence without the bounds, and is final', () => {
    expect(WALLET_ERROR_CATALOG.FeeRateOutOfRange).toEqual({
      userMessage: 'This fee rate is not possible right now. Please enter a fee rate within the limits shown.',
      retryable: false,
    });
    expect(walletError(422, 'FeeRateOutOfRange', { min: 1, max: 15 }).getResponse()).toEqual(outOfRange(1, 15));
  });
});

describe('GET fees with the feature customFeeRate', () => {
  /** A ChainService whose database holds `row` as the fee estimates of every blockchain. */
  function chain(row: { estimates: Record<string, number>; syncedAt: Date } | undefined, features?: WalletFeatures) {
    const store = { fees: async () => row };
    return new ChainService(
      isolatedConfig({ ENVIRONMENT: 'loc' }),
      store as unknown as ChainStore,
      allFamiliesOn(),
      features,
    );
  }
  const now = new Date('2026-12-11T12:00:00Z');
  const row = { estimates: { '1': 12.4, '6': 6, '144': 2 }, syncedAt: new Date(now.getTime() - 1_000) };
  const before = {
    blockchain: REGTEST,
    source: 'sync',
    unit: 'sat/vB',
    rates: { fast: 12.4, normal: 6, slow: 2 },
    syncedAt: row.syncedAt.toISOString(),
    stale: false,
  };

  it('adds the bounds from the stored rates while it is on', async () => {
    await expect(chain(row, ON()).fees(REGTEST, now)).resolves.toEqual({ ...before, custom: { min: 0.1, max: 62 } });
  });

  it('adds the bounds from the fallback rates while it is on', async () => {
    await expect(chain(undefined, ON()).fees(REGTEST, now)).resolves.toEqual({
      blockchain: REGTEST,
      source: 'fallback',
      unit: 'sat/vB',
      rates: { fast: 3, normal: 2, slow: 1 },
      syncedAt: null,
      stale: false,
      custom: { min: 0.1, max: 15 },
    });
  });

  it('answers exactly as before the feature while it is off, or without features', async () => {
    for (const features of [OFF(), undefined]) {
      const answer = await chain(row, features).fees(REGTEST, now);
      expect(answer).toEqual(before);
      expect(Object.keys(answer)).not.toContain('custom');
    }
  });

  it('still answers 503 FeeEstimatesUnavailable without estimates and fallback while it is on', async () => {
    expect(await walletCodeAsync(() => chain(undefined, ON()).fees('Bitcoin', now))).toEqual({
      status: 503,
      code: 'FeeEstimatesUnavailable',
    });
  });
});

describe('POST prepare with a custom fee rate', () => {
  function funded(features?: WalletFeatures) {
    const context = sendSetup({ features });
    context.store.fund(100_000, 'a');
    context.store.synced(CHANGE);
    return context;
  }

  // The memory store holds the estimates { 1: 3, 6: 2, 144: 1 }: fast 3, so the bounds are 0.1 to 15.
  it('accepts a rate within the bounds and answers the bounds with the fee while it is on', async () => {
    const { service } = funded(ON());
    // 141 vB: the fee is ceil(rate × 141) sats, so 0.1 sat/vB pays 15 sats and never less than the rate.
    for (const [rate, fee] of [
      [0.1, 15],
      [0.2, 29],
      [1, 141],
      [1.3, 184],
      [15, 2115],
    ]) {
      const prepared = await funded(ON()).service.prepare(ACCOUNT, REGTEST, {
        addresses: [RECEIVE, CHANGE],
        changeAddress: CHANGE,
        destination: DESTINATION,
        amount: '40000',
        feeRateSatPerVb: rate,
      });
      expect(prepared).toMatchObject({ feeRate: rate, fee, vsize: 141, feeRateLimits: { min: 0.1, max: 15 } });
      expect(prepared.fee / prepared.vsize).toBeGreaterThanOrEqual(rate);
    }
    // A choice gets no bounds.
    const choice = await service.prepare(ACCOUNT, REGTEST, {
      addresses: [RECEIVE, CHANGE],
      changeAddress: CHANGE,
      destination: DESTINATION,
      amount: '40000',
      feeRate: 'fast',
    });
    expect(choice).toMatchObject({ feeRate: 3 });
    expect(Object.keys(choice)).not.toContain('feeRateLimits');
  });

  it('answers 422 FeeRateOutOfRange with the bounds above them, and stores nothing', async () => {
    const { service, store } = funded(ON());
    const dto = {
      addresses: [RECEIVE, CHANGE],
      changeAddress: CHANGE,
      destination: DESTINATION,
      amount: '40000',
      feeRateSatPerVb: 16,
    };
    expect(await errorOf(service.prepare(ACCOUNT, REGTEST, dto))).toEqual(outOfRange(0.1, 15));
    expect(store.prepared.size).toBe(0);
    expect(store.locks).toEqual([]);
    // Higher estimates raise the bound.
    store.fees = { estimates: { '1': 4 }, ageMs: 0 };
    await expect(service.prepare(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({
      feeRate: 16,
      feeRateLimits: { min: 0.1, max: 20 },
    });
  });

  it('keeps 400 FeeRateChoiceInvalid for rates that are no multiple of 0.1 from 0.1 to 1000 while it is on', async () => {
    const { service } = funded(ON());
    for (const feeRateSatPerVb of [0, 0.05, 0.15, 1001]) {
      expect(
        await walletCodeAsync(() =>
          service.prepare(ACCOUNT, REGTEST, {
            addresses: [RECEIVE, CHANGE],
            changeAddress: CHANGE,
            destination: DESTINATION,
            amount: '40000',
            feeRateSatPerVb,
          }),
        ),
      ).toEqual({ status: 400, code: 'FeeRateChoiceInvalid' });
    }
  });

  it('answers like a choice while the estimates are missing, old or empty and it is on', async () => {
    const { service, store } = funded(ON());
    const dto = {
      addresses: [RECEIVE, CHANGE],
      changeAddress: CHANGE,
      destination: DESTINATION,
      amount: '40000',
      feeRateSatPerVb: 2,
    };
    store.fees = undefined;
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto))).toEqual({
      status: 503,
      code: 'FeeEstimatesStale',
    });
    store.fees = { estimates: { '1': 3 }, ageMs: MAX_FEE_AGE_MS + 1 };
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, dto))).toEqual({
      status: 503,
      code: 'FeeEstimatesStale',
    });
    // Empty estimates on regtest outside prd: the fallback rates (fast 3) give the bounds.
    store.fees = { estimates: {}, ageMs: 0 };
    await expect(service.prepare(ACCOUNT, REGTEST, dto)).resolves.toMatchObject({
      feeRateLimits: { min: 0.1, max: 15 },
    });
  });

  it('answers exactly as before the feature while it is off or without features', async () => {
    for (const features of [OFF(), undefined]) {
      const { service, store } = funded(features);
      // No estimate is read: missing estimates do not matter, and any rate from 1 to 1000 is taken.
      store.fees = undefined;
      const prepared = await service.prepare(ACCOUNT, REGTEST, {
        addresses: [RECEIVE, CHANGE],
        changeAddress: CHANGE,
        destination: DESTINATION,
        amount: '40000',
        feeRateSatPerVb: 100,
      });
      expect(prepared).toMatchObject({ feeRate: 100, fee: 14_100 });
      expect(Object.keys(prepared)).not.toContain('feeRateLimits');
    }
  });
});

describe('the custom fee rate over HTTP', () => {
  const VALID_TOKEN = 'valid-session-token';

  async function start(features: WalletFeatures): Promise<{ app: INestApplication; baseUrl: string }> {
    const send = sendSetup({ features });
    send.store.fund(100_000, 'a');
    send.store.synced(CHANGE);
    const fees = { estimates: { '1': 3, '6': 2, '144': 1 }, syncedAt: new Date() };
    const chain = new ChainService(
      isolatedConfig({ ENVIRONMENT: 'loc' }),
      { fees: async () => fees } as unknown as ChainStore,
      allFamiliesOn(),
      features,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [BitcoinController, BitcoinSendController],
      providers: [
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: WalletNetworks, useValue: allNetworksOn(allFamiliesOn()) },
        { provide: SessionAccountService, useValue: { requireAccountId: async () => ACCOUNT } },
        { provide: ChainService, useValue: chain },
        { provide: AccountLimiter, useValue: { take: () => undefined } },
        { provide: BitcoinSendService, useValue: send.service },
        PrepareCheckLimiter,
        { provide: PrepareLimiter, useValue: { take: () => undefined } },
        { provide: SubmitLimiter, useValue: { take: () => undefined } },
        SessionGuard,
        BitcoinFamilyGuard,
      ],
    }).compile();
    const app = moduleRef.createNestApplication({ bodyParser: false });
    const filter = new WalletExceptionFilter();
    app.use(json({ limit: '1mb' }));
    app.use(walletParserErrorMiddleware(filter));
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(filter);
    await app.listen(0, '127.0.0.1');
    return { app, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
  }

  async function call(baseUrl: string, method: string, path: string, body?: unknown) {
    const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${VALID_TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  const prepareBody = (feeRateSatPerVb: number) => ({
    addresses: [RECEIVE, CHANGE],
    changeAddress: CHANGE,
    destination: DESTINATION,
    amount: '40000',
    feeRateSatPerVb,
  });

  it('answers the bounds, the 422 with min and max, and the limits of a prepare while it is on', async () => {
    const { app, baseUrl } = await start(ON());
    try {
      const fees = await call(baseUrl, 'GET', `${REGTEST}/fees`);
      expect(fees.status).toBe(200);
      expect(fees.body.custom).toEqual({ min: 0.1, max: 15 });
      // The 422 carries the fractional lower bound 0.1 over HTTP, too.
      await expect(call(baseUrl, 'POST', `${REGTEST}/prepare`, prepareBody(16))).resolves.toEqual({
        status: 422,
        body: outOfRange(0.1, 15),
      });
      const prepared = await call(baseUrl, 'POST', `${REGTEST}/prepare`, prepareBody(15));
      expect(prepared.status).toBe(201);
      expect(prepared.body).toMatchObject({ feeRate: 15, fee: 141 * 15, feeRateLimits: { min: 0.1, max: 15 } });
      const lowest = await call(baseUrl, 'POST', `${REGTEST}/prepare`, prepareBody(0.1));
      expect(lowest.status).toBe(201);
      expect(lowest.body).toMatchObject({ feeRate: 0.1, fee: 15, vsize: 141 });
    } finally {
      await app.close();
    }
  });

  it('answers as before the feature while it is off', async () => {
    const { app, baseUrl } = await start(OFF());
    try {
      const fees = await call(baseUrl, 'GET', `${REGTEST}/fees`);
      expect(fees.status).toBe(200);
      expect(Object.keys(fees.body).sort()).toEqual(['blockchain', 'rates', 'source', 'stale', 'syncedAt', 'unit']);
      const prepared = await call(baseUrl, 'POST', `${REGTEST}/prepare`, prepareBody(16));
      expect(prepared.status).toBe(201);
      expect(prepared.body).toMatchObject({ feeRate: 16 });
      expect(Object.keys(prepared.body)).not.toContain('feeRateLimits');
    } finally {
      await app.close();
    }
  });
});
