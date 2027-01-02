import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../../src/auth/session-account.service';
import { SessionGuard } from '../../../src/auth/session.guard';
import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { WalletExceptionFilter } from '../../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../../src/config/wallet-features';
import { WalletNetworks } from '../../../src/config/wallet-networks';
import { LiveAddressRequests } from '../../../src/live-events/live-address-requests';
import { LiveEventAccounts } from '../../../src/live-events/live-event-accounts';
import { LiveEventsController } from '../../../src/live-events/live-events.controller';
import { LiveEventsHub } from '../../../src/live-events/live-events.hub';
import { LiveConnectionSource, poolConnectionSource } from '../../../src/live-events/live-events.listener';
import { AssetStateStore } from '../../../src/prices/asset-states';
import { bitcoinModule } from '../../../src/sync/bitcoin/bitcoin-module';
import { SyncDatabase } from '../../../src/sync/database';
import { RunningSync, coreModule, startSync } from '../../../src/sync/sync-app';
import { events, openSse, SseReader } from '../../live-events/live-events.fixtures';
import { pause, testEnded, throwIfEnded } from '../../support/poll';
import { featuresWith } from '../../wallet-features.fixtures';
import { networksWith } from '../../wallet-networks.fixtures';
import { fixtureAccountKeySql } from '../support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { fundedWallet, mine, send, waitFor } from './regtest-chain';

/**
 * Live account events end to end against a real regtest chain (`npm run regtest:up`): a payment to a receive address
 * of the account's descriptor reaches its open `GET /v1/wallet/events` stream as `changed` with `chain`, without any
 * poll: electrs notifies the sync service's subscription, the address sync writes its rows, the trigger notifies, and
 * the process listener hands it to the stream. Prints the time from the payment to the event, for the mempool and for
 * the confirmation.
 */
jest.setTimeout(240_000);

const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf };
const ACCOUNT = '00000000-0000-4000-8000-00000000e2e1';
const SAMPLES = 5;

describe('live account events against regtest (bitcoind + electrs)', () => {
  let source: DataSource;
  let running: RunningSync;
  let app: INestApplication;
  let stream: SseReader;
  let minerAddress: string;
  const master = HDKey.fromMasterSeed(randomBytes(32), TEST_VERSIONS);
  const account = master.derive("m/84'/1'/0'");
  const body = `wpkh([${master.fingerprint.toString(16).padStart(8, '0')}/84h/1h/0h]${account.publicExtendedKey}/<0;1>/*)`;
  const addressOf = (index: number) =>
    btc.p2wpkh(account.deriveChild(0).deriveChild(index).publicKey as Uint8Array, REGTEST_PARAMS).address as string;

  beforeAll(async () => {
    source = await freshSchema();
    minerAddress = fundedWallet();
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
    const [{ id: descriptorId }] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ('BitcoinRegtest', $1, $2, ${fixtureAccountKeySql('$2')}) RETURNING "id"`,
      [ACCOUNT, body],
    );
    running = await startSync(
      {
        ENVIRONMENT: 'loc',
        SYNC_DATABASE_URL: testDatabaseUrl(),
        SYNC_HEALTH_HOST: '127.0.0.1',
        SYNC_HEALTH_PORT: '0',
        SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
        SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://127.0.0.1:60401',
      },
      {
        connect: (url, logger) => SyncDatabase.connect(url, logger),
        log: new MemoryLogger(),
        // The production defaults: the Electrum connections and intervals of a deployed sync service.
        modules: [coreModule, bitcoinModule()],
      },
    );
    await waitFor('the gap scan', async () => {
      const [row] = await source.query(`SELECT "scanned_at" FROM "btc_wallet_descriptor" WHERE "id" = $1`, [
        descriptorId,
      ]);
      return row.scanned_at;
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [LiveEventsController],
      providers: [
        { provide: WalletFeatures, useValue: featuresWith({}) },
        { provide: WalletNetworks, useValue: networksWith() },
        { provide: SessionAccountService, useValue: { requireAccountId: async () => ACCOUNT } },
        { provide: DataSource, useValue: source },
        { provide: LiveConnectionSource, useFactory: poolConnectionSource, inject: [DataSource] },
        AssetStateStore,
        LiveEventAccounts,
        LiveEventsHub,
        { provide: LiveAddressRequests, useValue: { opened: () => undefined } },
        SessionGuard,
        WalletFeatureGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    const hub = app.get(LiveEventsHub);
    await waitFor('the listener', async () => hub.listening);
    stream = await openSse(`${(await app.getUrl()).replace('[::1]', '127.0.0.1')}/v1/wallet/events`, 'token');
    await stream.until((text) => events(text).length >= 1);
  });

  afterAll(async () => {
    stream?.close();
    await app?.close();
    await running?.stop();
    await source?.destroy();
  });

  /** Waits for the next `changed` with `chain` after `count` events; answers when it arrived (ms since epoch). */
  async function nextChain(count: number): Promise<number> {
    await waitFor('a changed event with chain', async () => events(stream.text()).length > count);
    const event = events(stream.text())[count];
    expect(event).toEqual({ event: 'changed', data: { kinds: expect.arrayContaining(['chain']) } });
    return Date.now();
  }

  /** Lets the events of earlier writes (other addresses, gap extension) arrive before the next measurement. */
  async function quiet(): Promise<number> {
    let count = events(stream.text()).length;
    const signal = testEnded();
    for (;;) {
      throwIfEnded(signal);
      await pause(1_500);
      throwIfEnded(signal);
      const now = events(stream.text()).length;
      if (now === count) {
        return now;
      }
      count = now;
    }
  }

  it('pushes a payment seen in the mempool and its confirmation to the open stream', async () => {
    const mempool: number[] = [];
    const confirmation: number[] = [];
    for (let i = 0; i < SAMPLES; i += 1) {
      let count = await quiet();
      const sent = Date.now();
      send(addressOf(i), '0.001');
      mempool.push((await nextChain(count)) - sent);

      count = await quiet();
      const mined = Date.now();
      mine(1, minerAddress);
      confirmation.push((await nextChain(count)) - mined);
    }
    const summary = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return `min ${sorted[0]} ms, median ${sorted[Math.floor(sorted.length / 2)]} ms, max ${sorted[sorted.length - 1]} ms`;
    };
    process.stdout.write(
      `live events regtest (${SAMPLES} samples, from before bitcoin-cli to the event):\n` +
        `  mempool payment: ${summary(mempool)} [${mempool.join(', ')}]\n` +
        `  confirmation:    ${summary(confirmation)} [${confirmation.join(', ')}]\n`,
    );
    // Every payment and every confirmation reached the stream. The printed times are information and judge nothing (A38:
    // a test never judges a time; the measurement of the response times does).
    expect([mempool.length, confirmation.length]).toEqual([SAMPLES, SAMPLES]);
  });
});
