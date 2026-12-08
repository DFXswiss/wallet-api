import { Logger } from '@nestjs/common';
import { Request } from 'express';
import { WalletFeatures } from '../../src/config/wallet-features';
import { PasskeyController } from '../../src/passkey/passkey.controller';
import { failure } from '../encrypted-secret/fixtures';

/**
 * `seedProtection` of `POST /v1/wallet/register/finish` (feature `passwordWallet`, README "Password wallet"): absent is
 * `prf` as before; while the feature is off a present field is refused before any budget is charged.
 */
describe('seedProtection of register/finish', () => {
  const calls: unknown[][] = [];
  const charged: string[] = [];
  const passkeys = {
    finishRegistration: async (...args: unknown[]) => (calls.push(args), { token: 't', accountId: 'a' }),
  };
  const registrations = {
    takeClient: () => void charged.push('client'),
    takeNetwork: () => void charged.push('network'),
  };
  const request = {} as Request;

  const controller = (passwordWallet: boolean, client: unknown = { key: 'k', networkKey: 'n' }) =>
    new PasskeyController(
      passkeys as never,
      { keysOf: () => client } as never,
      registrations as never,
      new WalletFeatures({ passwordWallet }),
    );

  beforeEach(() => {
    calls.length = 0;
    charged.length = 0;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it('registers a prf account without the field, whether the feature is on or off', async () => {
    for (const on of [false, true]) {
      await controller(on).finishRegistration(request, { challengeId: 'c' });
      await controller(on, null).finishRegistration(request, undefined);
    }
    expect(calls.map((call) => call[2])).toEqual(['prf', 'prf', 'prf', 'prf']);
    expect(calls[1]).toEqual([undefined, undefined, 'prf']);
    expect(charged).toEqual(['client', 'client']);
  });

  it('refuses the field with 403 while the feature is off, before any budget', async () => {
    for (const value of ['password', 'prf', null, 1]) {
      expect(
        await failure(
          Promise.resolve().then(() => controller(false).finishRegistration(request, { seedProtection: value })),
        ),
      ).toBe('403 WalletFeatureDisabled');
    }
    expect(calls).toEqual([]);
    expect(charged).toEqual([]);
  });

  it('passes prf or password while the feature is on, and refuses any other value', async () => {
    await controller(true).finishRegistration(request, { seedProtection: 'password' });
    await controller(true, null).finishRegistration(request, { seedProtection: 'prf' });
    expect(calls.map((call) => call[2])).toEqual(['password', 'prf']);
    expect(typeof calls[0][1]).toBe('function');
    (calls[0][1] as () => void)();
    expect(charged).toEqual(['client', 'network']);
    for (const value of ['PASSWORD', 'pin', '', null, true, ['password'], { password: 1 }]) {
      expect(
        await failure(
          Promise.resolve().then(() => controller(true).finishRegistration(request, { seedProtection: value })),
        ),
      ).toBe('400 SeedProtectionInvalid');
    }
    expect(calls).toHaveLength(2);
    expect(charged).toEqual(['client', 'network']);
  });
});
