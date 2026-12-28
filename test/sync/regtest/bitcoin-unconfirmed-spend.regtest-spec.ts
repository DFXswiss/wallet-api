import { randomBytes } from 'node:crypto';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { BitcoinSendService, DEFAULT_SUBMIT_TIMING } from '../../../src/bitcoin/bitcoin-send.service';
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
import { pause, testEnded, throwIfEnded } from '../../support/poll';

/**
 * Spending unconfirmed outputs (`includeUnconfirmed`) against a real regtest chain (`npm run regtest:up`): Bitcoin Core
 * 31 (full-RBF) and romanz/electrs as on dfxnode, wallet-api's BitcoinSendService as the role `wallet_api`, and the sync
 * service with its broadcaster as the role `wallet_sync`. `bitcoin-cli` plays the miner, the recipient and a sender.
 * Every payment here spends outputs that are not in a block yet; the node must accept each, and the package of the
 * payment and its unconfirmed ancestors must pay at least the chosen fee rate.
 */
const TEST_TIMEOUT_MS = 240_000;
jest.setTimeout(TEST_TIMEOUT_MS);

const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf };
const ACCOUNT = '00000000-0000-4000-8000-0000000000e2';
const REGTEST = 'BitcoinRegtest';

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

type MempoolEntry = {
  vsize: number;
  ancestorcount: number;
  ancestorsize: number;
  fees: { base: number; ancestor: number };
};

describe('spending unconfirmed outputs against regtest (wallet-api, sync service, electrs)', () => {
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
  const outgoing = (txid: string) =>
    one<Record<string, unknown>>(`SELECT * FROM "btc_outgoing_transaction" WHERE "txid" = $1`, [txid]);
  const mempool = () => cliJson<string[]>('getrawmempool');
  const entry = (txid: string) => cliJson<MempoolEntry>('getmempoolentry', txid);
  const viewOf = async (txid: string) =>
    (await service.outgoing(ACCOUNT, REGTEST, null)).find((each) => each.txid === txid);
  /** The ancestor fee rate the node sees for `txid` (fees of the package over its vsize), in sat/vB. */
  const packageRate = (txid: string) => {
    const mempoolEntry = entry(txid);
    return Math.round(mempoolEntry.fees.ancestor * 1e8) / mempoolEntry.ancestorsize;
  };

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

  async function patiently<T>(run: () => Promise<T>): Promise<T> {
    // No deadline of its own (A38), and it ends with the test (test/support/poll.ts).
    const signal = testEnded();
    for (;;) {
      throwIfEnded(signal);
      let value: T;
      try {
        value = await run();
      } catch (error) {
        const answer = error instanceof HttpException ? (error.getResponse() as { code?: string }) : {};
        const later = ['AccountSyncPending', 'ChainSyncStale', 'FeeEstimatesStale'].includes(answer.code as string);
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

  /** Waits until the sync service stored the output `txid:vout` as unspent (confirmed or not as `confirmed`). */
  async function synced(txid: string, confirmed: boolean) {
    await waitFor(`the output of ${txid}`, async () => {
      const row = await one<{ block_height: number | null; spent_by_txid: string | null }>(
        `SELECT "block_height", "spent_by_txid" FROM "btc_utxo" WHERE "txid" = $1`,
        [txid],
      );
      const stored = await one<{ status: string }>(`SELECT "status" FROM "btc_transaction" WHERE "txid" = $1`, [txid]);
      return (
        row !== undefined &&
        row.spent_by_txid === null &&
        (row.block_height !== null) === confirmed &&
        stored?.status === (confirmed ? 'confirmed' : 'mempool')
      );
    });
  }

  async function fund(address: string, amount: string): Promise<string> {
    const txid = fundAddress(address, amount);
    mine(1, minerAddress);
    await synced(txid, true);
    return txid;
  }

  /** Prepares, signs, checks with testmempoolaccept and submits; answers the prepared payment. */
  async function sendFrom(
    addresses: string[],
    changeIndex: number,
    amount: string,
    rate: number,
    destination = minerAddress,
  ) {
    const prepared = await patiently(() =>
      service.prepare(ACCOUNT, REGTEST, {
        addresses,
        changeAddress: addressOf(1, changeIndex),
        destination,
        amount,
        feeRateSatPerVb: rate,
        includeUnconfirmed: true,
      }),
    );
    const hex = sign(prepared);
    const [accept] = cliJson<Array<{ allowed: boolean; vsize: number; fees: { base: number } }>>(
      'testmempoolaccept',
      JSON.stringify([hex]),
    );
    expect(accept.allowed).toBe(true);
    // The real vsize is at most the estimate (72-byte signatures), so the payment alone pays at least the rate.
    expect(accept.vsize).toBeLessThanOrEqual(prepared.vsize);
    const result = await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: hex });
    expect(result.body.status).toBe('broadcast');
    expect(mempool()).toContain(prepared.txid);
    return prepared;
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
    // Clear what an earlier run left in the mempool, so ancestor sets are only this run's.
    mine(1, minerAddress);
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    service = new BitcoinSendService(
      { get: (name: string) => (name === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService,
      // A lock the sync service holds longer than usual is waited for as well.
      Object.assign(new BitcoinSendStore(api), { lockTimeoutMs: TEST_TIMEOUT_MS }),
      // Submit waits for the broadcaster's result as long as the test may run (A38: a test never fails for a time).
      { ...DEFAULT_SUBMIT_TIMING, waitMs: TEST_TIMEOUT_MS },
      // The passkey confirmation of a payment has its own tests (test/send/transaction-confirmation.spec.ts).
      featuresWith({ transactionPasskeyConfirmation: false }),
    );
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

  it('sends again at once from the unconfirmed refund of a cancelled payment', async () => {
    const address = addressOf(0, 0);
    await fund(address, '0.5');
    const payment = await sendFrom([address], 0, '10000000', 2);
    await waitFor('the payment in the chain view', async () => (await viewOf(payment.txid))?.cancellable === true);
    const cancel = await patiently(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid));
    await service.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: sign(cancel) });
    expect(mempool()).toContain(cancel.txid);
    expect(mempool()).not.toContain(payment.txid);
    await synced(cancel.txid, false);
    const spendable = [address, addressOf(1, 0)];

    // The whole balance is the unconfirmed refund: without unconfirmed outputs there is nothing to spend (the bug).
    expect(
      await code(() =>
        patiently(() =>
          service.prepare(ACCOUNT, REGTEST, {
            addresses: spendable,
            changeAddress: addressOf(1, 1),
            destination: minerAddress,
            amount: '30000000',
            feeRateSatPerVb: 2,
          }),
        ),
      ),
    ).toEqual({ status: 422, code: 'InsufficientFunds' });

    // With them, the payment spends the refund; the cancellation pays more than 2 sat/vB, so nothing is added.
    const again = await sendFrom(spendable, 1, '30000000', 2);
    expect(again.inputs).toEqual([{ txid: cancel.txid, vout: 0, value: cancel.refund, address: addressOf(1, 0) }]);
    expect(again.packageFee).toEqual({ fee: 0, ancestorCount: 1, ancestorVsize: 0 });
    expect(entry(again.txid).ancestorcount).toBe(2);
    expect(packageRate(again.txid)).toBeGreaterThanOrEqual(2);

    // Everything that is left, from the still unconfirmed change of that payment.
    await synced(again.txid, false);
    const max = await sendFrom([...spendable, addressOf(1, 1)], 2, 'max', 2);
    expect(max.inputs.map((input) => input.txid)).toEqual([again.txid]);
    expect(entry(max.txid).ancestorcount).toBe(3);
    expect(packageRate(max.txid)).toBeGreaterThanOrEqual(2);
    mine(1, minerAddress);
    await waitFor('the chain confirmed', async () => (await outgoing(max.txid))?.status === 'confirmed');
  });

  it('pays what an unconfirmed parent below the chosen rate lacks (child pays for parent)', async () => {
    const address = addressOf(0, 1);
    await fund(address, '0.5');
    // The parent: a payment at 1 sat/vB with change back to the wallet.
    const parent = await sendFrom([address], 3, '10000000', 1);
    await synced(parent.txid, false);
    const parentEntry = entry(parent.txid);
    expect(Math.round(parentEntry.fees.base * 1e8)).toBe(parent.fee);

    // The child at 10 sat/vB adds 9 sat/vB for the parent's vsize.
    const child = await sendFrom([addressOf(1, 3)], 4, '20000000', 10);
    expect(child.inputs.map((input) => input.txid)).toEqual([parent.txid]);
    expect(child.packageFee?.ancestorCount).toBe(1);
    // The parent as the sync service stored it: its real vsize (the node's) and its fee.
    const stored = await one<{ vsize: number; fee: string | null }>(
      `SELECT "vsize", "fee" FROM "btc_transaction" WHERE "txid" = $1`,
      [parent.txid],
    );
    expect(stored.vsize).toBe(parentEntry.vsize);
    expect(child.packageFee?.fee).toBe(10 * stored.vsize - parent.fee);
    expect(child.packageFee?.ancestorVsize).toBe(stored.vsize);
    expect(child.fee).toBe(10 * child.vsize + (child.packageFee?.fee as number) + child.changeAddedToFee);
    // The node: the package of parent and child pays at least 10 sat/vB.
    expect(entry(child.txid).ancestorcount).toBe(2);
    expect(packageRate(child.txid)).toBeGreaterThanOrEqual(10);
    mine(1, minerAddress);
    await waitFor('the child confirmed', async () => (await outgoing(child.txid))?.status === 'confirmed');
  });

  it('frees the funds again when the unconfirmed parent is replaced and the payment drops out', async () => {
    // An incoming payment from the node's wallet, unconfirmed and replaceable.
    const address = addressOf(0, 2);
    const incoming = fundAddress(address, '0.3');
    await synced(incoming, false);
    // To an address outside the node's wallet, so the sender's wallet sees no descendant of its payment.
    const strangerKey = HDKey.fromMasterSeed(randomBytes(32), TEST_VERSIONS).derive("m/84'/1'/0'/0/0");
    const stranger = btc.p2wpkh(strangerKey.publicKey as Uint8Array, REGTEST_PARAMS).address as string;
    const child = await sendFrom([address], 5, '10000000', 2, stranger);
    expect(entry(child.txid).ancestorcount).toBe(2);
    // Stored by the chain sync first: a payment it never saw in the mempool is never seen dropped from it.
    await synced(child.txid, false);

    // The sender replaces its payment (a new txid for the same output): the node evicts the child with it.
    // bumpfee refuses a payment with descendants, so the sender's wallet signs the replacement by hand: the same inputs,
    // the same 0.3 BTC to the wallet, 0.001 BTC less change (full RBF of Bitcoin Core 31).
    const original = cliJson<{
      vin: Array<{ txid: string; vout: number }>;
      vout: Array<{ value: number; scriptPubKey: { address: string } }>;
    }>('getrawtransaction', incoming, 'true');
    const outputs = original.vout.map((output) => ({
      [output.scriptPubKey.address]:
        output.scriptPubKey.address === address ? output.value : Number((output.value - 0.001).toFixed(8)),
    }));
    const unsigned = cli(
      'createrawtransaction',
      JSON.stringify(original.vin.map(({ txid, vout }) => ({ txid, vout }))),
      JSON.stringify(outputs),
    );
    const signedHex = cliJson<{ hex: string; complete: boolean }>(
      '-rpcwallet=t',
      'signrawtransactionwithwallet',
      unsigned,
    );
    expect(signedHex.complete).toBe(true);
    const bumped = cli('sendrawtransaction', signedHex.hex);
    expect(mempool()).toContain(bumped);
    expect(mempool()).not.toContain(incoming);
    expect(mempool()).not.toContain(child.txid);

    // The payment ends refused (its input is gone) and its view says so; the output of the replacement is spendable.
    await waitFor('the payment refused', async () =>
      ['rejected', 'failed'].includes((await outgoing(child.txid))?.status as string),
    );
    expect((await viewOf(child.txid))?.status).toMatch(/rejected|failed/);
    await synced(bumped, false);
    const after = await sendFrom([address], 6, '10000000', 2);
    expect(after.inputs.map((input) => input.txid)).toEqual([bumped]);
    expect(after.packageFee?.fee).toBe(0);
    mine(1, minerAddress);
    await waitFor('the payment confirmed', async () => (await outgoing(after.txid))?.status === 'confirmed');
    // The dropped payment never comes back.
    expect(() => cli('getmempoolentry', child.txid)).toThrow();
  });

  it('waits for the confirmation of an incoming payment whose sender spends unconfirmed outputs', async () => {
    // The sender's chain: A pays the sender itself and stays unconfirmed; B spends A's output and pays the wallet.
    // A touches no wallet address, so the sync service never stores it; Electrum names B with height -1.
    const address = addressOf(0, 3);
    const senderAddress = cli('-rpcwallet=t', 'getnewaddress');
    const a = fundAddress(senderAddress, '1');
    const vout = cliJson<{ vout: Array<{ n: number; scriptPubKey: { address: string } }> }>(
      'getrawtransaction',
      a,
      'true',
    ).vout.find((output) => output.scriptPubKey.address === senderAddress)?.n as number;
    const unsigned = cli(
      'createrawtransaction',
      JSON.stringify([{ txid: a, vout }]),
      JSON.stringify([{ [address]: 0.3 }, { [senderAddress]: 0.699 }]),
    );
    const signed = cliJson<{ hex: string; complete: boolean }>(
      '-rpcwallet=t',
      'signrawtransactionwithwallet',
      unsigned,
    );
    expect(signed.complete).toBe(true);
    const b = cli('sendrawtransaction', signed.hex);
    await synced(b, false);
    expect(
      await one<{ unconfirmed_parents: boolean | null }>(
        `SELECT "unconfirmed_parents" FROM "btc_transaction" WHERE "txid" = $1`,
        [b],
      ),
    ).toEqual({ unconfirmed_parents: true });
    expect(await one(`SELECT 1 FROM "btc_transaction" WHERE "txid" = $1`, [a])).toBeUndefined();

    // Its output is shown, but not spent while A's fee and chain are unknown.
    const request = {
      addresses: [address],
      changeAddress: addressOf(1, 7),
      destination: minerAddress,
      amount: '10000000',
      feeRateSatPerVb: 2,
      includeUnconfirmed: true,
    };
    expect(await code(() => patiently(() => service.prepare(ACCOUNT, REGTEST, request)))).toEqual({
      status: 422,
      code: 'InsufficientFunds',
    });

    // Once A and B are in a block, it is spent like any confirmed output.
    mine(1, minerAddress);
    await synced(b, true);
    const after = await sendFrom([address], 7, '10000000', 2);
    expect(after.inputs.map((input) => input.txid)).toEqual([b]);
    expect(after.packageFee).toBeUndefined();
  });
});
