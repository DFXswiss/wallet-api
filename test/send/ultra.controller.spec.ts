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
import { DataSource } from 'typeorm';
import { HistoryIds } from '../../src/dfx-history/history-ids';
import { featuresWith } from '../wallet-features.fixtures';

const TX_A = 'aa'.repeat(32);
const TX_B = 'bb'.repeat(32);
const TX_C = 'cc'.repeat(32);
const idOf = (txid: string) => `h-${txid.slice(-22)}`;

type Method = 'challenge' | 'registerDescriptor' | 'removeDescriptor' | 'account' | 'prepare' | 'combine' | 'submit';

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

function setup(service: Partial<Record<Method, jest.Mock>>, historyIds?: HistoryIds) {
  const accounts = { take: jest.fn() };
  const prepares = { take: jest.fn() };
  const signatures = new UltraSignatureLimiter();
  const controller = new UltraController(
    service as unknown as UltraService,
    accounts as unknown as AccountLimiter,
    prepares as unknown as PrepareLimiter,
    signatures,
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
    const { controller, accounts, request, response } = setup({ registerDescriptor, account, combine });
    await expect(controller.descriptor(request, 'BitcoinRegtest', { descriptor: 'd' }, response)).resolves.toEqual({
      id: 'u',
    });
    expect(registerDescriptor).toHaveBeenCalledWith('acc', 'BitcoinRegtest', { descriptor: 'd' });
    await expect(controller.account(request, 'BitcoinRegtest', {})).resolves.toEqual({ wallets: [] });
    expect(accounts.take).toHaveBeenCalledWith('acc');
    await expect(controller.combine(request, 'BitcoinRegtest', { preparedId: 'p', psbts: [] })).resolves.toEqual({
      complete: false,
    });
    expect(combine).toHaveBeenCalledWith('acc', 'BitcoinRegtest', { preparedId: 'p', psbts: [] });
  });

  it('passes the challenge and the removal of a key set to the service', async () => {
    const challenge = jest.fn(async () => ({ challengeId: 'c' }));
    const removeDescriptor = jest.fn(async () => undefined);
    const { controller, request, response, headers } = setup({ challenge, removeDescriptor });
    await expect(controller.challenge(request, 'BitcoinRegtest', { descriptor: 'd' })).resolves.toEqual({
      challengeId: 'c',
    });
    expect(challenge).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'd');
    await expect(controller.remove(request, 'BitcoinRegtest', { id: 'i' }, response)).resolves.toBeUndefined();
    expect(removeDescriptor).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'i');
    expect(headers).toEqual({});
  });

  it('counts a registration with proofs and a removal in the budget of the signatures, one without proofs not', async () => {
    const registerDescriptor = jest.fn(async () => ({ id: 'u' }));
    const removeDescriptor = jest.fn(async () => undefined);
    const { controller, request, response } = setup({ registerDescriptor, removeDescriptor });
    const proven = { descriptor: 'd', challengeId: 'c', proofs: [{ fingerprint: 'f', signature: 's' }] };
    for (let call = 0; call < ULTRA_SIGNATURE_REQUESTS_PER_WINDOW / 2; call++) {
      await controller.descriptor(request, 'BitcoinRegtest', proven, response);
      await controller.remove(request, 'BitcoinRegtest', { id: 'i' }, response);
    }
    for (const run of [
      () => controller.descriptor(request, 'BitcoinRegtest', proven, response),
      () => controller.remove(request, 'BitcoinRegtest', { id: 'i' }, response),
    ]) {
      await expect(run()).rejects.toMatchObject({ response: { statusCode: 429, code: 'SignatureRateLimited' } });
    }
    await expect(controller.descriptor(request, 'BitcoinRegtest', { descriptor: 'd' }, response)).resolves.toEqual({
      id: 'u',
    });
  });

  it('adds Retry-After to a registration and a removal that wait for the spend lock', async () => {
    const busy = walletError(503, 'SpendLockBusy');
    const refused = jest.fn(async () => Promise.reject(busy));
    for (const route of ['descriptor', 'remove'] as const) {
      const { controller, request, response, headers } = setup({
        registerDescriptor: refused,
        removeDescriptor: refused,
      });
      await expect(controller[route](request, 'BitcoinRegtest', { descriptor: 'd', id: 'i' }, response)).rejects.toBe(
        busy,
      );
      expect(headers).toEqual({ 'Retry-After': '5' });
    }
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

  it('names the entry of every row and payment of every wallet by historyId while opaqueHistoryIds is on', async () => {
    const wallet = (id: string, history: string, outgoing: string) => ({
      id,
      history: [{ txid: history, direction: 'incoming' }],
      outgoing: [{ txid: outgoing, status: 'broadcast' }],
    });
    const answer = { wallets: [wallet('w1', TX_A, TX_B), wallet('w2', TX_C, TX_A)], unresolvedPayment: { txid: TX_B } };
    const on = historyIdsFake(true);
    const labelled = setup({ account: jest.fn(async () => answer) }, on);
    await expect(labelled.controller.account(labelled.request, 'Bitcoin', {})).resolves.toEqual({
      wallets: [
        {
          id: 'w1',
          history: [{ txid: TX_A, direction: 'incoming', historyId: idOf(TX_A) }],
          outgoing: [{ txid: TX_B, status: 'broadcast', historyId: idOf(TX_B) }],
        },
        {
          id: 'w2',
          history: [{ txid: TX_C, direction: 'incoming', historyId: idOf(TX_C) }],
          outgoing: [{ txid: TX_A, status: 'broadcast', historyId: idOf(TX_A) }],
        },
      ],
      unresolvedPayment: { txid: TX_B, historyId: idOf(TX_B) },
    });
    expect(on.ids).toHaveBeenCalledWith('acc', [
      `c-Bitcoin-${TX_B}`,
      `c-Bitcoin-${TX_A}`,
      `c-Bitcoin-${TX_B}`,
      `c-Bitcoin-${TX_C}`,
      `c-Bitcoin-${TX_A}`,
    ]);
    // No unresolved payment stays null.
    const quiet = setup({ account: jest.fn(async () => ({ ...answer, unresolvedPayment: null })) }, on);
    await expect(quiet.controller.account(quiet.request, 'Bitcoin', {})).resolves.toMatchObject({
      unresolvedPayment: null,
    });

    const off = historyIdsFake(false);
    const plain = setup({ account: jest.fn(async () => answer) }, off);
    await expect(plain.controller.account(plain.request, 'Bitcoin', {})).resolves.toBe(answer);
    expect(off.ids).not.toHaveBeenCalled();
  });

  it('adds historyId to the answer of submit while opaqueHistoryIds is on', async () => {
    const body = { txid: TX_A, prepareId: 'p', status: 'queued', alreadySubmitted: false };
    const on = historyIdsFake(true);
    const labelled = setup({ submit: jest.fn(async () => ({ httpStatus: 202, body })) }, on);
    await expect(
      labelled.controller.submit(labelled.request, 'Bitcoin', { preparedId: 'p', psbt: 'x' }, labelled.response),
    ).resolves.toEqual({ ...body, historyId: idOf(TX_A) });
    expect(labelled.response.statusCode).toBe(202);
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
