import { HttpException } from '@nestjs/common';
import { Response } from 'express';
import { AuthenticatedRequest } from '../../src/auth/session.guard';
import { BitcoinSendController } from '../../src/bitcoin/bitcoin-send.controller';
import { BitcoinSendService, RETRY_LATER_CODES } from '../../src/bitcoin/bitcoin-send.service';
import { PrepareCheckLimiter } from '../../src/bitcoin/prepare-check-limiter';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../../src/bitcoin/submit-limiter';
import { walletError } from '../../src/common/wallet-error';
import { DataSource } from 'typeorm';
import { HistoryIds } from '../../src/dfx-history/history-ids';
import { featuresWith } from '../wallet-features.fixtures';

/** HistoryIds with the switch `opaqueHistoryIds`, whose ids come from a map instead of the database. */
function historyIdsFake(enabled: boolean): HistoryIds {
  const ids = new HistoryIds(
    { query: jest.fn() } as unknown as DataSource,
    featuresWith({ opaqueHistoryIds: enabled }),
  );
  jest
    .spyOn(ids, 'ids')
    .mockImplementation(async (_account, keys) => new Map(keys.map((key) => [key, `h-${key.slice(-22)}`])));
  return ids;
}

function setup(
  service: Partial<Record<'prepare' | 'submit' | 'cancel' | 'check', jest.Mock>>,
  historyIds?: HistoryIds,
) {
  const limiter = { take: jest.fn() };
  const submits = { take: jest.fn() };
  const checks = { take: jest.fn() };
  const controller = new BitcoinSendController(
    service as unknown as BitcoinSendService,
    limiter as unknown as PrepareLimiter,
    submits as unknown as SubmitLimiter,
    checks as unknown as PrepareCheckLimiter,
    historyIds,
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
  const request = { walletAccountId: 'acc' } as AuthenticatedRequest;
  return { controller, limiter, submits, checks, headers, response, request };
}

describe('BitcoinSendController', () => {
  it('takes the prepare budget, then answers the service', async () => {
    const prepare = jest.fn(async () => ({ prepareId: 'p' }));
    const { controller, limiter, request, response, headers } = setup({ prepare });
    await expect(
      controller.prepare(request, 'BitcoinRegtest', {} as never, response as unknown as Response),
    ).resolves.toEqual({
      prepareId: 'p',
    });
    expect(limiter.take).toHaveBeenCalledWith('acc');
    expect(prepare).toHaveBeenCalledWith('acc', 'BitcoinRegtest', {});
    expect(headers).toEqual({});
  });

  it.each([...RETRY_LATER_CODES])('adds Retry-After to %s', async (code) => {
    const status = code === 'AccountSyncPending' ? 409 : 503;
    const { controller, request, response, headers } = setup({
      prepare: jest.fn(async () => Promise.reject(walletError(status, code))),
    });
    await expect(
      controller.prepare(request, 'BitcoinRegtest', {} as never, response as unknown as Response),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code }),
    });
    expect(headers).toEqual({ 'Retry-After': '5' });
  });

  it.each<[string, unknown]>([
    ['another wallet error', walletError(422, 'InsufficientFunds')],
    ['a payment that was sent already', walletError(409, 'PaymentUnresolved', { reason: 'alreadySent' })],
    ['an exception with a text body', new HttpException('text', 500)],
    ['an error that is no HTTP exception', new Error('boom')],
  ])('passes %s on without Retry-After', async (_case, error) => {
    const { controller, request, response, headers } = setup({ prepare: jest.fn(async () => Promise.reject(error)) });
    await expect(
      controller.prepare(request, 'BitcoinRegtest', {} as never, response as unknown as Response),
    ).rejects.toBe(error);
    expect(headers).toEqual({});
  });

  it('answers submit with the status code of the result', async () => {
    const body = { txid: 't', prepareId: 'p', status: 'queued', alreadySubmitted: false };
    const submit = jest.fn(async () => ({ httpStatus: 202, body }));
    const { controller, limiter, submits, request, response } = setup({ submit });
    // The session key goes to the service for the passkey confirmation of the payment (transactionPasskeyConfirmation).
    request.walletSessionKey = 'session-key';
    await expect(
      controller.submit(request, 'BitcoinRegtest', { prepareId: 'p' }, response as unknown as Response),
    ).resolves.toBe(body);
    expect(response.statusCode).toBe(202);
    expect(submit).toHaveBeenCalledWith('acc', 'BitcoinRegtest', { prepareId: 'p' }, 'session-key');
    expect(submits.take).toHaveBeenCalledWith('acc');
    expect(limiter.take).not.toHaveBeenCalled();
  });

  it('adds historyId to the answer of submit while opaqueHistoryIds is on, and nothing while it is off', async () => {
    const body = { txid: 'ab'.repeat(32), prepareId: 'p', status: 'broadcast', alreadySubmitted: false };
    const on = historyIdsFake(true);
    const labelled = setup({ submit: jest.fn(async () => ({ httpStatus: 200, body })) }, on);
    await expect(
      labelled.controller.submit(
        labelled.request,
        'Bitcoin',
        { prepareId: 'p' },
        labelled.response as unknown as Response,
      ),
    ).resolves.toEqual({ ...body, historyId: `h-${'ab'.repeat(11)}` });
    expect(on.ids).toHaveBeenCalledWith('acc', [`c-Bitcoin-${'ab'.repeat(32)}`]);
    expect(labelled.response.statusCode).toBe(200);

    const off = historyIdsFake(false);
    const plain = setup({ submit: jest.fn(async () => ({ httpStatus: 202, body })) }, off);
    await expect(
      plain.controller.submit(plain.request, 'Bitcoin', { prepareId: 'p' }, plain.response as unknown as Response),
    ).resolves.toEqual(body);
    expect(off.ids).not.toHaveBeenCalled();
  });

  it('does not reach the service for a submit beyond the budget', async () => {
    const submit = jest.fn();
    const { controller, submits, request, response } = setup({ submit });
    const refused = walletError(429, 'SubmitRateLimited');
    submits.take.mockImplementation(() => {
      throw refused;
    });
    await expect(
      controller.submit(request, 'BitcoinRegtest', { prepareId: 'p' }, response as unknown as Response),
    ).rejects.toBe(refused);
    expect(submit).not.toHaveBeenCalled();
  });

  it('cancels a prepared payment without the prepare budget', async () => {
    const cancel = jest.fn(async () => undefined);
    const { controller, limiter, request, response, headers } = setup({ cancel });
    await expect(
      controller.cancel(request, 'BitcoinRegtest', 'p', response as unknown as Response),
    ).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'p');
    expect(limiter.take).not.toHaveBeenCalled();
    expect(headers).toEqual({});
  });

  it.each<[unknown, Record<string, string>]>([
    [walletError(503, 'SpendLockBusy'), { 'Retry-After': '5' }],
    [walletError(409, 'PrepareAlreadySubmitted'), {}],
  ])('adds Retry-After to a cancel only when it may be tried again (%#)', async (error, expected) => {
    const { controller, request, response, headers } = setup({ cancel: jest.fn(async () => Promise.reject(error)) });
    await expect(controller.cancel(request, 'BitcoinRegtest', 'p', response as unknown as Response)).rejects.toBe(
      error,
    );
    expect(headers).toEqual(expected);
  });

  it('checks a prepared payment with the budget of its own', async () => {
    const check = jest.fn(async () => undefined);
    const { controller, limiter, submits, checks, request, response } = setup({ check });
    await expect(
      controller.check(request, 'BitcoinRegtest', 'p', response as unknown as Response),
    ).resolves.toBeUndefined();
    expect(checks.take).toHaveBeenCalledWith('acc');
    expect(check).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'p');
    expect(limiter.take).not.toHaveBeenCalled();
    expect(submits.take).not.toHaveBeenCalled();
    // Beyond the budget, the service is not asked.
    const refused = walletError(429, 'SubmitRateLimited');
    checks.take.mockImplementation(() => {
      throw refused;
    });
    await expect(controller.check(request, 'BitcoinRegtest', 'p', response as unknown as Response)).rejects.toBe(
      refused,
    );
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('passes a refusal of the check on', async () => {
    const refused = walletError(410, 'PrepareExpired', { reason: 'inputsSpent' });
    const { controller, request, response, headers } = setup({ check: jest.fn(async () => Promise.reject(refused)) });
    await expect(controller.check(request, 'BitcoinRegtest', 'p', response as unknown as Response)).rejects.toBe(
      refused,
    );
    expect(headers).toEqual({});
  });

  it.each<[unknown, Record<string, string>]>([
    [walletError(503, 'SpendLockBusy'), { 'Retry-After': '5' }],
    [walletError(404, 'PrepareNotFound'), {}],
  ])('adds Retry-After to a submit only when it may be tried again (%#)', async (error, expected) => {
    const { controller, request, response, headers } = setup({ submit: jest.fn(async () => Promise.reject(error)) });
    await expect(
      controller.submit(request, 'BitcoinRegtest', { prepareId: 'p' }, response as unknown as Response),
    ).rejects.toBe(error);
    expect(headers).toEqual(expected);
  });
});
