import { HttpException } from '@nestjs/common';
import { Response } from 'express';
import { AuthenticatedRequest } from '../../src/auth/session.guard';
import { AccountLimiter } from '../../src/bitcoin/account-limiter';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { UltraController } from '../../src/bitcoin/ultra/ultra.controller';
import { UltraService } from '../../src/bitcoin/ultra/ultra.service';
import { walletError } from '../../src/common/wallet-error';

type Method = 'registerDescriptor' | 'account' | 'prepare' | 'combine' | 'submit';

function setup(service: Partial<Record<Method, jest.Mock>>) {
  const accounts = { take: jest.fn() };
  const prepares = { take: jest.fn() };
  const controller = new UltraController(
    service as unknown as UltraService,
    accounts as unknown as AccountLimiter,
    prepares as unknown as PrepareLimiter,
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
    await expect(controller.submit(request, 'BitcoinRegtest', { preparedId: 'p', psbt: 'x' }, response)).resolves.toBe(
      body,
    );
    expect(response.statusCode).toBe(202);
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
