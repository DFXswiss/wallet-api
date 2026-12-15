import { HttpException } from '@nestjs/common';
import { Response } from 'express';
import { AuthenticatedRequest } from '../../src/auth/session.guard';
import { AccountLimiter } from '../../src/bitcoin/account-limiter';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { UltraController } from '../../src/bitcoin/ultra/ultra.controller';
import { UltraService } from '../../src/bitcoin/ultra/ultra.service';
import {
  ULTRA_SIGNATURE_REQUESTS_PER_WINDOW,
  UltraSignatureLimiter,
} from '../../src/bitcoin/ultra/ultra-signature-limiter';
import { walletError } from '../../src/common/wallet-error';

type Method = 'registerDescriptor' | 'account' | 'prepare' | 'combine' | 'submit';

function setup(service: Partial<Record<Method, jest.Mock>>) {
  const accounts = { take: jest.fn() };
  const prepares = { take: jest.fn() };
  const signatures = new UltraSignatureLimiter();
  const controller = new UltraController(
    service as unknown as UltraService,
    accounts as unknown as AccountLimiter,
    prepares as unknown as PrepareLimiter,
    signatures,
  );
  const headers: Record<string, string> = {};
  const response = {
    statusCode: 200,
    setHeader: (name: string, value: string) => (headers[name] = value),
    status(code: number) {
      this.statusCode = code;
      return this;
    },
  };
  return {
    controller,
    accounts,
    prepares,
    signatures,
    headers,
    response: response as typeof response & Response,
    request: { walletAccountId: 'acc' } as AuthenticatedRequest,
  };
}

describe('UltraController', () => {
  it('passes descriptor, account and combine to the service; account takes the account budget', async () => {
    const registerDescriptor = jest.fn(async () => ({ id: 'u' }));
    const account = jest.fn(async () => ({ wallets: [] }));
    const combine = jest.fn(async () => ({ complete: false }));
    const { controller, accounts, request } = setup({ registerDescriptor, account, combine });
    await expect(controller.descriptor(request, 'BitcoinRegtest', { descriptor: 'd' })).resolves.toEqual({ id: 'u' });
    expect(registerDescriptor).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'd');
    await expect(controller.account(request, 'BitcoinRegtest', {})).resolves.toEqual({ wallets: [] });
    expect(accounts.take).toHaveBeenCalledWith('acc');
    await expect(controller.combine(request, 'BitcoinRegtest', { preparedId: 'p', psbts: [] })).resolves.toEqual({
      complete: false,
    });
    expect(combine).toHaveBeenCalledWith('acc', 'BitcoinRegtest', { preparedId: 'p', psbts: [] });
  });

  it('shares one budget of combine and submit per account, taken before the service runs', async () => {
    const combine = jest.fn(async () => ({ complete: false }));
    const submit = jest.fn(async () => ({ httpStatus: 200, body: {} }));
    const { controller, request, response } = setup({ combine, submit });
    for (let call = 0; call < ULTRA_SIGNATURE_REQUESTS_PER_WINDOW / 2; call++) {
      await controller.combine(request, 'BitcoinRegtest', { preparedId: 'p', psbts: [] });
      await controller.submit(request, 'BitcoinRegtest', { preparedId: 'p', psbt: 'x' }, response);
    }
    for (const run of [
      () => controller.combine(request, 'BitcoinRegtest', { preparedId: 'p', psbts: [] }),
      () => controller.submit(request, 'BitcoinRegtest', { preparedId: 'p', psbt: 'x' }, response),
    ]) {
      let refusal: unknown;
      try {
        await run();
      } catch (error) {
        refusal = error;
      }
      expect((refusal as HttpException).getResponse()).toMatchObject({ statusCode: 429, code: 'SignatureRateLimited' });
    }
    expect(combine).toHaveBeenCalledTimes(ULTRA_SIGNATURE_REQUESTS_PER_WINDOW / 2);
    expect(submit).toHaveBeenCalledTimes(ULTRA_SIGNATURE_REQUESTS_PER_WINDOW / 2);
    // Another account has its own budget.
    await controller.combine({ walletAccountId: 'other' } as AuthenticatedRequest, 'BitcoinRegtest', {
      preparedId: 'p',
      psbts: [],
    });
  });

  it('takes the prepare budget, then answers the service', async () => {
    const prepare = jest.fn(async () => ({ preparedId: 'p' }));
    const { controller, prepares, request, response, headers } = setup({ prepare });
    await expect(controller.prepare(request, 'BitcoinRegtest', {} as never, response)).resolves.toEqual({
      preparedId: 'p',
    });
    expect(prepares.take).toHaveBeenCalledWith('acc');
    expect(headers).toEqual({});
  });

  it.each<[unknown, Record<string, string>]>([
    [walletError(409, 'AccountSyncPending'), { 'Retry-After': '5' }],
    [walletError(422, 'InsufficientFunds'), {}],
    [new HttpException('text', 500), {}],
    [new Error('boom'), {}],
  ])('adds Retry-After to a prepare only when it may be tried again (%#)', async (error, expected) => {
    const { controller, request, response, headers } = setup({ prepare: jest.fn(async () => Promise.reject(error)) });
    await expect(controller.prepare(request, 'BitcoinRegtest', {} as never, response)).rejects.toBe(error);
    expect(headers).toEqual(expected);
  });

  it('answers submit with the status code of the result', async () => {
    const body = { txid: 't', prepareId: 'p', status: 'queued', alreadySubmitted: false };
    const submit = jest.fn(async () => ({ httpStatus: 202, body }));
    const { controller, request, response } = setup({ submit });
    // The session key goes to the service for the passkey confirmation of the payment (transactionPasskeyConfirmation).
    request.walletSessionKey = 'session-key';
    await expect(controller.submit(request, 'BitcoinRegtest', { preparedId: 'p', psbt: 'x' }, response)).resolves.toBe(
      body,
    );
    expect(response.statusCode).toBe(202);
    expect(submit).toHaveBeenCalledWith('acc', 'BitcoinRegtest', { preparedId: 'p', psbt: 'x' }, 'session-key');
  });

  it.each<[unknown, Record<string, string>]>([
    [walletError(503, 'SpendLockBusy'), { 'Retry-After': '5' }],
    [walletError(404, 'PrepareNotFound'), {}],
  ])('adds Retry-After to a submit only when it may be tried again (%#)', async (error, expected) => {
    const { controller, request, response, headers } = setup({ submit: jest.fn(async () => Promise.reject(error)) });
    await expect(controller.submit(request, 'BitcoinRegtest', { preparedId: 'p', psbt: 'x' }, response)).rejects.toBe(
      error,
    );
    expect(headers).toEqual(expected);
  });
});
