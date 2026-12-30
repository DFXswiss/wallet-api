import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { AccountLimiter } from '../../src/bitcoin/account-limiter';
import { BitcoinFamilyGuard } from '../../src/bitcoin/bitcoin-family.guard';
import { BitcoinSendController } from '../../src/bitcoin/bitcoin-send.controller';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { PrepareCheckLimiter } from '../../src/bitcoin/prepare-check-limiter';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../../src/bitcoin/submit-limiter';
import { UltraController } from '../../src/bitcoin/ultra/ultra.controller';
import { UltraService } from '../../src/bitcoin/ultra/ultra.service';
import { UltraSignatureLimiter } from '../../src/bitcoin/ultra/ultra-signature-limiter';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletConfigController } from '../../src/config/wallet-config.controller';
import { WALLET_FEATURES, WALLET_FEATURE_SIGNALS, WalletFeatures } from '../../src/config/wallet-features';
import { configOf, emailLoginConfig } from '../email-login/fixtures';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn } from '../wallet-networks.fixtures';

const TOKEN = 'session-token';
const SESSION_KEY = createHash('sha256').update(TOKEN).digest('hex');

// A transaction confirmation as the client sends it: the challenge id and the WebAuthn assertion, nested objects
// included. The service checks every field; the request pipeline must hand it over unchanged.
const CONFIRMATION = {
  challengeId: '00000000-0000-4000-8000-0000000000aa',
  response: {
    id: 'Y3JlZGVudGlhbA',
    rawId: 'Y3JlZGVudGlhbA',
    type: 'public-key',
    response: { clientDataJSON: 'e30', authenticatorData: 'AAAA', signature: 'MEUC', userHandle: 'dXNlcg' },
    clientExtensionResults: {},
    authenticatorAttachment: 'platform',
  },
};

// The feature's only switch is wallet-api's: the app follows `features` of GET /v1/wallet/config (public), where it
// appears like every other wallet feature, in both positions.
describe.each([true, false])('GET /v1/wallet/config with transactionPasskeyConfirmation %s', (on) => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WalletConfigController],
      providers: [
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: WalletNetworks, useValue: allNetworksOn(allFamiliesOn()) },
        { provide: WalletFeatures, useValue: featuresWith({ transactionPasskeyConfirmation: on }) },
        // The e-mail login configured, so `emailPasswordLogin` is effectively on as well and only this switch decides.
        { provide: ConfigService, useValue: configOf(emailLoginConfig()) },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers the switch under features, without a session, beside every other feature', async () => {
    const response = await fetch(`${baseUrl}/v1/wallet/config`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { features: Record<string, boolean> };
    expect(body.features.transactionPasskeyConfirmation).toBe(on);
    expect(Object.keys(body.features).sort()).toEqual(
      [...WALLET_FEATURES, ...Object.keys(WALLET_FEATURE_SIGNALS)].sort(),
    );
    // Every other feature is on here: only this switch decides.
    expect(Object.entries(body.features).filter(([, value]) => !value)).toEqual(
      on ? [] : [['transactionPasskeyConfirmation', false]],
    );
  });
});

// Feature transactionPasskeyConfirmation over HTTP: the field `confirmation` of the Bitcoin and the Ultra submit passes
// the global ValidationPipe of src/app-setup.ts (whitelist, transform) unchanged, also when it is malformed (the
// service answers that with 400 `TransactionConfirmationInvalid`), and each controller passes the session key of the
// request, which binds the confirmation to its session.
describe('the field confirmation of POST submit over HTTP', () => {
  let app: INestApplication;
  let baseUrl: string;
  const send = { submit: jest.fn(async () => ({ httpStatus: 202, body: { status: 'queued' } })) };
  const ultra = { submit: jest.fn(async () => ({ httpStatus: 202, body: { status: 'queued' } })) };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BitcoinSendController, UltraController],
      providers: [
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: WalletNetworks, useValue: allNetworksOn(allFamiliesOn()) },
        { provide: WalletFeatures, useValue: featuresWith({}) },
        { provide: SessionAccountService, useValue: { requireAccountId: jest.fn(async () => 'account') } },
        { provide: BitcoinSendService, useValue: send },
        { provide: UltraService, useValue: ultra },
        AccountLimiter,
        PrepareCheckLimiter,
        PrepareLimiter,
        SubmitLimiter,
        UltraSignatureLimiter,
        SessionGuard,
        BitcoinFamilyGuard,
        WalletFeatureGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    // The options of src/app-setup.ts.
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  const post = (path: string, body: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it.each<[string, unknown]>([
    ['an assertion', CONFIRMATION],
    ['a malformed value', 'not-an-object'],
    ['an array', [1, 2]],
    ['null', null],
  ])('hands %s to the Bitcoin submit unchanged, with the session key', async (_label, confirmation) => {
    const response = await post('/v1/wallet/bitcoin/BitcoinRegtest/submit', {
      prepareId: 'p',
      psbt: 'cHNidP8=',
      confirmation,
      unknown: 'stripped',
    });
    expect(response.status).toBe(202);
    expect(send.submit).toHaveBeenLastCalledWith(
      'account',
      'BitcoinRegtest',
      expect.objectContaining({ prepareId: 'p', psbt: 'cHNidP8=', confirmation }),
      SESSION_KEY,
    );
    const dto = (send.submit.mock.lastCall as unknown as unknown[])[2] as Record<string, unknown>;
    expect(dto.confirmation).toEqual(confirmation);
    // The whitelist still strips what the DTO does not name.
    expect(dto).not.toHaveProperty('unknown');
  });

  it.each<[string, unknown]>([
    ['an assertion', CONFIRMATION],
    ['a malformed value', 42],
  ])('hands %s to the Ultra submit unchanged, with the session key', async (_label, confirmation) => {
    const response = await post('/v1/wallet/ultra/BitcoinRegtest/submit', {
      preparedId: 'p',
      psbt: 'cHNidP8=',
      confirmation,
      unknown: 'stripped',
    });
    expect(response.status).toBe(202);
    expect(ultra.submit).toHaveBeenLastCalledWith(
      'account',
      'BitcoinRegtest',
      expect.objectContaining({ preparedId: 'p', psbt: 'cHNidP8=', confirmation }),
      SESSION_KEY,
    );
    const dto = (ultra.submit.mock.lastCall as unknown as unknown[])[2] as Record<string, unknown>;
    expect(dto.confirmation).toEqual(confirmation);
    expect(dto).not.toHaveProperty('unknown');
  });

  it('hands a submit without confirmation over without the field', async () => {
    await post('/v1/wallet/bitcoin/BitcoinRegtest/submit', { prepareId: 'p', psbt: 'cHNidP8=' });
    const dto = (send.submit.mock.lastCall as unknown as unknown[])[2] as Record<string, unknown>;
    expect(dto.confirmation).toBeUndefined();
  });
});
