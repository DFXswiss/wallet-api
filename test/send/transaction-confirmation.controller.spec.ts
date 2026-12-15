import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../../src/auth/session.guard';
import { BitcoinFamilyGuard } from '../../src/bitcoin/bitcoin-family.guard';
import { TransactionConfirmationController } from '../../src/bitcoin/transaction-confirmation.controller';
import { walletError } from '../../src/common/wallet-error';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';

function setup(overrides: { target?: jest.Mock; begin?: jest.Mock } = {}) {
  const target = { blockchain: 'BitcoinRegtest', prepareId: 'p', txid: 't' };
  const send = { confirmationTarget: overrides.target ?? jest.fn(async () => target) };
  const passkeys = {
    beginConfirmation:
      overrides.begin ??
      jest.fn(async () => ({ options: { challenge: 'c', rpId: 'localhost' }, challengeId: 'challenge-id' })),
  };
  const prepares = { take: jest.fn() };
  const clients = { keysOf: jest.fn(() => ({ key: 'k', networkKey: 'n' })) };
  const controller = new TransactionConfirmationController(
    send as never,
    passkeys as never,
    clients as never,
    prepares as never,
  );
  const headers: Record<string, string> = {};
  const response = { setHeader: (name: string, value: string) => (headers[name] = value) } as unknown as Response;
  const request = {
    walletAccountId: 'acc',
    walletSessionKey: 'session-key',
    headers: { origin: 'http://localhost:3001' },
  } as unknown as AuthenticatedRequest;
  return { controller, send, passkeys, prepares, headers, response, request, target };
}

describe('POST prepare/:prepareId/confirm/begin', () => {
  it('checks the family, then the feature, then the session', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, TransactionConfirmationController);
    expect(guards).toEqual([BitcoinFamilyGuard, WalletFeatureGuard, SessionGuard]);
    expect(Reflect.getMetadata('walletFeature', TransactionConfirmationController)).toBe(
      'transactionPasskeyConfirmation',
    );
  });

  it('takes the prepare budget, then answers the options bound to the prepared payment of this session', async () => {
    const { controller, send, passkeys, prepares, response, request, target } = setup();
    await expect(controller.begin(request, 'BitcoinRegtest', 'p', response)).resolves.toEqual({
      challenge: 'c',
      rpId: 'localhost',
      challengeId: 'challenge-id',
      prepareId: 'p',
      txid: 't',
    });
    expect(prepares.take).toHaveBeenCalledWith('acc');
    expect(send.confirmationTarget).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'p');
    expect(passkeys.beginConfirmation).toHaveBeenCalledWith(
      'acc',
      'session-key',
      { key: 'k', networkKey: 'n' },
      target,
      'http://localhost:3001',
    );
  });

  it('begins no ceremony for a prepared payment it cannot confirm', async () => {
    const refused = walletError(410, 'PrepareExpired');
    const { controller, passkeys, response, request, headers } = setup({
      target: jest.fn(async () => Promise.reject(refused)),
    });
    await expect(controller.begin(request, 'BitcoinRegtest', 'p', response)).rejects.toBe(refused);
    expect(passkeys.beginConfirmation).not.toHaveBeenCalled();
    expect(headers).toEqual({});
  });

  it('adds Retry-After when the challenge lock was busy', async () => {
    const busy = walletError(503, 'ChallengeLockBusy');
    const { controller, response, request, headers } = setup({ begin: jest.fn(async () => Promise.reject(busy)) });
    await expect(controller.begin(request, 'BitcoinRegtest', 'p', response)).rejects.toBe(busy);
    expect(headers).toEqual({ 'Retry-After': '2' });
  });
});
