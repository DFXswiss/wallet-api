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
import { MAX_ANCESTOR_COUNT } from '../../../src/bitcoin/package-fee';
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
 * Speeding up a transaction (feature `bitcoinSpeedUp`) against a real regtest chain (`npm run regtest:up`): Bitcoin
 * Core 31 (full RBF, incremental relay fee 0.1 sat/vB) and romanz/electrs as on dfxnode, wallet-api's
 * BitcoinSendService as the role `wallet_api`, and the sync service with its broadcaster as the role `wallet_sync`.
 * `bitcoin-cli` plays the miner, the recipient and a foreign sender only.
 */
const TEST_TIMEOUT_MS = 300_000;
jest.setTimeout(TEST_TIMEOUT_MS);

/** Submit waits for the broadcaster's result as long as the test may run (A38: a test never fails for a time). */
const PATIENT_SUBMIT: SubmitTiming = { ...DEFAULT_SUBMIT_TIMING, waitMs: TEST_TIMEOUT_MS };

const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf };
const ACCOUNT = '00000000-0000-4000-8000-0000000000e3';
const REGTEST = 'BitcoinRegtest';

type MempoolEntry = {
  vsize: number;
  ancestorcount: number;
  ancestorsize: number;
  fees: { base: number; ancestor: number };
};

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('speeding up a transaction against regtest (wallet-api, sync service, electrs)', () => {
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
  const keys = new Map<string, HDKey>();
  for (const chain of [0, 1]) {
    for (let index = 0; index < 20; index++) {
      keys.set(addressOf(chain, index), key(chain, index));
    }
  }

  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await owner.query(sql, params))[0];
  const outgoing = (txid: string) =>
    one<Record<string, unknown>>(
      `SELECT * FROM "btc_outgoing_transaction" WHERE "txid" = $1 ORDER BY "created_at" DESC LIMIT 1`,
      [txid],
    );
  const chainStatus = async (txid: string) =>
    (await one<{ status: string } | undefined>(`SELECT "status" FROM "btc_transaction" WHERE "txid" = $1`, [txid]))
      ?.status;
  const mempool = () => cliJson<string[]>('getrawmempool');
  const entry = (txid: string) => cliJson<MempoolEntry>('getmempoolentry', txid);
  /** The ancestor fee rate the node sees for `txid` (fees of the package over its vsize), in sat/vB. */
  const packageRate = (txid: string) => {
    const mempoolEntry = entry(txid);
    return Math.round(mempoolEntry.fees.ancestor * 1e8) / mempoolEntry.ancestorsize;
  };
  const viewOf = async (txid: string) =>
    (await service.outgoing(ACCOUNT, REGTEST, null)).find((row) => row.txid === txid);

  /** What the device does: signs every input with the key of its address, finalizes. */
  function sign(prepared: { psbt: string; inputs: { address: string }[] }): string {
    const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    prepared.inputs.forEach((input, index) => tx.signIdx(keys.get(input.address)?.privateKey as Uint8Array, index));
    tx.finalize();
    return Buffer.from(tx.extract()).toString('hex');
  }

  /** A transaction made outside this service with the wallet's key: spends `from` to `outputs`, sent to the node. */
  function spendByHand(
    from: { txid: string; vout: number; value: number; address: string },
    outputs: Array<{ address: string; value: number }>,
  ): string {
    const signer = keys.get(from.address) as HDKey;
    const tx = new btc.Transaction();
    tx.addInput({
      txid: from.txid,
      index: from.vout,
      sequence: 0xfffffffd,
      witnessUtxo: {
        script: btc.p2wpkh(signer.publicKey as Uint8Array, REGTEST_PARAMS).script,
        amount: BigInt(from.value),
      },
    });
    outputs.forEach((output) => tx.addOutputAddress(output.address, BigInt(output.value), REGTEST_PARAMS));
    tx.signIdx(signer.privateKey as Uint8Array, 0);
    tx.finalize();
    return cli('sendrawtransaction', tx.hex);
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

  /** The body of the wallet error `run` throws. */
  async function details(run: () => Promise<unknown>): Promise<Record<string, unknown>> {
    try {
      await run();
    } catch (error) {
      if (error instanceof HttpException) {
        return error.getResponse() as Record<string, unknown>;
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
        const answer = error instanceof HttpException ? (error.getResponse() as { code?: string }) : {};
        const later = ['AccountSyncPending', 'ChainSyncStale', 'FeeEstimatesStale', 'AncestryUnknown'].includes(
          answer.code as string,
        );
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

  /** Waits until the sync service stored the output `txid` at `address` unspent, confirmed or not. */
  async function synced(txid: string, confirmed: boolean, address?: string) {
    return waitFor(`the output of ${txid}`, async () => {
      const row = await one<{ vout: number; value: string; address: string; block_height: number | null } | undefined>(
        `SELECT "vout", "value", "address", "block_height" FROM "btc_utxo"
         WHERE "txid" = $1 AND "spent_by_txid" IS NULL ${address ? `AND "address" = '${address}'` : ''}`,
        [txid],
      );
      const status = await chainStatus(txid);
      return row !== undefined &&
        (row.block_height !== null) === confirmed &&
        status === (confirmed ? 'confirmed' : 'mempool')
        ? { txid, vout: row.vout, value: Number(row.value), address: row.address }
        : undefined;
    });
  }

  /** Funds an address, mines it, and waits until the sync service has the output confirmed. */
  async function fund(address: string, amount: string) {
    const txid = fundAddress(address, amount);
    mine(1, minerAddress);
    return synced(txid, true, address);
  }

  /** Pays `amount` sats from `addresses` to the miner at 2 sat/vB, with change to the wallet, and waits for the view. */
  async function pay(addresses: string[], changeIndex: number, amount = '10000000') {
    const prepared = await patiently(() =>
      service.prepare(ACCOUNT, REGTEST, {
        addresses,
        changeAddress: addressOf(1, changeIndex),
        destination: minerAddress,
        amount,
        feeRateSatPerVb: 2,
      }),
    );
    const result = await service.submit(ACCOUNT, REGTEST, {
      prepareId: prepared.prepareId,
      transactionHex: sign(prepared),
    });
    expect(result.body.status).toBe('broadcast');
    // Stored by the chain sync as well: a payment it never saw in the mempool is never seen dropped from it.
    await waitFor('the payment in the chain view', async () => {
      const stored = (await chainStatus(prepared.txid)) === 'mempool';
      return stored && (await viewOf(prepared.txid))?.speedUp?.possible;
    });
    return prepared;
  }

  const speedUp = (txid: string, feeRateSatPerVb: number, addresses?: string[], on = service) =>
    patiently(() => on.prepareSpeedUp(ACCOUNT, REGTEST, txid, { feeRateSatPerVb, addresses }));
  const submit = (prepared: { prepareId: string; psbt: string; inputs: { address: string }[] }) =>
    service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: sign(prepared) });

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

  const newService = (switches: Parameters<typeof featuresWith>[0], timing = PATIENT_SUBMIT) =>
    new BitcoinSendService(
      { get: (name: string) => (name === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService,
      // A lock the sync service holds longer than usual is waited for as well.
      Object.assign(new BitcoinSendStore(api), { lockTimeoutMs: TEST_TIMEOUT_MS }),
      timing,
      // No confirmation check here: with transactionPasskeyConfirmation on, every signed submit would be refused.
      featuresWith({ transactionPasskeyConfirmation: false, ...switches }),
    );

  beforeAll(async () => {
    owner = await freshSchema();
    minerAddress = fundedWallet();
    // Clear what an earlier run left in the mempool.
    mine(1, minerAddress);
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    service = newService({});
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

  it('replaces a payment with change by the same payment at a higher fee, which is mined instead of it', async () => {
    await fund(addressOf(0, 0), '0.5');
    const payment = await pay([addressOf(0, 0)], 0);
    const faster = await speedUp(payment.txid, 5);
    expect(faster).toMatchObject({
      kind: 'speedUp',
      replacesTxid: payment.txid,
      currentTxid: payment.txid,
      destination: minerAddress,
      amount: 10_000_000,
      currentFee: payment.fee,
      inputs: payment.inputs,
      changeAddress: addressOf(1, 0),
      addedInputs: 0,
    });
    expect(faster.originalTransactionHex).toBe(sign(payment));
    expect(faster.versionTransactionsHex).toEqual([sign(payment)]);
    expect(faster.additionalFee).toBe(faster.fee - payment.fee);
    expect(faster.change).toBe(payment.change - faster.additionalFee);
    const result = await submit(faster);
    expect(result).toMatchObject({ httpStatus: 200, body: { txid: faster.txid, status: 'broadcast' } });
    expect(mempool()).toContain(faster.txid);
    expect(mempool()).not.toContain(payment.txid);
    // The node sees at least the chosen rate, and the same destination and amount.
    expect(packageRate(faster.txid)).toBeGreaterThanOrEqual(5);
    const decoded = cliJson<{ vout: Array<{ value: number; scriptPubKey: { address: string } }> }>(
      'getrawtransaction',
      faster.txid,
      'true',
    );
    expect(decoded.vout).toContainEqual(
      expect.objectContaining({ value: 0.1, scriptPubKey: expect.objectContaining({ address: minerAddress }) }),
    );
    expect(await viewOf(payment.txid)).toMatchObject({ currentTxid: faster.txid, speedUp: { possible: true } });
    expect(await viewOf(faster.txid)).toMatchObject({ replacementKind: 'speedUp', replacesTxid: payment.txid });

    const [block] = mine(1, minerAddress);
    const mined = cliJson<{ tx: Array<{ txid: string; fee?: number }> }>('getblock', block, '2').tx;
    expect(mined.map((tx) => tx.txid)).toContain(faster.txid);
    expect(mined.map((tx) => tx.txid)).not.toContain(payment.txid);
    // The fee really paid is the speed-up's.
    expect(Math.round((mined.find((tx) => tx.txid === faster.txid)?.fee as number) * 1e8)).toBe(faster.fee);
    await waitFor('the payment replaced', async () => (await outgoing(payment.txid))?.status === 'replaced');
    expect(await outgoing(faster.txid)).toMatchObject({ status: 'confirmed' });
    // The chain tables hold the payment once: the version in the block, with the fee really paid.
    await waitFor(
      'the payment dropped from the chain view',
      async () => (await chainStatus(payment.txid)) === 'dropped',
    );
    expect(await chainStatus(faster.txid)).toBe('confirmed');
    // The address rows of the wallet name the payment once (the replaced version has none left).
    await waitFor('the address rows of the replaced version gone', async () => {
      const rows = await owner.query(
        `SELECT DISTINCT a."txid" FROM "btc_address_transaction" a JOIN "btc_transaction" t
           ON t."blockchain" = a."blockchain" AND t."txid" = a."txid"
         WHERE a."txid" IN ($1, $2) AND t."status" <> 'dropped'`,
        [payment.txid, faster.txid],
      );
      return rows.length === 1 && rows[0].txid === faster.txid;
    });
    expect(await viewOf(payment.txid)).toMatchObject({
      status: 'replaced',
      speedUp: { possible: false, reason: 'PaymentAlreadyConfirmed' },
    });
    expect(
      await code(() =>
        service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex: sign(payment) }),
      ),
    ).toEqual({ status: 409, code: 'PaymentSpedUp' });
  });

  it('refuses to speed up a payment that sent everything, and pays from a further coin when one is given', async () => {
    await fund(addressOf(0, 1), '0.2');
    await fund(addressOf(0, 2), '0.1');
    const payment = await pay([addressOf(0, 1)], 1, 'max');
    expect(payment.changeAddress).toBeNull();
    expect(await code(() => speedUp(payment.txid, 5))).toEqual({ status: 422, code: 'SpeedUpSendsEverything' });
    const faster = await speedUp(payment.txid, 5, [addressOf(0, 2)]);
    expect(faster).toMatchObject({ amount: payment.amount, addedInputs: 1, changeAddress: addressOf(0, 1) });
    expect(faster.inputs).toHaveLength(2);
    expect(await submit(faster)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    expect(mempool()).toContain(faster.txid);
    expect(mempool()).not.toContain(payment.txid);
    expect(packageRate(faster.txid)).toBeGreaterThanOrEqual(5);
    mine(1, minerAddress);
    await waitFor('the speed-up confirmed', async () => (await outgoing(faster.txid))?.status === 'confirmed');
  });

  it('speeds up twice in a row, then cancels, and refuses a speed-up after the cancellation', async () => {
    await fund(addressOf(0, 3), '0.5');
    const payment = await pay([addressOf(0, 3)], 3);
    const first = await speedUp(payment.txid, 4);
    expect(first.versionTransactionsHex).toEqual([sign(payment)]);
    expect(await submit(first)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    expect(mempool()).toContain(first.txid);
    // Not above the live rate: refused before anything is built.
    expect(await code(() => speedUp(payment.txid, 4))).toEqual({ status: 422, code: 'FeeRateTooLow' });
    const second = await speedUp(payment.txid, 8);
    expect(second).toMatchObject({ currentTxid: first.txid, currentFee: first.fee });
    expect(second.versionTransactionsHex).toEqual([sign(payment), sign(first)]);
    expect(await submit(second)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    expect(mempool()).toContain(second.txid);
    expect(mempool()).not.toContain(first.txid);
    expect(packageRate(second.txid)).toBeGreaterThanOrEqual(8);
    // A third speed-up (not sent) names the whole chain: as the node decodes them, the versions that were really
    // broadcast, in order, the last one the version it replaces.
    const third = await speedUp(payment.txid, 12);
    expect(third.currentTxid).toBe(second.txid);
    expect(
      third.versionTransactionsHex.map((hex) => cliJson<{ txid: string }>('decoderawtransaction', hex).txid),
    ).toEqual([payment.txid, first.txid, second.txid]);
    expect(third.versionTransactionsHex).toEqual([sign(payment), sign(first), sign(second)]);
    expect(third.versionTransactionsHex[2]).toBe(third.originalTransactionHex);

    // Cancel after a speed-up: the request names the live version, which the answer proves (its txid, its fee as the
    // node has it); the payment's own txid and the first speed-up's are out of date.
    for (const outOfDate of [payment.txid, first.txid]) {
      expect(await details(() => patiently(() => service.prepareCancel(ACCOUNT, REGTEST, outOfDate)))).toMatchObject({
        code: 'PaymentSpedUp',
        replacedBy: second.txid,
      });
    }
    const cancel = await patiently(() => service.prepareCancel(ACCOUNT, REGTEST, second.txid));
    expect(cancel.inputs).toEqual(second.inputs);
    expect(cancel.replacesTxid).toBe(second.txid);
    // `originalTransaction` is the signed live version the node holds (with witnesses), its txid `replacesTxid`, and
    // the node's fee of it is `originalFee`.
    expect(cancel.originalTransaction).toBe(cli('getrawtransaction', second.txid));
    const decoded = cliJson<{ txid: string; hash: string }>('decoderawtransaction', cancel.originalTransaction);
    expect(decoded.txid).toBe(cancel.replacesTxid);
    expect(decoded.hash).not.toBe(decoded.txid);
    expect(cancel.originalFee).toBe(Math.round(entry(second.txid).fees.base * 1e8));
    expect(await submit(cancel)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    expect(mempool()).toContain(cancel.txid);
    expect(mempool()).not.toContain(second.txid);
    expect(await code(() => speedUp(payment.txid, 20))).toEqual({ status: 409, code: 'CancelPending' });
    // While the cancellation is out, no older version is sent again. The pause ends with the test: a test that is over
    // mines no block after it.
    await observe(3_000);
    expect(mempool()).not.toContain(payment.txid);
    expect(mempool()).not.toContain(second.txid);

    mine(1, minerAddress);
    await waitFor('every older version replaced', async () => {
      const statuses = await Promise.all([payment.txid, first.txid, second.txid].map(outgoing));
      return statuses.every((row) => row?.status === 'replaced');
    });
    expect(await outgoing(cancel.txid)).toMatchObject({ status: 'confirmed' });
    expect(await code(() => speedUp(payment.txid, 20))).toEqual({ status: 409, code: 'PaymentCancelled' });
    expect(await viewOf(payment.txid)).toMatchObject({ cancellation: { txid: cancel.txid, state: 'cancelled' } });
  });

  it('ends the speed-up rejected when the payment reaches a block while it is prepared and signed', async () => {
    await fund(addressOf(0, 4), '0.5');
    const payment = await pay([addressOf(0, 4)], 4);
    const faster = await speedUp(payment.txid, 5);
    const signed = sign(faster);
    // The race: the speed-up is queued while the sync service does not run, and a miner takes the payment first.
    await running?.stop();
    running = undefined;
    // With the default wait of submit: the end of that wait is what a payment that stays queued answers.
    const queueing = newService({}, DEFAULT_SUBMIT_TIMING);
    expect(
      await queueing.submit(ACCOUNT, REGTEST, { prepareId: faster.prepareId, transactionHex: signed }),
    ).toMatchObject({ httpStatus: 202, body: { status: 'queued' } });
    mine(1, minerAddress);
    running = await startSyncService();
    await waitFor('the payment confirmed', async () => (await outgoing(payment.txid))?.status === 'confirmed');
    await waitFor('the speed-up refused', async () => (await outgoing(faster.txid))?.status === 'rejected');
    // By the node, or by the sync service once it saw the payment in the block first.
    expect((await outgoing(faster.txid)).last_error).toMatch(/missingorspent|missing-inputs|bad-txns|superseded/);
    expect(await code(() => speedUp(payment.txid, 6))).toEqual({ status: 409, code: 'PaymentAlreadyConfirmed' });
    expect(await viewOf(payment.txid)).toMatchObject({ status: 'confirmed', currentTxid: payment.txid });
    expect(mempool()).not.toContain(faster.txid);
  });

  it('answers the older speed-up a miner took while a newer one was out, everywhere', async () => {
    mine(1, minerAddress);
    await fund(addressOf(0, 15), '0.5');
    const payment = await pay([addressOf(0, 15)], 15);
    const first = await speedUp(payment.txid, 4);
    expect(await submit(first)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    const second = await speedUp(payment.txid, 8);
    expect(await submit(second)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    expect(mempool()).toContain(second.txid);
    expect(mempool()).not.toContain(first.txid);
    // A payment prepared on the change of the newer speed-up before the block.
    await synced(second.txid, false, addressOf(1, 15));
    const onChange = await patiently(() =>
      service.prepare(ACCOUNT, REGTEST, {
        addresses: [addressOf(1, 15)],
        changeAddress: addressOf(1, 16),
        destination: minerAddress,
        amount: '1000000',
        feeRateSatPerVb: 5,
        includeUnconfirmed: true,
      }),
    );
    expect(onChange.inputs.map((input) => input.txid)).toEqual([second.txid]);

    // A miner that still had the older speed-up takes it: a block with exactly that transaction, the newer one left out.
    const { hash } = cliJson<{ hash: string }>('generateblock', minerAddress, JSON.stringify([sign(first)]));
    const mined = cliJson<{ tx: string[] }>('getblock', hash, '1').tx;
    expect(mined).toContain(first.txid);
    expect(mined).not.toContain(second.txid);
    expect(mempool()).not.toContain(second.txid);
    await waitFor('the older speed-up confirmed', async () => (await outgoing(first.txid))?.status === 'confirmed');
    await waitFor('the newer speed-up ended', async () => (await outgoing(second.txid))?.status === 'rejected');
    expect(await outgoing(payment.txid)).toMatchObject({ status: 'replaced' });
    // The route, the account view and a submit on the newer speed-up's change all follow the version in the block.
    expect(await code(() => speedUp(payment.txid, 20))).toEqual({ status: 409, code: 'PaymentAlreadyConfirmed' });
    expect(await viewOf(payment.txid)).toMatchObject({
      status: 'replaced',
      currentTxid: first.txid,
      speedUp: { possible: false, reason: 'PaymentAlreadyConfirmed' },
      cancellable: false,
    });
    expect(await viewOf(second.txid)).toMatchObject({ status: 'rejected', replacementKind: 'speedUp' });
    expect(await code(() => submit(onChange))).toEqual({ status: 410, code: 'PrepareExpired' });
    expect(mempool()).not.toContain(onChange.txid);
    // The chain tables hold the payment once, as the version in the block.
    expect(await chainStatus(first.txid)).toBe('confirmed');
    await waitFor('the newer speed-up dropped', async () => (await chainStatus(second.txid)) === 'dropped');
  });

  it('keeps the payment out when the network refuses its speed-up, and the state says so', async () => {
    await fund(addressOf(0, 5), '0.5');
    const payment = await pay([addressOf(0, 5)], 5);
    // Another device of the wallet spent the change onward at a high fee, outside this service: replacing the payment
    // now has to pay for that transaction as well (BIP 125 rule 3), which this speed-up does not.
    const change = await synced(payment.txid, false, addressOf(1, 5));
    const faster = await speedUp(payment.txid, 5);
    // The sync service does not run until the speed-up is queued: once it stored that transaction, the speed-up would
    // be refused before it reaches the network (409 `PaymentSpentOnward`).
    await running?.stop();
    running = undefined;
    const onward = spendByHand(change, [{ address: minerAddress, value: change.value - 50_000 }]);
    expect(mempool()).toContain(onward);
    const startOnceQueued = async () => {
      await waitFor('the speed-up queued', async () => (await outgoing(faster.txid))?.status === 'queued');
      running = await startSyncService();
    };
    const [refused] = await Promise.all([code(() => submit(faster)), startOnceQueued()]);
    expect(refused).toEqual({ status: 422, code: 'BroadcastRejected' });
    expect((await outgoing(faster.txid)).last_error).toMatch(/insufficient fee|rejecting replacement/);
    expect(mempool()).toContain(payment.txid);
    expect(mempool()).not.toContain(faster.txid);
    expect(await outgoing(payment.txid)).toMatchObject({ status: 'broadcast' });
    expect(await viewOf(payment.txid)).toMatchObject({ status: 'broadcast', currentTxid: payment.txid });
    expect(await viewOf(faster.txid)).toMatchObject({ status: 'rejected', replacementKind: 'speedUp' });
    mine(1, minerAddress);
    await waitFor('the payment confirmed', async () => (await outgoing(payment.txid))?.status === 'confirmed');
  });

  it('checks the fee bounds and the funds', async () => {
    await fund(addressOf(0, 6), '0.10001');
    // 1,000 sat over the amount: enough for the payment's fee and a small speed-up, not for a large one.
    const payment = await pay([addressOf(0, 6)], 6);
    expect(await code(() => speedUp(payment.txid, 1_000.1))).toEqual({ status: 400, code: 'FeeRateChoiceInvalid' });
    expect(await code(() => speedUp(payment.txid, 1))).toEqual({ status: 422, code: 'FeeRateTooLow' });
    expect(await code(() => speedUp(payment.txid, 500))).toEqual({ status: 422, code: 'InsufficientFunds' });
    // Without nextBlockFee the narrow bound of a custom fee rate applies.
    const narrow = newService({ nextBlockFee: false });
    expect(await code(() => speedUp(payment.txid, 1_000, undefined, narrow))).toEqual({
      status: 422,
      code: 'FeeRateOutOfRange',
    });
    mine(1, minerAddress);
    await waitFor('the payment confirmed', async () => (await outgoing(payment.txid))?.status === 'confirmed');
  });

  it('lets a child pay for an unconfirmed incoming transaction until the package reaches the chosen rate', async () => {
    mine(1, minerAddress);
    const address = addressOf(0, 7);
    const parent = cli('-rpcwallet=t', '-named', 'sendtoaddress', `address=${address}`, 'amount=0.3', 'fee_rate=1');
    await synced(parent, false, address);
    // A child prepared at another rate first: the second prepare supersedes it.
    const superseded = await patiently(() =>
      service.prepareChildPaysForParent(ACCOUNT, REGTEST, parent, { addresses: [address], feeRateSatPerVb: 8 }),
    );
    const child = await patiently(() =>
      service.prepareChildPaysForParent(ACCOUNT, REGTEST, parent, { addresses: [address], feeRateSatPerVb: 10 }),
    );
    expect(child.inputs).toEqual(superseded.inputs);
    expect(await code(() => submit(superseded))).toEqual({ status: 410, code: 'PrepareExpired' });
    expect(child).toMatchObject({ kind: 'childPaysForParent', parentTxid: parent, destination: address });
    expect(child.packageFee.ancestorCount).toBe(1);
    expect(child.currentFee).toBe(Math.round(entry(parent).fees.base * 1e8));
    expect(await submit(child)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    // The node: child and parent together pay at least 10 sat/vB.
    expect(entry(child.txid).ancestorcount).toBe(2);
    expect(packageRate(child.txid)).toBeGreaterThanOrEqual(10);
    expect(await viewOf(child.txid)).toMatchObject({ parentTxid: parent });
    // Its output is spent by the child now.
    const another = () =>
      patiently(() =>
        service.prepareChildPaysForParent(ACCOUNT, REGTEST, parent, { addresses: [address], feeRateSatPerVb: 12 }),
      );
    expect(await code(another)).toEqual({ status: 409, code: 'OutputAlreadySpent' });
    const [block] = mine(1, minerAddress);
    expect(cliJson<{ tx: string[] }>('getblock', block, '1').tx).toEqual(expect.arrayContaining([parent, child.txid]));
    await waitFor('the child confirmed', async () => (await outgoing(child.txid))?.status === 'confirmed');
    expect(await code(another)).toEqual({ status: 409, code: 'ParentConfirmed' });
  });

  it('refuses a child for each case the route names', async () => {
    mine(1, minerAddress);
    const childOf = (txid: string, addresses: string[], rate = 10) =>
      patiently(() => service.prepareChildPaysForParent(ACCOUNT, REGTEST, txid, { addresses, feeRateSatPerVb: rate }));
    // Not known, and a payment of the account.
    expect(await code(() => childOf('f'.repeat(64), [addressOf(0, 8)]))).toEqual({
      status: 404,
      code: 'ParentNotFound',
    });
    const funding = await fund(addressOf(0, 8), '0.5');
    const payment = await pay([addressOf(0, 8)], 8);
    expect(await code(() => childOf(payment.txid, [addressOf(1, 8)]))).toEqual({
      status: 409,
      code: 'ParentIsOutgoingPayment',
    });
    // No output at the addresses: answered as an unknown txid, so no account learns what the service stores.
    const incoming = cli(
      '-rpcwallet=t',
      '-named',
      'sendtoaddress',
      `address=${addressOf(0, 9)}`,
      'amount=0.2',
      'fee_rate=1',
    );
    await synced(incoming, false, addressOf(0, 9));
    expect(await code(() => childOf(incoming, [funding.address]))).toEqual({ status: 404, code: 'ParentNotFound' });
    // The parent already pays the rate.
    expect(await code(() => childOf(incoming, [addressOf(0, 9)], 1))).toEqual({
      status: 422,
      code: 'ParentFeeSufficient',
    });
    // An output that does not pay for the child's own fee.
    const small = cli(
      '-rpcwallet=t',
      '-named',
      'sendtoaddress',
      `address=${addressOf(0, 10)}`,
      'amount=0.00001',
      'fee_rate=1',
    );
    await synced(small, false, addressOf(0, 10));
    expect(await code(() => childOf(small, [addressOf(0, 10)]))).toEqual({ status: 422, code: 'OutputBelowCost' });
    // The sender replaced its transaction: the parent left the mempool.
    cli('-rpcwallet=t', 'bumpfee', incoming);
    await waitFor('the parent dropped', async () => (await chainStatus(incoming)) === 'dropped');
    expect(await code(() => childOf(incoming, [addressOf(0, 9)]))).toEqual({ status: 409, code: 'ParentReplaced' });
    mine(1, minerAddress);
  });

  it('refuses a child beyond the ancestor limits of a payment', async () => {
    const address = addressOf(0, 11);
    let previous = await fund(address, '0.5');
    // A chain of more unconfirmed transactions than a payment may depend on, made outside this service.
    for (let index = 0; index <= MAX_ANCESTOR_COUNT; index++) {
      const txid = spendByHand(previous, [{ address, value: previous.value - 500 }]);
      previous = { txid, vout: 0, value: previous.value - 500, address };
    }
    await synced(previous.txid, false, address);
    expect(
      await code(() =>
        patiently(() =>
          service.prepareChildPaysForParent(ACCOUNT, REGTEST, previous.txid, {
            addresses: [address],
            feeRateSatPerVb: 10,
          }),
        ),
      ),
    ).toEqual({ status: 422, code: 'TooManyUnconfirmedAncestors' });
    mine(1, minerAddress);
  });

  it('never lets a speed-up or a cancellation break a payment prepared on the change, and never queues one', async () => {
    mine(1, minerAddress);
    await fund(addressOf(0, 13), '0.5');
    const payment = await pay([addressOf(0, 13)], 13);
    const changeAddress = addressOf(1, 13);
    await synced(payment.txid, false, changeAddress);
    /** A payment of 0.01 BTC from the change address, unconfirmed outputs included (#169). */
    const onChange = () =>
      patiently(() =>
        service.prepare(ACCOUNT, REGTEST, {
          addresses: [changeAddress],
          changeAddress: addressOf(1, 14),
          destination: minerAddress,
          amount: '1000000',
          feeRateSatPerVb: 5,
          includeUnconfirmed: true,
        }),
      );
    const queuedRow = async (prepareId: string) =>
      one<unknown>(`SELECT 1 FROM "btc_outgoing_transaction" WHERE "prepare_id" = $1`, [prepareId]);

    // A payment prepared on the change refuses the speed-up while it waits for its submit.
    const first = await onChange();
    expect(first.inputs.map((input) => input.txid)).toEqual([payment.txid]);
    expect(await code(() => speedUp(payment.txid, 5))).toEqual({ status: 409, code: 'PaymentSpentOnward' });
    expect(await viewOf(payment.txid)).toMatchObject({ speedUp: { possible: false, reason: 'PaymentSpentOnward' } });
    // Released, the speed-up is prepared; one prepared on the change after it is caught at the speed-up's submit.
    await service.cancel(ACCOUNT, REGTEST, first.prepareId);
    const faster = await speedUp(payment.txid, 5);
    const late = await onChange();
    expect(await code(() => submit(faster))).toEqual({ status: 409, code: 'PaymentSpentOnward' });
    expect(mempool()).not.toContain(faster.txid);
    expect(mempool()).toContain(payment.txid);
    await service.cancel(ACCOUNT, REGTEST, late.prepareId);
    expect(await submit(faster)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    expect(mempool()).not.toContain(payment.txid);
    // The payment's change is gone with it: no new prepare selects it, whether or not the sync service has seen that
    // yet (until it stores the speed-up's change at the same address nothing is left; then only that one is offered).
    const right = await onChange().then(
      (prepared) => prepared.inputs.map((input) => input.txid),
      (error: unknown) => (error instanceof HttpException ? (error.getResponse() as { code: string }).code : error),
    );
    expect([[faster.txid], 'InsufficientFunds']).toContainEqual(right);

    // The change of the live version is spendable; a cancellation (not refused for a prepared payment) that is then
    // sent takes it away, and the prepared payment on it is refused at its submit, never queued.
    await synced(faster.txid, false, changeAddress);
    const healthy = await onChange();
    expect(healthy.inputs.map((input) => input.txid)).toEqual([faster.txid]);
    const cancel = await patiently(() => service.prepareCancel(ACCOUNT, REGTEST, faster.txid));
    expect(cancel).toMatchObject({ replacesTxid: faster.txid, originalTransaction: sign(faster) });
    expect(await submit(cancel)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    expect(mempool()).not.toContain(faster.txid);
    expect(await code(() => submit(healthy))).toEqual({ status: 410, code: 'PrepareExpired' });
    expect(await queuedRow(healthy.prepareId)).toBeUndefined();
    expect(mempool()).not.toContain(healthy.txid);
    mine(1, minerAddress);
    await waitFor('the cancellation confirmed', async () => (await outgoing(cancel.txid))?.status === 'confirmed');
  });

  it('sends an unconfirmed incoming output on without a speed-up, paying for its parent', async () => {
    mine(1, minerAddress);
    const address = addressOf(0, 12);
    const incoming = cli('-rpcwallet=t', '-named', 'sendtoaddress', `address=${address}`, 'amount=0.3', 'fee_rate=1');
    await synced(incoming, false, address);
    const prepared = await patiently(() =>
      service.prepare(ACCOUNT, REGTEST, {
        addresses: [address],
        changeAddress: addressOf(1, 12),
        destination: minerAddress,
        amount: '10000000',
        feeRateSatPerVb: 5,
        includeUnconfirmed: true,
      }),
    );
    expect(prepared.inputs.map((input) => input.txid)).toEqual([incoming]);
    expect(prepared.packageFee?.ancestorCount).toBe(1);
    expect(await submit(prepared)).toMatchObject({ httpStatus: 200, body: { status: 'broadcast' } });
    expect(packageRate(prepared.txid)).toBeGreaterThanOrEqual(5);
    mine(1, minerAddress);
    await waitFor('the payment confirmed', async () => (await outgoing(prepared.txid))?.status === 'confirmed');
  });
});
