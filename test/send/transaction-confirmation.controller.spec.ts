import { HttpException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { getSchemaPath } from '@nestjs/swagger';
import { DECORATORS } from '@nestjs/swagger/dist/constants';
import { ModelPropertiesAccessor } from '@nestjs/swagger/dist/services/model-properties-accessor';
import { SchemaObjectFactory } from '@nestjs/swagger/dist/services/schema-object-factory';
import { SwaggerTypesMapper } from '@nestjs/swagger/dist/services/swagger-types-mapper';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../../src/auth/session.guard';
import { BitcoinFamilyGuard } from '../../src/bitcoin/bitcoin-family.guard';
import { CONFIRM_BEGIN_REQUESTS_PER_WINDOW } from '../../src/bitcoin/bitcoin-limits';
import {
  PasswordConfirmationBeginResponseDto,
  TransactionConfirmationBeginResponseDto,
  TransactionConfirmationDto,
} from '../../src/bitcoin/bitcoin-submit.dto';
import { ConfirmationBeginLimiter } from '../../src/bitcoin/confirmation-begin-limiter';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { TransactionConfirmationController } from '../../src/bitcoin/transaction-confirmation.controller';
import { walletError } from '../../src/common/wallet-error';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { featuresWith } from '../wallet-features.fixtures';
import { ConfigService } from '@nestjs/config';

function setup(
  overrides: {
    target?: jest.Mock;
    begin?: jest.Mock;
    begins?: ConfirmationBeginLimiter;
    waystone?: jest.Mock;
    /** The shared mode of the Waystone live path on dev (default: the isolated mode). */
    shared?: boolean;
  } = {},
) {
  const target = { blockchain: 'BitcoinRegtest', prepareId: 'p', txid: 't' };
  const send = { confirmationTarget: overrides.target ?? jest.fn(async () => target) };
  // TransactionConfirmations.begin, here for a passkey account.
  const passkeys = {
    beginConfirmation:
      overrides.begin ??
      jest.fn(async () => ({
        kind: 'passkey',
        options: { challenge: 'c', rpId: 'localhost' },
        challengeId: 'challenge-id',
        expiresAt: new Date('2026-12-29T12:05:00.000Z'),
      })),
  };
  Object.assign(passkeys, { begin: passkeys.beginConfirmation });
  const begins = overrides.begins ?? { take: jest.fn() };
  const clients = { keysOf: jest.fn(() => ({ key: 'k', networkKey: 'n' })) };
  // WaystoneConfirmationTargets: no stable Waystone prepare unless a test names one.
  const waystone = { find: overrides.waystone ?? jest.fn(async () => null) };
  const variables: Record<string, string> = {
    ENVIRONMENT: 'dev',
    WAYSTONE_REGTEST_MODE: overrides.shared ? 'shared' : 'isolated',
  };
  const config = { get: (name: string) => variables[name] } as unknown as ConfigService;
  const controller = new TransactionConfirmationController(
    send as never,
    passkeys as never,
    clients as never,
    begins as never,
    waystone as never,
    config,
    featuresWith({ waystoneRegtest: true }),
  );
  const headers: Record<string, string> = {};
  const response = { setHeader: (name: string, value: string) => (headers[name] = value) } as unknown as Response;
  const request = {
    walletAccountId: 'acc',
    walletSessionKey: 'session-key',
    headers: { origin: 'http://localhost:3001' },
  } as unknown as AuthenticatedRequest;
  return {
    controller,
    send,
    passkeys,
    waystone,
    begins: begins as { take: jest.Mock },
    headers,
    response,
    request,
    target,
  };
}

describe('POST prepare/:prepareId/confirm/begin of a stable Waystone payment (README.md, "Welcome grant")', () => {
  const waystoneTarget = { blockchain: 'BitcoinRegtest', prepareId: 'w', txid: 'wt' };

  it('asks the Waystone targets only after the Bitcoin prepares answered 404 PrepareNotFound, same answer', async () => {
    const { controller, send, waystone, passkeys, response, request } = setup({
      target: jest.fn(async () => {
        throw walletError(404, 'PrepareNotFound');
      }),
      waystone: jest.fn(async () => waystoneTarget),
    });
    await expect(controller.begin(request, 'BitcoinRegtest', 'w', response)).resolves.toEqual({
      kind: 'passkey',
      challenge: 'c',
      rpId: 'localhost',
      challengeId: 'challenge-id',
      expiresAt: '2026-12-29T12:05:00.000Z',
      prepareId: 'w',
      txid: 'wt',
    });
    expect(send.confirmationTarget).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'w');
    expect(waystone.find).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'w');
    expect(passkeys.beginConfirmation).toHaveBeenCalledWith(
      'acc',
      'session-key',
      { key: 'k', networkKey: 'n' },
      waystoneTarget,
      'http://localhost:3001',
    );
  });

  it('never asks the Waystone targets when a Bitcoin prepare answers, or refuses otherwise than 404', async () => {
    const found = setup({ waystone: jest.fn(async () => waystoneTarget) });
    await expect(found.controller.begin(found.request, 'BitcoinRegtest', 'p', found.response)).resolves.toMatchObject({
      txid: 't',
    });
    expect(found.waystone.find).not.toHaveBeenCalled();
    for (const [status, code] of [
      [409, 'PrepareAlreadySubmitted'],
      [410, 'PrepareExpired'],
      [404, 'BlockchainNotSupported'],
    ] as const) {
      const refused = setup({
        target: jest.fn(async () => {
          throw walletError(status, code);
        }),
        waystone: jest.fn(async () => waystoneTarget),
      });
      await expect(
        refused.controller.begin(refused.request, 'BitcoinRegtest', 'p', refused.response),
      ).rejects.toMatchObject({ response: expect.objectContaining({ code }) });
      expect(refused.waystone.find).not.toHaveBeenCalled();
    }
  });

  it('asks the Waystone targets where the Bitcoin routes do not answer regtest (404 EsploraNotConfigured)', async () => {
    // On a hosted environment the Bitcoin routes answer only mainnet and Mutinynet, so the Bitcoin prepares refuse
    // BitcoinRegtest; the stable Waystone payment of the shared test network still gets its confirmation.
    const shared = setup({
      target: jest.fn(async () => {
        throw walletError(404, 'EsploraNotConfigured');
      }),
      waystone: jest.fn(async () => waystoneTarget),
    });
    await expect(
      shared.controller.begin(shared.request, 'BitcoinRegtest', 'w', shared.response),
    ).resolves.toMatchObject({ kind: 'passkey', prepareId: 'w', txid: 'wt' });
    expect(shared.waystone.find).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'w');
    // Without a Waystone target (any other blockchain, or no shared mode) the Bitcoin refusal stays.
    const none = setup({
      target: jest.fn(async () => {
        throw walletError(404, 'EsploraNotConfigured');
      }),
    });
    await expect(none.controller.begin(none.request, 'BitcoinTestnet4', 'w', none.response)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'EsploraNotConfigured' }),
    });
    expect(none.waystone.find).toHaveBeenCalledWith('acc', 'BitcoinTestnet4', 'w');
    expect(none.passkeys.beginConfirmation).not.toHaveBeenCalled();
    // A refusal that is no HTTP error is never read as one.
    const broken = setup({
      target: jest.fn(async () => {
        throw new Error('database down');
      }),
      waystone: jest.fn(async () => waystoneTarget),
    });
    await expect(broken.controller.begin(broken.request, 'BitcoinRegtest', 'w', broken.response)).rejects.toThrow(
      'database down',
    );
    expect(broken.waystone.find).not.toHaveBeenCalled();
  });

  it('answers a miss of both lookups for BitcoinRegtest in the shared mode with 404 PrepareNotFound, as before', async () => {
    const refusal = () =>
      jest.fn(async () => {
        throw walletError(404, 'EsploraNotConfigured');
      });
    // The shared mode on dev: BitcoinRegtest names the Waystone payments, so an unknown, foreign, disposable or stale
    // prepare is not known (it was so while the Bitcoin routes answered BitcoinRegtest on dev).
    const shared = setup({ target: refusal(), shared: true });
    await expect(shared.controller.begin(shared.request, 'BitcoinRegtest', 'x', shared.response)).rejects.toMatchObject(
      { response: expect.objectContaining({ statusCode: 404, code: 'PrepareNotFound' }) },
    );
    expect(shared.waystone.find).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'x');
    expect(shared.passkeys.beginConfirmation).not.toHaveBeenCalled();
    // Another blockchain keeps its refusal in the shared mode too, and without the shared mode BitcoinRegtest keeps it.
    const other = setup({ target: refusal(), shared: true });
    await expect(other.controller.begin(other.request, 'BitcoinTestnet4', 'x', other.response)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'EsploraNotConfigured' }),
    });
    const isolated = setup({ target: refusal() });
    await expect(
      isolated.controller.begin(isolated.request, 'BitcoinRegtest', 'x', isolated.response),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'EsploraNotConfigured' }) });
    // Any other refusal of the Bitcoin prepares stays as it is in the shared mode.
    const expired = setup({
      target: jest.fn(async () => {
        throw walletError(410, 'PrepareExpired');
      }),
      shared: true,
    });
    await expect(
      expired.controller.begin(expired.request, 'BitcoinRegtest', 'x', expired.response),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'PrepareExpired' }) });
  });

  it('keeps the 404 PrepareNotFound of the Bitcoin prepares when there is no stable Waystone prepare either', async () => {
    const { controller, waystone, passkeys, response, request } = setup({
      target: jest.fn(async () => {
        throw walletError(404, 'PrepareNotFound');
      }),
    });
    await expect(controller.begin(request, 'BitcoinRegtest', 'x', response)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'PrepareNotFound' }),
    });
    expect(waystone.find).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'x');
    expect(passkeys.beginConfirmation).not.toHaveBeenCalled();
  });
});

describe('POST prepare/:prepareId/confirm/begin', () => {
  it('checks the family, then the feature, then the session', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, TransactionConfirmationController);
    expect(guards).toEqual([BitcoinFamilyGuard, WalletFeatureGuard, SessionGuard]);
    expect(Reflect.getMetadata('walletFeature', TransactionConfirmationController)).toEqual([
      'transactionPasskeyConfirmation',
    ]);
  });

  it('takes the begin budget, then answers the options bound to the prepared payment of this session', async () => {
    const { controller, send, passkeys, begins, response, request, target } = setup();
    await expect(controller.begin(request, 'BitcoinRegtest', 'p', response)).resolves.toEqual({
      kind: 'passkey',
      challenge: 'c',
      rpId: 'localhost',
      challengeId: 'challenge-id',
      expiresAt: '2026-12-29T12:05:00.000Z',
      prepareId: 'p',
      txid: 't',
    });
    expect(begins.take).toHaveBeenCalledWith('acc');
    expect(send.confirmationTarget).toHaveBeenCalledWith('acc', 'BitcoinRegtest', 'p');
    expect(passkeys.beginConfirmation).toHaveBeenCalledWith(
      'acc',
      'session-key',
      { key: 'k', networkKey: 'n' },
      target,
      'http://localhost:3001',
    );
  });

  it('answers an e-mail account the provider challenge without WebAuthn options, and its key parameters if any', async () => {
    // Opaque: whatever the provider answers in keyParameters is passed through unchanged.
    const keyParameters = { anything: [1, { nested: 'x' }] };
    const withParameters = setup({
      begin: jest.fn(async () => ({ kind: 'password', challenge: 'c', challengeId: 'challenge-id', keyParameters })),
    });
    const begun = { kind: 'password', challenge: 'c', challengeId: 'challenge-id', prepareId: 'p', txid: 't' };
    await expect(
      withParameters.controller.begin(withParameters.request, 'BitcoinRegtest', 'p', withParameters.response),
    ).resolves.toEqual({ ...begun, keyParameters });
    const { controller, response, request } = setup({
      begin: jest.fn(async () => ({ kind: 'password', challenge: 'c', challengeId: 'challenge-id' })),
    });
    await expect(controller.begin(request, 'BitcoinRegtest', 'p', response)).resolves.toEqual(begun);
  });

  it('documents both answers as oneOf with the required discriminator kind', () => {
    type Responses = Record<string, { schema: Record<string, unknown> }>;
    const begin = TransactionConfirmationController.prototype.begin;
    const responses: Responses = Reflect.getMetadata(DECORATORS.API_RESPONSE, begin);
    expect(responses['200'].schema).toMatchObject({
      oneOf: [
        { $ref: getSchemaPath(TransactionConfirmationBeginResponseDto) },
        { $ref: getSchemaPath(PasswordConfirmationBeginResponseDto) },
      ],
      discriminator: {
        propertyName: 'kind',
        mapping: {
          passkey: getSchemaPath(TransactionConfirmationBeginResponseDto),
          password: getSchemaPath(PasswordConfirmationBeginResponseDto),
        },
      },
    });
    // `kind` is a required property of both answers, with one value each.
    for (const [dto, kind] of [
      [TransactionConfirmationBeginResponseDto, 'passkey'],
      [PasswordConfirmationBeginResponseDto, 'password'],
    ] as const) {
      const property = Reflect.getMetadata(DECORATORS.API_MODEL_PROPERTIES, dto.prototype, 'kind');
      expect(property).toMatchObject({ enum: [kind] });
      // An @ApiProperty, not an optional one.
      expect(property.required).not.toBe(false);
    }
  });

  it('documents the provider fields as opaque: signature any JSON value, keyParameters any object', () => {
    const factory = new SchemaObjectFactory(new ModelPropertiesAccessor(), new SwaggerTypesMapper());
    type Schema = { properties: Record<string, Record<string, unknown>>; required?: string[] };
    const schemas: Record<string, Schema> = {};
    factory.exploreModelSchema(TransactionConfirmationDto, schemas as never);
    factory.exploreModelSchema(PasswordConfirmationBeginResponseDto, schemas as never);
    // `unknown` reflects as Object; without the oneOf swagger would write `type: object`.
    const signature = schemas[TransactionConfirmationDto.name].properties.signature;
    expect(signature).not.toHaveProperty('type');
    expect(signature.oneOf).toEqual([
      { type: 'string' },
      { type: 'number' },
      { type: 'boolean' },
      { type: 'array', items: {} },
      { type: 'object', additionalProperties: true },
    ]);
    expect(schemas[TransactionConfirmationDto.name].required).toEqual(['challengeId']);
    const keyParameters = schemas[PasswordConfirmationBeginResponseDto.name].properties.keyParameters;
    expect(keyParameters).toMatchObject({ type: 'object', additionalProperties: true });
    expect(keyParameters).not.toHaveProperty('properties');
  });

  it('has a budget of its own: 10 begins per account and minute, apart from the prepare budget', async () => {
    // The controller asks for the begin limiter, never for the prepare limiter.
    const params = Reflect.getMetadata('design:paramtypes', TransactionConfirmationController) as unknown[];
    expect(params).toContain(ConfirmationBeginLimiter);
    expect(params).not.toContain(PrepareLimiter);
    expect(CONFIRM_BEGIN_REQUESTS_PER_WINDOW).toBe(10);

    const begins = new ConfirmationBeginLimiter();
    const { controller, send, passkeys, response, request } = setup({ begins });
    for (let n = 0; n < CONFIRM_BEGIN_REQUESTS_PER_WINDOW; n++) {
      await controller.begin(request, 'BitcoinRegtest', 'p', response);
    }
    expect(passkeys.beginConfirmation).toHaveBeenCalledTimes(CONFIRM_BEGIN_REQUESTS_PER_WINDOW);
    // The next one is refused before any read, with the catalog's code for too many payments started.
    const refusal = await controller.begin(request, 'BitcoinRegtest', 'p', response).catch((error: unknown) => error);
    expect((refusal as HttpException).getResponse()).toMatchObject({ statusCode: 429, code: 'PrepareRateLimited' });
    expect(send.confirmationTarget).toHaveBeenCalledTimes(CONFIRM_BEGIN_REQUESTS_PER_WINDOW);
    // Another account has its own budget.
    const other = { ...request, walletAccountId: 'other' } as unknown as AuthenticatedRequest;
    await expect(controller.begin(other, 'BitcoinRegtest', 'p', response)).resolves.toMatchObject({ prepareId: 'p' });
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
