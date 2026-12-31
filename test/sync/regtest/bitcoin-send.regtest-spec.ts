import { randomBytes } from 'node:crypto';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { BitcoinPrepareResponseDto } from '../../../src/bitcoin/bitcoin-prepare.dto';
import { BitcoinSendService } from '../../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../../src/bitcoin/bitcoin-send.store';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { DEFAULT_BROADCAST_SETTINGS } from '../../../src/sync/bitcoin/bitcoin-broadcaster';
import { bitcoinJobName, bitcoinModule } from '../../../src/sync/bitcoin/bitcoin-module';
import { descriptorChecksum } from '../../../src/bitcoin/chain/wallet-descriptor';
import { ElectrumClient, socketConnector } from '../../../src/sync/bitcoin/electrum-client';
import { SyncDatabase } from '../../../src/sync/database';
import { RunningSync, coreModule, startSync } from '../../../src/sync/sync-app';
import { fixtureAccountKeySql } from '../support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { cli, cliJson, compose, fundedWallet, mine, send, waitFor } from './regtest-chain';
import { submitToResult } from './submit-result';
import { pause, testEnded, throwIfEnded } from '../../support/poll';

/**
 * Step 6 against a real regtest chain (`npm run regtest:up`): wallet-api's BitcoinSendService on the database as the
 * role `wallet_api`, the sync service as the role `wallet_sync` with its broadcaster, and romanz/electrs in front of
 * Bitcoin Core. wallet-api reaches only the database; the sync service reaches only electrs (Electrum
 * `blockchain.transaction.broadcast`, no RPC of Bitcoin Core). `bitcoin-cli` only plays the other side: the miner,
 * payers, and a double spender.
 */
const TEST_TIMEOUT_MS = 240_000;
jest.setTimeout(TEST_TIMEOUT_MS);

const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf };
const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000000d2';
const REGTEST = 'BitcoinRegtest';
const ELECTRUM = { host: '127.0.0.1', port: 60401 };

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('sending through the database against regtest (wallet-api, sync service, electrs)', () => {
  let owner: DataSource;
  let api: DataSource;
  let service: BitcoinSendService;
  let running: RunningSync | undefined;
  let minerAddress: string;
  const log = new MemoryLogger();
  const master = HDKey.fromMasterSeed(randomBytes(32), TEST_VERSIONS);
  const account = master.derive("m/84'/1'/0'");
  const body = `wpkh([${master.fingerprint.toString(16).padStart(8, '0')}/84h/1h/0h]${account.publicExtendedKey}/<0;1>/*)`;
  const key = (chain: number, index: number) => account.deriveChild(chain).deriveChild(index);
  const addressOf = (chain: number, index: number) =>
    btc.p2wpkh(key(chain, index).publicKey as Uint8Array, REGTEST_PARAMS).address as string;
  const keys = new Map<string, Uint8Array>();
  for (const chain of [0, 1]) {
    for (let index = 0; index < 20; index++) {
      keys.set(addressOf(chain, index), key(chain, index).privateKey as Uint8Array);
    }
  }

  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await owner.query(sql, params))[0];
  const nodeHeight = () => Number(cli('getblockcount'));
  const outgoing = (txid: string) =>
    one<Record<string, unknown>>(`SELECT * FROM "btc_outgoing_transaction" WHERE "txid" = $1`, [txid]);

  /** What the device does: checks nothing here, signs every input with the key of its address, finalizes. */
  function sign(prepared: BitcoinPrepareResponseDto): string {
    const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    prepared.inputs.forEach((input, index) => tx.signIdx(keys.get(input.address) as Uint8Array, index));
    tx.finalize();
    return Buffer.from(tx.extract()).toString('hex');
  }

  async function startSyncService(): Promise<RunningSync> {
    return startSync(
      {
        ENVIRONMENT: 'loc',
        SYNC_DATABASE_URL: roleUrl(SYNC_ROLE),
        SYNC_HEALTH_HOST: '127.0.0.1',
        SYNC_HEALTH_PORT: '0',
        SYNC_BITCOIN_BLOCKCHAINS: REGTEST,
        SYNC_BITCOINREGTEST_ELECTRUM_URL: `tcp://${ELECTRUM.host}:${ELECTRUM.port}`,
        SYNC_BITCOIN_TIP_INTERVAL_SECONDS: '1',
        SYNC_BITCOIN_ADDRESS_INTERVAL_SECONDS: '1',
        SYNC_BITCOIN_FEE_INTERVAL_SECONDS: '5',
        SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS: '1',
      },
      {
        connect: (url, logger) => SyncDatabase.connect(url, logger),
        log,
        modules: [
          coreModule,
          bitcoinModule({
            connector: socketConnector,
            electrumOptions: {
              // A slow answer is waited for: a timeout would send a broadcast again and quarantine an address.
              requestTimeoutMs: TEST_TIMEOUT_MS,
              pingIntervalMs: 5_000,
              minBackoffMs: 200,
              maxBackoffMs: 1_000,
            },
            listenOptions: { minBackoffMs: 200, maxBackoffMs: 1_000 },
            broadcast: { ...DEFAULT_BROADCAST_SETTINGS, minBackoffMs: 500, maxBackoffMs: 1_000 },
          }),
        ],
      },
    );
  }

  /** Funds an address of the wallet, mines it, and waits until the sync service has the output confirmed. */
  async function fund(address: string, amount: string): Promise<string> {
    const txid = send(address, amount);
    mine(1, minerAddress);
    await waitFor(`the funding of ${address}`, async () => {
      const row = await one<{ block_height: number | null }>(
        `SELECT "block_height" FROM "btc_utxo" WHERE "txid" = $1`,
        [txid],
      );
      const watched = await one<{ status: string }>(`SELECT "status" FROM "btc_watched_address" WHERE "address" = $1`, [
        address,
      ]);
      return row?.block_height !== null && row !== undefined && watched?.status === 'synced';
    });
    return txid;
  }

  /**
   * Prepares like the client: while the sync service catches up (409 `AccountSyncPending`, 503 `ChainSyncStale`, for
   * example after a reorg of a test before), it tries again after a pause, as `Retry-After` asks.
   */
  async function prepareFrom(addresses: string[], amount: string): Promise<BitcoinPrepareResponseDto> {
    // No deadline of its own (A38), and it ends with the test (test/support/poll.ts).
    const signal = testEnded();
    for (;;) {
      throwIfEnded(signal);
      let prepared: Awaited<ReturnType<typeof service.prepare>>;
      try {
        prepared = await service.prepare(ACCOUNT, REGTEST, {
          addresses,
          changeAddress: addressOf(1, 0),
          destination: minerAddress,
          amount,
          feeRateSatPerVb: 2,
        });
      } catch (error) {
        const body = error instanceof HttpException ? (error.getResponse() as { code?: string }) : {};
        const later = body.code === 'AccountSyncPending' || body.code === 'ChainSyncStale';
        if (!later) {
          throw error;
        }
        throwIfEnded(signal);
        await pause(500);
        continue;
      }
      // Also after a success: a test that is over never goes on with it.
      throwIfEnded(signal);
      return prepared;
    }
  }

  /** The wallet error `run` throws; a stale tip (503 `ChainSyncStale`) only says that work ran slowly: asked again. */
  async function code(run: () => Promise<unknown>): Promise<{ status: number; code: string }> {
    const signal = testEnded();
    for (;;) {
      throwIfEnded(signal);
      try {
        await run();
      } catch (error) {
        if (!(error instanceof HttpException)) {
          throw error;
        }
        const answer = { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
        if (answer.code !== 'ChainSyncStale') {
          return answer;
        }
        await pause(500);
        continue;
      }
      throw new Error('expected an error');
    }
  }

  /**
   * A store that waits for its locks as long as the test may run: the spend lock of another request, or a row another
   * transaction (for example of the sync service) holds longer than usual, never answers 503 `SpendLockBusy` (A38).
   */
  function patientStore(): BitcoinSendStore {
    return Object.assign(new BitcoinSendStore(api), { lockTimeoutMs: TEST_TIMEOUT_MS });
  }

  function newService(): BitcoinSendService {
    return new BitcoinSendService(
      { get: (name: string) => (name === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService,
      patientStore(),
    );
  }

  beforeAll(async () => {
    owner = await freshSchema();
    minerAddress = fundedWallet();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    service = newService();
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
    const info = cliJson<{ checksum: string }>('getdescriptorinfo', body);
    expect(descriptorChecksum(body)).toBe(info.checksum);
    // wallet-api registers the account's descriptor (as the role wallet_api); the sync service derives and watches.
    await api.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')})`,
      [REGTEST, ACCOUNT, `${body}#${info.checksum}`],
    );
    running = await startSyncService();
    await waitFor('the gap scan', async () =>
      Boolean((await one<{ scanned_at: Date | null }>(`SELECT "scanned_at" FROM "btc_wallet_descriptor"`)).scanned_at),
    );
  });

  afterAll(async () => {
    await running?.stop();
    await api?.destroy();
    await owner?.destroy();
  });

  let sent: BitcoinPrepareResponseDto;

  it('prepares from the synced outputs, queues the signed payment, and broadcasts it over Electrum', async () => {
    const fundingTxid = await fund(addressOf(0, 0), '0.5');
    // The user reviews a payment of the only output and goes back without sending it; nothing releases it.
    const reviewed = await prepareFrom([addressOf(0, 0), addressOf(1, 0)], '1000000');
    // The next prepare of the wallet replaces it at once and spends the same output (no InsufficientFunds).
    sent = await prepareFrom([addressOf(0, 0), addressOf(1, 0)], '10000000');
    expect(sent.inputs).toEqual([
      { txid: fundingTxid, vout: expect.any(Number), value: 50_000_000, address: addressOf(0, 0) },
    ]);
    expect(reviewed.inputs).toEqual(sent.inputs);
    // The PSBT carries the previous transaction the sync service stored (nonWitnessUtxo), so the device can check it.
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(sent.psbt, 'base64')));
    expect(psbt.getInput(0).nonWitnessUtxo).toBeDefined();
    // The replaced payment is never sent.
    expect(
      await code(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: reviewed.prepareId, transactionHex: sign(reviewed) }),
      ),
    ).toEqual({ status: 410, code: 'PrepareExpired' });

    const transactionHex = sign(sent);
    const result = await submitToResult(service, ACCOUNT, REGTEST, { prepareId: sent.prepareId, transactionHex });
    expect(result).toEqual({
      httpStatus: 200,
      body: { txid: sent.txid, prepareId: sent.prepareId, status: 'broadcast', alreadySubmitted: false },
    });
    expect(cliJson<string[]>('getrawmempool')).toContain(sent.txid);
    expect(await outgoing(sent.txid)).toMatchObject({ status: 'broadcast', attempts: 1, last_error: null });

    // A repeat is answered from the row; nothing is sent twice.
    await expect(service.submit(ACCOUNT, REGTEST, { prepareId: sent.prepareId, transactionHex })).resolves.toEqual({
      httpStatus: 200,
      body: { txid: sent.txid, prepareId: sent.prepareId, status: 'broadcast', alreadySubmitted: true },
    });
    // The chain sync sees the spend in the mempool; the account shows the payment as pending.
    await waitFor('the spend in the mempool', async () => {
      const row = await one<{ spent_by_txid: string | null }>(
        `SELECT "spent_by_txid" FROM "btc_utxo" WHERE "txid" = $1`,
        [fundingTxid],
      );
      return row?.spent_by_txid === sent.txid;
    });
    expect(await service.outgoing(ACCOUNT, REGTEST, null)).toEqual([
      expect.objectContaining({ txid: sent.txid, status: 'broadcast', amount: 10_000_000, destination: minerAddress }),
    ]);
  });

  it('follows the confirmation and a reorg that takes the block away', async () => {
    const [block] = mine(1, minerAddress);
    const height = nodeHeight();
    await waitFor('the confirmation', async () => (await outgoing(sent.txid))?.status === 'confirmed');
    expect(await outgoing(sent.txid)).toMatchObject({ status: 'confirmed', block_height: height });
    expect((await outgoing(sent.txid)).confirmed_at).toBeInstanceOf(Date);

    cli('invalidateblock', block);
    await waitFor('the payment back in the mempool', async () => (await outgoing(sent.txid))?.status === 'broadcast');
    expect(await outgoing(sent.txid)).toMatchObject({ confirmed_at: null, block_height: null });
    expect(cliJson<string[]>('getrawmempool')).toContain(sent.txid);

    mine(2, cli('-rpcwallet=t', 'getnewaddress'));
    await waitFor('the confirmation on the new chain', async () => (await outgoing(sent.txid))?.status === 'confirmed');
    expect(await outgoing(sent.txid)).toMatchObject({ block_height: height });
    // A repeat after the confirmation answers it.
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: sent.prepareId, transactionHex: sign(sent) }),
    ).resolves.toMatchObject({ httpStatus: 200, body: { status: 'confirmed', alreadySubmitted: true } });
  });

  /** Spends the one input of `prepared` (0.2 BTC at receive address `index`) outside this service, in a block. */
  async function spendElsewhere(prepared: BitcoinPrepareResponseDto, index: number): Promise<void> {
    const [{ txid, vout }] = prepared.inputs;
    const other = new btc.Transaction();
    other.addInput({
      txid,
      index: vout,
      witnessUtxo: {
        script: btc.p2wpkh(key(0, index).publicKey as Uint8Array, REGTEST_PARAMS).script,
        amount: 20_000_000n,
      },
    });
    other.addOutputAddress(minerAddress, 19_990_000n, REGTEST_PARAMS);
    other.sign(key(0, index).privateKey as Uint8Array);
    other.finalize();
    const client = new ElectrumClient(await socketConnector(ELECTRUM, TEST_TIMEOUT_MS), TEST_TIMEOUT_MS);
    try {
      await client.request('blockchain.transaction.broadcast', [other.hex]);
    } finally {
      client.close();
    }
    mine(1, minerAddress);
  }

  it('answers 410 PrepareExpired once the sync service knows that the inputs were spent elsewhere', async () => {
    const address = addressOf(0, 1);
    const fundingTxid = await fund(address, '0.2');
    const prepared = await prepareFrom([address], '5000000');
    await spendElsewhere(prepared, 1);
    // Only an address in step proves that a missing output is spent.
    await waitFor('the other spend confirmed', async () => {
      const rows = await owner.query(`SELECT 1 FROM "btc_utxo" WHERE "txid" = $1`, [fundingTxid]);
      const watched = await one<{ status: string }>(`SELECT "status" FROM "btc_watched_address" WHERE "address" = $1`, [
        address,
      ]);
      return rows.length === 0 && watched?.status === 'synced';
    });

    // The device asks before it signs, and submit checks again: nothing is queued.
    await expect(service.check(ACCOUNT, REGTEST, prepared.prepareId)).rejects.toMatchObject({
      response: { statusCode: 410, code: 'PrepareExpired', reason: 'inputsSpent' },
    });
    expect(
      await code(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: sign(prepared) }),
      ),
    ).toEqual({ status: 410, code: 'PrepareExpired' });
    expect(await outgoing(prepared.txid)).toBeUndefined();
  });

  it('answers 422 BroadcastRejected when the node refuses inputs that were spent elsewhere meanwhile', async () => {
    const address = addressOf(0, 5);
    await fund(address, '0.2');
    const prepared = await prepareFrom([address], '5000000');
    // The sync service does not run until the payment is queued: once it knew the other spend, submit would refuse the
    // payment before it reaches the node (410 `PrepareExpired`, the test above).
    await running?.stop();
    running = undefined;
    await spendElsewhere(prepared, 5);
    const startOnceQueued = async () => {
      await waitFor('the payment queued', async () => (await outgoing(prepared.txid))?.status === 'queued');
      running = await startSyncService();
    };
    const [refused] = await Promise.all([
      code(() =>
        submitToResult(service, ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: sign(prepared) }),
      ),
      startOnceQueued(),
    ]);
    expect(refused).toEqual({ status: 422, code: 'BroadcastRejected' });
    const row = await outgoing(prepared.txid);
    expect(row).toMatchObject({ status: 'rejected', attempts: 1 });
    expect(row.last_error).toMatch(/missingorspent|missing-inputs|bad-txns/);
    expect(
      (await service.outgoing(ACCOUNT, REGTEST, null)).find((entry) => entry.txid === prepared.txid),
    ).toMatchObject({
      status: 'rejected',
      reason: row.last_error,
    });
  });

  it('refuses a junk signature before it is queued, and the broadcaster rejects one the node refuses', async () => {
    const address = addressOf(0, 4);
    await fund(address, '0.1');
    const prepared = await prepareFrom([address], '1000000');
    // A DER-shaped junk signature next to the wallet's public key, which anyone can read from the chain.
    const junk = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    junk.signIdx(keys.get(address) as Uint8Array, 0);
    junk.finalize();
    const publicKey = (junk.getInput(0).finalScriptWitness as Uint8Array[])[1];
    junk.updateInput(
      0,
      { finalScriptWitness: [new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0x01]), publicKey] },
      true,
    );
    const junkHex = Buffer.from(junk.extract()).toString('hex');
    expect(
      await code(() => service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: junkHex })),
    ).toEqual({ status: 422, code: 'SignatureInvalid' });
    expect(await outgoing(prepared.txid)).toBeUndefined();

    // Queued all the same (as before the check), the node refuses it with the wording of Bitcoin Core 30 and later,
    // and the broadcaster takes that as a rejection instead of trying it again for a day.
    const store = patientStore();
    await store.underSpendLock(REGTEST, null, async (spend) => {
      const locked = await spend.lockPrepared(prepared.prepareId, ACCOUNT);
      return spend.queue({
        blockchain: REGTEST,
        txid: prepared.txid,
        prepareId: prepared.prepareId,
        walletAccountId: ACCOUNT,
        rawHex: junkHex,
        inputs: locked?.inputs ?? [],
        amount: prepared.amount,
        fee: prepared.fee,
        destination: prepared.destination,
      });
    });
    await waitFor('the rejection', async () => (await outgoing(prepared.txid))?.status === 'rejected');
    expect((await outgoing(prepared.txid)).last_error).toMatch(/script-verify-flag/);
    // Its input is free again.
    await expect(prepareFrom([address], '1000000')).resolves.toMatchObject({
      inputs: [expect.objectContaining({ txid: prepared.inputs[0].txid })],
    });
  });

  it('keeps a payment queued while electrs is down and sends it once electrs is back', async () => {
    const address = addressOf(0, 2);
    await fund(address, '0.3');
    const prepared = await prepareFrom([address], '1000000');
    compose('stop', 'electrs');
    const logged = log.entries.length;
    try {
      const result = await service.submit(ACCOUNT, REGTEST, {
        prepareId: prepared.prepareId,
        transactionHex: sign(prepared),
      });
      expect(result).toMatchObject({ httpStatus: 202, body: { status: 'queued', alreadySubmitted: false } });
      // electrs stays down until the broadcaster ran for the queued payment and found no connection.
      await waitFor('a run of the broadcaster without a connection', async () =>
        log.entries
          .slice(logged)
          .some(
            ({ message, fields }) =>
              message === 'sync job failed' &&
              fields.job === bitcoinJobName(REGTEST, 'broadcast') &&
              String(fields.error).includes('Electrum not connected'),
          ),
      );
      expect(await outgoing(prepared.txid)).toMatchObject({ status: 'queued' });
    } finally {
      compose('start', 'electrs');
    }
    await waitFor(
      'the broadcast after electrs is back',
      async () => (await outgoing(prepared.txid))?.status === 'broadcast',
    );
    expect(cliJson<string[]>('getrawmempool')).toContain(prepared.txid);
    mine(1, minerAddress);
    await waitFor('the confirmation', async () => (await outgoing(prepared.txid))?.status === 'confirmed');
  });

  it('sends a payment queued while the sync service was stopped after its restart', async () => {
    const address = addressOf(0, 3);
    await fund(address, '0.4');
    const prepared = await prepareFrom([address], '2000000');
    await running?.stop();
    running = undefined;
    const result = await service.submit(ACCOUNT, REGTEST, {
      prepareId: prepared.prepareId,
      transactionHex: sign(prepared),
    });
    expect(result).toMatchObject({ httpStatus: 202, body: { status: 'queued' } });
    expect(await outgoing(prepared.txid)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(cliJson<string[]>('getrawmempool')).not.toContain(prepared.txid);

    running = await startSyncService();
    await waitFor(
      'the broadcast after the restart',
      async () => (await outgoing(prepared.txid))?.status === 'broadcast',
    );
    expect(cliJson<string[]>('getrawmempool')).toContain(prepared.txid);
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: sign(prepared) }),
    ).resolves.toMatchObject({ httpStatus: 200, body: { status: 'broadcast', alreadySubmitted: true } });
    mine(1, minerAddress);
    await waitFor('the confirmation', async () => (await outgoing(prepared.txid))?.status === 'confirmed');
  });

  it('refuses another account a prepare from the wallet’s addresses and leaves the outputs to the wallet', async () => {
    const address = addressOf(0, 4);
    await fund(address, '0.1');
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [OTHER_ACCOUNT]);
    const othersChange = btc.p2wpkh(HDKey.fromMasterSeed(randomBytes(32)).publicKey as Uint8Array, REGTEST_PARAMS)
      .address as string;
    expect(
      await code(() =>
        service.prepare(OTHER_ACCOUNT, REGTEST, {
          addresses: [address],
          changeAddress: othersChange,
          destination: minerAddress,
          amount: 'max',
          feeRateSatPerVb: 2,
        }),
      ),
    ).toEqual({ status: 409, code: 'AccountSyncPending' });
    expect(
      await owner.query(`SELECT 1 FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1`, [OTHER_ACCOUNT]),
    ).toEqual([]);
    const own = await prepareFrom([address], '1000000');
    expect(own.inputs).toEqual([expect.objectContaining({ address, value: 10_000_000 })]);
  });
});
