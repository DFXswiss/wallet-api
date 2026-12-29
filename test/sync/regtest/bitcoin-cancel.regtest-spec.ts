import { randomBytes } from 'node:crypto';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { BitcoinSendService, DEFAULT_SUBMIT_TIMING, SubmitTiming } from '../../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../../src/bitcoin/bitcoin-send.store';
import { descriptorChecksum } from '../../../src/bitcoin/chain/wallet-descriptor';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { DEFAULT_BROADCAST_SETTINGS } from '../../../src/sync/bitcoin/bitcoin-broadcaster';
import { bitcoinModule } from '../../../src/sync/bitcoin/bitcoin-module';
import { socketConnector } from '../../../src/sync/bitcoin/electrum-client';
import { SyncDatabase } from '../../../src/sync/database';
import { RunningSync, coreModule, startSync } from '../../../src/sync/sync-app';
import { featuresWith } from '../../wallet-features.fixtures';
import { fixtureAccountKeySql } from '../support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { cli, cliJson, fundedWallet, mine, send as fundAddress, waitFor } from './regtest-chain';
import { observe, pause, testEnded, throwIfEnded } from '../../support/poll';

/**
 * Cancelling a payment (feature `bitcoinCancel`) against a real regtest chain (`npm run regtest:up`): Bitcoin Core 31
 * (full-RBF) and romanz/electrs as on dfxnode, wallet-api's BitcoinSendService as the role `wallet_api`, and the sync
 * service with its broadcaster as the role `wallet_sync`. `bitcoin-cli` plays the miner and the recipient only.
 */
const TEST_TIMEOUT_MS = 240_000;
jest.setTimeout(TEST_TIMEOUT_MS);

/** Submit waits for the broadcaster's result as long as the test may run (A38: a test never fails for a time). */
const PATIENT_SUBMIT: SubmitTiming = { ...DEFAULT_SUBMIT_TIMING, waitMs: TEST_TIMEOUT_MS };

const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf };
const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const REGTEST = 'BitcoinRegtest';

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('cancelling a payment with a replacement against regtest (wallet-api, sync service, electrs)', () => {
  let owner: DataSource;
  let api: DataSource;
  let service: BitcoinSendService;
  /** With the default wait of submit, for the payment that stays queued: the end of that wait is what it answers. */
  let queueing: BitcoinSendService;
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
  const outgoing = (txid: string) =>
    one<Record<string, unknown>>(`SELECT * FROM "btc_outgoing_transaction" WHERE "txid" = $1`, [txid]);
  const mempool = () => cliJson<string[]>('getrawmempool');
  const viewOf = async (txid: string) =>
    (await service.outgoing(ACCOUNT, REGTEST, null)).find((entry) => entry.txid === txid);

  /** What the device does: signs every input with the key of its address, finalizes. */
  function sign(prepared: { psbt: string; inputs: { address: string }[] }): string {
    const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    prepared.inputs.forEach((input, index) => tx.signIdx(keys.get(input.address) as Uint8Array, index));
    tx.finalize();
    return Buffer.from(tx.extract()).toString('hex');
  }

  async function code(run: () => Promise<unknown>): Promise<{ status: number; code: string }> {
    try {
      await run();
    } catch (error) {
      if (error instanceof HttpException) {
        return { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
      }
      throw error;
    }
    throw new Error('expected an error');
  }

  /** Retries the answers that ask to wait for the sync service, as the client does after `Retry-After`. */
  async function patiently<T>(run: () => Promise<T>): Promise<T> {
    // No deadline of its own (A38), and it ends with the test (test/support/poll.ts).
    const signal = testEnded();
    for (;;) {
      throwIfEnded(signal);
      let value: T;
      try {
        value = await run();
      } catch (error) {
        const body = error instanceof HttpException ? (error.getResponse() as { code?: string }) : {};
        const later = ['AccountSyncPending', 'ChainSyncStale', 'FeeEstimatesStale'].includes(body.code as string);
        if (!later) {
          throw error;
        }
        throwIfEnded(signal);
        await pause(500);
        continue;
      }
      // Also after a success: a test that is over never goes on with it.
      throwIfEnded(signal);
      return value;
    }
  }

  /** Funds an address, mines it, and waits until the sync service has the output confirmed. */
  async function fund(address: string, amount: string): Promise<string> {
    const txid = fundAddress(address, amount);
    mine(1, minerAddress);
    await waitFor(`the funding of ${address}`, async () => {
      const row = await one<{ block_height: number | null }>(
        `SELECT "block_height" FROM "btc_utxo" WHERE "txid" = $1`,
        [txid],
      );
      const watched = await one<{ status: string }>(`SELECT "status" FROM "btc_watched_address" WHERE "address" = $1`, [
        address,
      ]);
      return row !== undefined && row.block_height !== null && watched?.status === 'synced';
    });
    return txid;
  }

  /** Pays 0.1 BTC from `address` to the miner at 2 sat/vB, with change to the wallet, and waits for the mempool. */
  async function pay(address: string, changeIndex: number) {
    const prepared = await patiently(() =>
      service.prepare(ACCOUNT, REGTEST, {
        addresses: [address],
        changeAddress: addressOf(1, changeIndex),
        destination: minerAddress,
        amount: '10000000',
        feeRateSatPerVb: 2,
      }),
    );
    expect(prepared.rbf).toBe(true);
    const result = await service.submit(ACCOUNT, REGTEST, {
      prepareId: prepared.prepareId,
      transactionHex: sign(prepared),
    });
    expect(result.body.status).toBe('broadcast');
    // Stored by the chain sync as well: a payment it never saw in the mempool is never seen dropped from it.
    await waitFor('the payment in the chain view', async () => {
      const row = await one<{ status: string }>(`SELECT "status" FROM "btc_transaction" WHERE "txid" = $1`, [
        prepared.txid,
      ]);
      return row?.status === 'mempool' && (await viewOf(prepared.txid))?.cancellable === true;
    });
    return prepared;
  }

  function newService(timing?: SubmitTiming): BitcoinSendService {
    return new BitcoinSendService(
      { get: (name: string) => (name === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService,
      // A lock the sync service holds longer than usual is waited for as well.
      Object.assign(new BitcoinSendStore(api), { lockTimeoutMs: TEST_TIMEOUT_MS }),
      timing,
      // The passkey confirmation of a payment has its own tests (test/send/transaction-confirmation.spec.ts).
      featuresWith({ transactionPasskeyConfirmation: false }),
    );
  }

  async function startSyncService(): Promise<RunningSync> {
    return startSync(
      {
        ENVIRONMENT: 'loc',
        SYNC_DATABASE_URL: roleUrl(SYNC_ROLE),
        SYNC_HEALTH_HOST: '127.0.0.1',
        SYNC_HEALTH_PORT: '0',
        SYNC_BITCOIN_BLOCKCHAINS: REGTEST,
        SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://127.0.0.1:60401',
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

  beforeAll(async () => {
    owner = await freshSchema();
    minerAddress = fundedWallet();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    service = newService(PATIENT_SUBMIT);
    queueing = newService();
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
    const info = cliJson<{ checksum: string }>('getdescriptorinfo', body);
    expect(descriptorChecksum(body)).toBe(info.checksum);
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

  it('replaces the payment in the mempool, and once the replacement is mined the payment is gone for good', async () => {
    const address = addressOf(0, 0);
    await fund(address, '0.5');
    const payment = await pay(address, 0);
    expect(mempool()).toContain(payment.txid);

    const cancel = await patiently(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid));
    // Every input of the payment, one output back to the payment's own change address, a higher fee and fee rate.
    expect(cancel.replacesTxid).toBe(payment.txid);
    expect(cancel.inputs).toEqual(payment.inputs);
    expect(cancel.refundAddress).toBe(addressOf(1, 0));
    expect(cancel.outputs).toEqual([{ address: addressOf(1, 0), value: cancel.refund, kind: 'destination' }]);
    expect(cancel.refund + cancel.fee).toBe(cancel.totalInput);
    expect(cancel.fee).toBeGreaterThan(payment.fee);
    expect(cancel.feeRate).toBeGreaterThan(payment.feeRate);
    expect(cancel.originalAmount).toBe(10_000_000);
    // SEC-276: the signed payment is the one the node holds in its mempool, and its fee there is `originalFee`.
    expect(cancel.originalTransaction).toBe(cli('getrawtransaction', payment.txid));
    const entry = cliJson<{ fees: { base: number } }>('getmempoolentry', payment.txid);
    expect(Math.round(entry.fees.base * 1e8)).toBe(cancel.originalFee);
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(cancel.psbt, 'base64')));
    expect(psbt.getInput(0).sequence).toBe(0xfffffffd);

    const result = await service.submit(ACCOUNT, REGTEST, {
      prepareId: cancel.prepareId,
      transactionHex: sign(cancel),
    });
    // Bitcoin Core took the replacement and evicted the payment.
    expect(result).toMatchObject({ httpStatus: 200, body: { txid: cancel.txid, status: 'broadcast' } });
    expect(mempool()).toContain(cancel.txid);
    expect(mempool()).not.toContain(payment.txid);
    expect(await viewOf(payment.txid)).toMatchObject({
      status: 'broadcast',
      cancellable: false,
      cancellation: { txid: cancel.txid, state: 'pending', fee: cancel.fee, refund: cancel.refund, reason: null },
    });
    expect(await viewOf(cancel.txid)).toMatchObject({
      replacesTxid: payment.txid,
      destination: addressOf(1, 0),
      cancellable: false,
    });
    // A second cancellation is refused while the first one is pending.
    expect(await code(() => patiently(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid)))).toEqual({
      status: 409,
      code: 'CancelPending',
    });
    // While the replacement waits for a block, the payment is not sent again (the chain sync saw it dropped).
    await waitFor('the payment seen dropped', async () => {
      const row = await one<{ status: string }>(`SELECT "status" FROM "btc_transaction" WHERE "txid" = $1`, [
        payment.txid,
      ]);
      return row?.status === 'dropped';
    });
    // Ends with the test: a test that is over mines no block after it.
    await observe(3_000);
    expect(mempool()).not.toContain(payment.txid);
    expect(await outgoing(payment.txid)).toMatchObject({ status: 'broadcast', last_error: null });

    const [block] = mine(1, minerAddress);
    // The block holds the replacement and not the payment.
    const mined = cliJson<{ tx: string[] }>('getblock', block, '1').tx;
    expect(mined).toContain(cancel.txid);
    expect(mined).not.toContain(payment.txid);
    await waitFor('the payment replaced', async () => (await outgoing(payment.txid))?.status === 'replaced');
    expect(await outgoing(cancel.txid)).toMatchObject({ status: 'confirmed' });
    expect(await viewOf(payment.txid)).toMatchObject({
      status: 'replaced',
      cancellable: false,
      cancellation: { txid: cancel.txid, state: 'cancelled' },
    });
    // The payment is gone for good: its inputs are spent in a block, so the node refuses it.
    expect(() => cli('testmempoolaccept', JSON.stringify([sign(payment)]))).not.toThrow();
    expect(cliJson<Array<{ allowed: boolean }>>('testmempoolaccept', JSON.stringify([sign(payment)]))[0].allowed).toBe(
      false,
    );
    // The refund is the wallet's again.
    await waitFor('the refund as a spendable output', async () => {
      const row = await one<{ value: string; block_height: number | null }>(
        `SELECT "value", "block_height" FROM "btc_utxo" WHERE "txid" = $1`,
        [cancel.txid],
      );
      return row !== undefined && Number(row.value) === cancel.refund && row.block_height !== null;
    });
    // A repeat submit of the payment tells that it was cancelled.
    expect(
      await code(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex: sign(payment) }),
      ),
    ).toEqual({ status: 409, code: 'PaymentCancelled' });
  });

  it('answers confirmedFirst when the payment reaches a block before its replacement', async () => {
    const address = addressOf(0, 1);
    await fund(address, '0.5');
    const payment = await pay(address, 1);
    const cancel = await patiently(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid));
    const signed = sign(cancel);

    // The race: the replacement is queued while the sync service does not run yet, and a miner takes the payment
    // before the broadcaster sends the replacement.
    await running?.stop();
    running = undefined;
    expect(
      await queueing.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signed }),
    ).toMatchObject({ httpStatus: 202, body: { status: 'queued' } });
    mine(1, minerAddress);
    running = await startSyncService();
    await waitFor('the payment confirmed', async () => (await outgoing(payment.txid))?.status === 'confirmed');
    // The replacement is refused, its inputs are spent in the block: by the node, or by the sync service once it saw
    // the payment in the block first.
    await waitFor('the replacement refused', async () => (await outgoing(cancel.txid))?.status === 'rejected');
    expect((await outgoing(cancel.txid)).last_error).toMatch(/missingorspent|missing-inputs|bad-txns|superseded/);
    expect(await code(() => patiently(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid)))).toEqual({
      status: 409,
      code: 'PaymentConfirmed',
    });
    expect(await viewOf(payment.txid)).toMatchObject({
      status: 'confirmed',
      cancellable: false,
      cancellation: { txid: cancel.txid, state: 'confirmedFirst' },
    });
    expect(mempool()).not.toContain(cancel.txid);
  });

  it('refuses to cancel a payment that is not the account’s', async () => {
    expect(await code(() => patiently(() => service.prepareCancel(ACCOUNT, REGTEST, 'f'.repeat(64))))).toEqual({
      status: 404,
      code: 'PaymentNotFound',
    });
  });
});
