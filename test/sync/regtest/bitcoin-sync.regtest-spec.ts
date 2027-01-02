import { randomBytes } from 'node:crypto';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { DataSource } from 'typeorm';
import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { bitcoinModule } from '../../../src/sync/bitcoin/bitcoin-module';
import { descriptorChecksum } from '../../../src/bitcoin/chain/wallet-descriptor';
import { ElectrumClient, socketConnector } from '../../../src/sync/bitcoin/electrum-client';
import { SyncDatabase } from '../../../src/sync/database';
import { RunningSync, coreModule, startSync } from '../../../src/sync/sync-app';
import { fixtureAccountKeySql } from '../support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { cli, cliJson, compose, fundedWallet, mine, send, waitFor } from './regtest-chain';

/**
 * The Bitcoin sync against a real regtest chain: Bitcoin Core and romanz/electrs from docker-compose.yml
 * (`npm run regtest:up`), and the Postgres database of SYNC_TEST_DATABASE_URL. The sync service talks to electrs only.
 * Covers the tip and the node height through electrs, fees, subscriptions, history and unspent outputs, previous
 * transactions, a broadcast through electrs, the gap limit, a reorg, and a reconnect after an electrs restart.
 * `bitcoin-cli` only plays the other side: the miner and the payers.
 */
const TEST_TIMEOUT_MS = 180_000;
jest.setTimeout(TEST_TIMEOUT_MS);

const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf };

describe('Bitcoin sync against regtest (bitcoind + electrs)', () => {
  let source: DataSource;
  let running: RunningSync;
  let minerAddress: string;
  const log = new MemoryLogger();
  const master = HDKey.fromMasterSeed(randomBytes(32), TEST_VERSIONS);
  const account = master.derive("m/84'/1'/0'");
  const body = `wpkh([${master.fingerprint.toString(16).padStart(8, '0')}/84h/1h/0h]${account.publicExtendedKey}/<0;1>/*)`;
  const key = (chain: number, index: number) => account.deriveChild(chain).deriveChild(index);
  const addressOf = (chain: number, index: number) =>
    btc.p2wpkh(key(chain, index).publicKey as Uint8Array, REGTEST_PARAMS).address as string;
  let descriptorId: string;

  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await source.query(sql, params))[0];

  beforeAll(async () => {
    source = await freshSchema();
    minerAddress = fundedWallet();
    const info = cliJson<{ checksum: string }>('getdescriptorinfo', body);
    // Our checksum agrees with Bitcoin Core's.
    expect(descriptorChecksum(body)).toBe(info.checksum);
    [{ id: descriptorId }] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key")
       VALUES ('BitcoinRegtest', $1, ${fixtureAccountKeySql('$1')}) RETURNING "id"`,
      [`${body}#${info.checksum}`],
    );
    running = await startSync(
      {
        ENVIRONMENT: 'loc',
        SYNC_DATABASE_URL: testDatabaseUrl(),
        SYNC_HEALTH_HOST: '127.0.0.1',
        SYNC_HEALTH_PORT: '0',
        SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
        // Electrum only: the sync service has no RPC access to bitcoind.
        SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://127.0.0.1:60401',
        SYNC_BITCOIN_TIP_INTERVAL_SECONDS: '1',
        SYNC_BITCOIN_ADDRESS_INTERVAL_SECONDS: '1',
        SYNC_BITCOIN_FEE_INTERVAL_SECONDS: '5',
      },
      {
        connect: (url, logger) => SyncDatabase.connect(url, logger),
        log,
        modules: [
          coreModule,
          bitcoinModule({
            connector: socketConnector,
            electrumOptions: {
              // A slow answer is waited for (A38): a timeout would quarantine an address or lose the node height.
              requestTimeoutMs: TEST_TIMEOUT_MS,
              pingIntervalMs: 5_000,
              minBackoffMs: 200,
              maxBackoffMs: 1_000,
            },
          }),
        ],
      },
    );
  });

  afterAll(async () => {
    await running?.stop();
    await source?.destroy();
  });

  const tip = () => one<{ height: number; hash: string; node_height: number | null }>(`SELECT * FROM "btc_chain_tip"`);

  /** Sends a raw transaction the way the sync service will (step 6): `blockchain.transaction.broadcast` at electrs. */
  async function broadcast(hex: string): Promise<string> {
    const socket = await socketConnector({ host: '127.0.0.1', port: 60401 }, TEST_TIMEOUT_MS);
    const client = new ElectrumClient(socket, TEST_TIMEOUT_MS);
    try {
      return await client.request<string>('blockchain.transaction.broadcast', [hex]);
    } finally {
      client.close();
    }
  }
  const nodeHeight = () => Number(cli('getblockcount'));
  const watched = (address: string) =>
    one<Record<string, unknown>>(`SELECT * FROM "btc_watched_address" WHERE "address" = $1`, [address]);
  const utxos = (address: string) =>
    source.query(`SELECT * FROM "btc_utxo" WHERE "address" = $1 ORDER BY "txid", "vout"`, [address]);

  it('follows the tip over Electrum, measures the node height through electrs, and reports health ok', async () => {
    const height = nodeHeight();
    const row = await waitFor('the tip', async () => {
      const current = await tip();
      return current?.height === height ? current : undefined;
    });
    expect(row.hash).toBe(cli('getblockhash', String(height)));
    // The node height comes from the confirmations of the tip's coinbase (verbose blockchain.transaction.get).
    expect(row.node_height).toBe(height);
    const block = await one<{ hash: string }>(`SELECT "hash" FROM "btc_block" WHERE "height" = $1`, [height]);
    expect(block.hash).toBe(row.hash);
    // blockchain.estimatefee: regtest has no estimates yet, so the row exists with what the node knows.
    await waitFor('fee estimates', () => one(`SELECT * FROM "btc_fee_estimate" WHERE "blockchain" = 'BitcoinRegtest'`));
    const health = await waitFor('health ok', async () => {
      const response = await fetch(`http://127.0.0.1:${running.port}/health`);
      const body = await response.json();
      return response.status === 200 && body.status === 'ok' ? body : undefined;
    });
    expect(health.checks).toEqual([
      { name: 'bitcoin.BitcoinRegtest.index', status: 'ok', indexHeight: height, nodeHeight: height, lagBlocks: 0 },
      // How many depends on how far the gap scan is by now.
      {
        name: 'bitcoin.BitcoinRegtest.subscriptions',
        status: 'ok',
        subscribed: expect.any(Number),
        total: expect.any(Number),
      },
    ]);
  });

  it('derives 20 receive and 20 change addresses and finishes the gap scan', async () => {
    const descriptor = await waitFor('the gap scan', async () => {
      const row = await one<{ scanned_at: Date | null; next_receive_index: number; next_change_index: number }>(
        `SELECT * FROM "btc_wallet_descriptor" WHERE "id" = $1`,
        [descriptorId],
      );
      return row.scanned_at ? row : undefined;
    });
    expect(descriptor).toMatchObject({ next_receive_index: 20, next_change_index: 20 });
    const count = await one<{ count: string }>(
      `SELECT count(*) FROM "btc_watched_address" WHERE "descriptor_id" = $1`,
      [descriptorId],
    );
    expect(Number(count.count)).toBe(40);
    expect(await watched(addressOf(0, 0))).toMatchObject({ chain: 0, derivation_index: 0, status: 'synced' });
    expect(await watched(addressOf(1, 19))).toMatchObject({ chain: 1, derivation_index: 19 });
  });

  let fundingTxid: string;

  it('sees a payment in the mempool, then confirmed, with its raw transaction for the PSBT', async () => {
    const address = addressOf(0, 0);
    fundingTxid = send(address, '1.5');
    const pending = await waitFor('the mempool payment', async () => {
      const rows = await utxos(address);
      return rows.length === 1 ? rows[0] : undefined;
    });
    expect(pending).toMatchObject({ txid: fundingTxid, value: '150000000', block_height: null, spent_by_txid: null });
    expect(await watched(address)).toMatchObject({ unconfirmed_balance: '150000000', confirmed_balance: '0' });
    const [blockHash] = mine(1, minerAddress);
    await waitFor('the confirmation', async () => (await utxos(address))[0]?.block_height === nodeHeight());
    expect(await watched(address)).toMatchObject({ unconfirmed_balance: '0', confirmed_balance: '150000000' });
    const tx = await one<Record<string, unknown>>(`SELECT * FROM "btc_transaction" WHERE "txid" = $1`, [fundingTxid]);
    expect(tx).toMatchObject({ status: 'confirmed', block_hash: blockHash, block_height: nodeHeight() });
    // The stored transaction (without witness) is the previous transaction the PSBT needs: it has the same txid.
    const decoded = cliJson<{ txid: string }>('decoderawtransaction', tx.raw_hex as string);
    expect(decoded.txid).toBe(fundingTxid);
    expect(
      await one(`SELECT "received", "sent" FROM "btc_address_transaction" WHERE "address" = $1`, [address]),
    ).toEqual({ received: '150000000', sent: '0' });
  });

  it('sends a spend through electrs: reserved in the mempool, gone once confirmed', async () => {
    const address = addressOf(0, 0);
    const spend = new btc.Transaction();
    spend.addInput({
      txid: fundingTxid,
      index: (await utxos(address))[0].vout,
      witnessUtxo: { script: btc.p2wpkh(key(0, 0).publicKey as Uint8Array, REGTEST_PARAMS).script, amount: 150000000n },
    });
    spend.addOutputAddress(minerAddress, 149_990_000n, REGTEST_PARAMS);
    spend.sign(key(0, 0).privateKey as Uint8Array);
    spend.finalize();
    const spendTxid = await broadcast(spend.hex);
    expect(spendTxid).toBe(spend.id);
    expect(cliJson<string[]>('getrawmempool')).toContain(spendTxid);
    await waitFor('the reserved output', async () => (await utxos(address))[0]?.spent_by_txid === spendTxid);
    expect(await watched(address)).toMatchObject({ unconfirmed_balance: '-150000000' });
    const spendRow = await one<{ fee: string }>(`SELECT "fee" FROM "btc_transaction" WHERE "txid" = $1`, [spendTxid]);
    expect(spendRow.fee).toBe('10000');
    mine(1, minerAddress);
    await waitFor('the spent output to go', async () => (await utxos(address)).length === 0);
    expect(await watched(address)).toMatchObject({ confirmed_balance: '0', unconfirmed_balance: '0' });
    expect(
      await one(`SELECT "received", "sent" FROM "btc_address_transaction" WHERE "address" = $1 AND "txid" = $2`, [
        address,
        spendTxid,
      ]),
    ).toEqual({ received: '0', sent: '150000000' });
  });

  it('extends the gap when an address near its end is used', async () => {
    send(addressOf(0, 19), '0.1');
    mine(1, minerAddress);
    await waitFor('40 receive addresses', async () => {
      const row = await one<{ next_receive_index: number; scanned_at: Date | null }>(
        `SELECT * FROM "btc_wallet_descriptor" WHERE "id" = $1`,
        [descriptorId],
      );
      return row.next_receive_index === 40 && row.scanned_at !== null;
    });
    expect(await watched(addressOf(0, 39))).toMatchObject({ status: 'synced', derivation_index: 39 });
  });

  it('rolls back a reorg and follows the new chain', async () => {
    const address = addressOf(0, 3);
    const txid = send(address, '0.2');
    const [oldBlock] = mine(1, minerAddress);
    await waitFor('the first confirmation', async () => (await utxos(address))[0]?.block_height === nodeHeight());
    const height = nodeHeight();

    cli('invalidateblock', oldBlock);
    // Another coinbase address, so the new block is not the invalidated one again.
    const [newBlock] = mine(2, cli('-rpcwallet=t', 'getnewaddress'));
    expect(newBlock).not.toBe(oldBlock);

    await waitFor('the new block at the old height', async () => {
      const block = await one<{ hash: string }>(`SELECT "hash" FROM "btc_block" WHERE "height" = $1`, [height]);
      return block?.hash === newBlock;
    });
    const tx = await waitFor('the transaction in the new block', async () => {
      const row = await one<{ block_hash: string | null }>(`SELECT * FROM "btc_transaction" WHERE "txid" = $1`, [txid]);
      return row.block_hash === newBlock ? row : undefined;
    });
    expect(tx).toMatchObject({ status: 'confirmed', block_height: height });
    expect(log.messages('warn')).toContain('reorg rolled back');
    // The tip row follows with the next tip run; the address job may have been first.
    await waitFor('the new tip', async () => (await tip()).height === height + 1);
  });

  it('reconnects after an electrs restart, subscribes again, and catches up by the status hashes', async () => {
    compose('stop', 'electrs');
    const address = addressOf(1, 2);
    const txid = send(address, '0.3');
    mine(1, minerAddress);
    compose('start', 'electrs');
    await waitFor('the payment made while electrs was down', async () => (await utxos(address))[0]?.txid === txid);
    expect(log.messages('warn')).toContain('Electrum connection lost');
    // Four connections (chain, addresses, probe, relayFee), each connected again; the payment needs only one of them, so
    // the others may follow later.
    for (const role of ['chain', 'addresses', 'probe', 'relayFee']) {
      const again = new RegExp(
        `wallet_sync_electrum_connects_total\\{blockchain="BitcoinRegtest",connection="${role}"\\} [2-9]`,
      );
      await waitFor(`the connection ${role} again`, async () => {
        const metrics = await fetch(`http://127.0.0.1:${running.port}/metrics`);
        return again.test(await metrics.text());
      });
    }
    expect(log.messages('info').filter((message) => message === 'Electrum connected').length).toBeGreaterThanOrEqual(8);
  });
});
