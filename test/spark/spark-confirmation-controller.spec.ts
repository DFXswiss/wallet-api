import { HttpException } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { AuthModule } from '../../src/auth/auth.module';
import { SessionAccountService } from '../../src/auth/session-account.service';
import type { AuthenticatedRequest } from '../../src/auth/session.guard';
import { BitcoinModule } from '../../src/bitcoin/bitcoin.module';
import { ConfirmationBeginLimiter } from '../../src/bitcoin/confirmation-begin-limiter';
import { TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import type { ClientKeyService } from '../../src/common/client-key.service';
import { WalletConfigModule } from '../../src/config/config.module';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { SparkConfirmationController } from '../../src/spark/spark-confirmation.controller';
import { SparkFamilyGuard } from '../../src/spark/spark-family.guard';
import { SparkLightningAddressService } from '../../src/spark/spark-lightning-address';
import { SparkLightningAddressController } from '../../src/spark/spark-lightning-address.controller';
import { SparkController } from '../../src/spark/spark.controller';
import { SparkModule } from '../../src/spark/spark.module';
import { SparkSendEvents } from '../../src/spark/spark-send-events';
import { SparkSendWatch } from '../../src/spark/spark-send-watch';
import { SparkService } from '../../src/spark/spark.service';
import { SparkStore } from '../../src/spark/spark.store';
import { SwapModule } from '../../src/swap/swap.module';
import { SwapService } from '../../src/swap/swap.service';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';

// The answer of `POST /v1/wallet/spark/send/:id/confirm/begin` (README.md, "Transaction confirmation", "Spark sends"):
// the WebAuthn options of a passkey account, or the challenge of the e-mail login of an e-mail account, each with
// `challengeId` and `sendId`, nothing else of the service's answer. The real begin over HTTP on Postgres:
// test/spark/spark-confirmation.http.db-spec.ts.

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const SEND = '00000000-0000-4000-8000-000000000002';
const CLIENT = { key: 'client', networkKey: 'network' };

function setup(begun: () => Promise<unknown>) {
  const spark = {
    beginConfirmation: jest.fn(begun),
    send: jest.fn(async () => ({ id: SEND, destination: 'sp1example' })),
  };
  const clients = { keysOf: jest.fn(() => CLIENT) };
  const begins = { take: jest.fn() };
  const controller = new SparkConfirmationController(
    spark as unknown as SparkService,
    clients as unknown as ClientKeyService,
    begins as unknown as ConfirmationBeginLimiter,
    allNetworksOn(),
  );
  const request = {
    walletAccountId: ACCOUNT,
    walletSessionKey: 'session-key',
    headers: { origin: 'http://localhost:3000' },
  } as unknown as AuthenticatedRequest;
  const response = { setHeader: jest.fn() } as unknown as Response & { setHeader: jest.Mock };
  return { controller, spark, clients, begins, request, response };
}

describe('SparkConfirmationController begin', () => {
  it('answers a passkey account with the WebAuthn options, the challenge id and the send id', async () => {
    const { controller, spark, clients, begins, request, response } = setup(async () => ({
      kind: 'passkey',
      challengeId: 'challenge-1',
      sendId: SEND,
      options: { challenge: 'Y2hhbGxlbmdl', allowCredentials: [{ id: 'cred', type: 'public-key' }], timeout: 60000 },
      internal: 'not answered',
    }));
    expect(await controller.begin(request, SEND, response)).toEqual({
      kind: 'passkey',
      challenge: 'Y2hhbGxlbmdl',
      allowCredentials: [{ id: 'cred', type: 'public-key' }],
      timeout: 60000,
      challengeId: 'challenge-1',
      sendId: SEND,
    });
    expect(begins.take).toHaveBeenCalledWith(ACCOUNT);
    expect(clients.keysOf).toHaveBeenCalledWith(request);
    expect(spark.beginConfirmation).toHaveBeenCalledWith(ACCOUNT, 'session-key', CLIENT, SEND, 'http://localhost:3000');
  });

  it("answers an e-mail account with kind 'password', its challenge and keyParameters, and nothing else", async () => {
    const keyParameters = { algorithm: 'argon2id', salt: 'c2FsdA' };
    const { controller, request, response } = setup(async () => ({
      kind: 'password',
      challenge: 'Y2hhbGxlbmdl',
      challengeId: 'challenge-2',
      sendId: SEND,
      keyParameters,
      internal: 'not answered',
    }));
    expect(await controller.begin(request, SEND, response)).toEqual({
      kind: 'password',
      challenge: 'Y2hhbGxlbmdl',
      challengeId: 'challenge-2',
      sendId: SEND,
      keyParameters,
    });
  });

  it('leaves keyParameters out of the answer of an e-mail account when the provider names none', async () => {
    const { controller, request, response } = setup(async () => ({
      kind: 'password',
      challenge: 'Y2hhbGxlbmdl',
      challengeId: 'challenge-3',
      sendId: SEND,
    }));
    const answer = await controller.begin(request, SEND, response);
    expect(answer).toEqual({ kind: 'password', challenge: 'Y2hhbGxlbmdl', challengeId: 'challenge-3', sendId: SEND });
    expect(answer).not.toHaveProperty('keyParameters');
  });

  it('takes the begin budget before the service, and refuses without asking it once the budget is used', async () => {
    const { controller, spark, begins, request, response } = setup(async () => ({}));
    begins.take.mockImplementationOnce(() => {
      throw new HttpException({ code: 'PrepareRateLimited' }, 429);
    });
    await expect(controller.begin(request, SEND, response)).rejects.toMatchObject({
      response: { code: 'PrepareRateLimited' },
    });
    expect(spark.beginConfirmation).not.toHaveBeenCalled();
  });

  it('sets Retry-After on 503 ChallengeLockBusy of the service', async () => {
    const { controller, request, response } = setup(async () => {
      throw new HttpException({ code: 'ChallengeLockBusy' }, 503);
    });
    await expect(controller.begin(request, SEND, response)).rejects.toMatchObject({
      response: { code: 'ChallengeLockBusy' },
    });
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
  });
});

describe('SparkModule', () => {
  const metadata = (key: string) => Reflect.getMetadata(key, SparkModule) as any[];
  const provider = (token: unknown) =>
    metadata(MODULE_METADATA.PROVIDERS).find((entry) => entry === token || entry.provide === token);

  it('serves the Spark routes, the begin of the confirmation and the Lightning address with their guards', () => {
    expect(metadata(MODULE_METADATA.IMPORTS)).toEqual([AuthModule, WalletConfigModule, BitcoinModule, SwapModule]);
    expect(metadata(MODULE_METADATA.CONTROLLERS)).toEqual([
      SparkController,
      SparkConfirmationController,
      SparkLightningAddressController,
    ]);
    expect(provider(SparkFamilyGuard)).toBe(SparkFamilyGuard);
    expect(provider(WalletFeatureGuard)).toBe(WalletFeatureGuard);
  });

  it("builds the store, the service with the application's TransactionConfirmations and the Lightning address service", async () => {
    const dataSource = { query: jest.fn(), transaction: jest.fn() };
    const store = provider(SparkStore).useFactory(dataSource);
    expect(store).toBeInstanceOf(SparkStore);
    expect(provider(SparkStore).inject).toHaveLength(1);

    const features = featuresWith({});
    const confirmations = {} as TransactionConfirmations;
    const live = new Set(['session-1']);
    const sessions = { liveSessionIds: jest.fn(async () => live) };
    // The watch of the waiting `GET send/:id` checks the sessions with the application's session check.
    expect(provider(SparkSendWatch).inject).toEqual([SparkStore, SessionAccountService]);
    const watch = provider(SparkSendWatch).useFactory(store, sessions);
    expect(watch).toBeInstanceOf(SparkSendWatch);
    const watched = [{ sessionId: 'session-1', accountId: 'account-1' }];
    await expect(watch.liveSessions(watched)).resolves.toBe(live);
    expect(sessions.liveSessionIds).toHaveBeenCalledWith(watched);
    // The service and the listener share that one watch.
    expect(provider(SparkSendEvents).inject).toEqual([WalletFamilies, DataSource, SparkSendWatch]);
    expect(provider(SparkSendEvents).useFactory(allFamiliesOn(), dataSource, watch)).toBeInstanceOf(SparkSendEvents);
    expect(provider(SparkService).inject).toEqual([
      SparkStore,
      WalletFeatures,
      TransactionConfirmations,
      SparkSendWatch,
      SwapService,
    ]);
    const swaps = {} as SwapService;
    const service = provider(SparkService).useFactory(store, features, confirmations, watch, swaps);
    expect((service as unknown as Record<string, unknown>).swapTargets).toBe(swaps);
    expect(service).toBeInstanceOf(SparkService);
    expect((service as unknown as Record<string, unknown>).confirmations).toBe(confirmations);
    expect((service as unknown as Record<string, unknown>).features).toBe(features);
    expect((service as unknown as Record<string, unknown>).sendWatch).toBe(watch);

    expect(provider(SparkLightningAddressService).useFactory(store, dataSource)).toBeInstanceOf(
      SparkLightningAddressService,
    );
  });
});
