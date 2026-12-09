import { DataSource } from 'typeorm';
import { MAX_SPENDABLE_OUTPUTS_READ } from '../../src/bitcoin/bitcoin-limits';
import { BITCOIN_NETWORKS, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import * as coinSelection from '../../src/bitcoin/coin-selection';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { API_ROLE } from '../../src/database/database-roles';
import { isolatedConfig, txid, walletCodeAsync } from '../bitcoin-fixtures';
import {
  ACCOUNT,
  CHANGE,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  prepareDto,
  spendableUtxo,
} from '../bitcoin-service.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

// Finding wallet-api:bitcoin-prepare:global-spend-lock-unbounded-work of the security audit of 2026-12-03: a wallet
// address paid with thousands of outputs from large previous transactions made prepare re-run the selection once per
// output it left out, under the spend lock of the blockchain. The selection is now at most two passes over at most
// MAX_SPENDABLE_OUTPUTS_READ outputs, with the real service and store as role wallet_api.

const REGTEST = 'BitcoinRegtest';
const script = (address: string) => Buffer.from(decodeWalletAddress(BITCOIN_NETWORKS.BitcoinRegtest, address).script);

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('prepare under the spend lock (Postgres, role wallet_api)', () => {
  let owner: DataSource;
  let api: DataSource;
  let store: BitcoinSendStore;
  let service: BitcoinSendService;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    store = new BitcoinSendStore(api);
    service = new BitcoinSendService(isolatedConfig({ ENVIRONMENT: 'stg' }), store, { waitMs: 0, pollMs: 1 });
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'btc_utxo',
      'btc_transaction',
      'btc_address_request',
      'btc_watched_address',
      'btc_chain_tip',
      'wallet_account',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
    await owner.query(`INSERT INTO "btc_chain_tip" VALUES ($1, 105, 'h', 105, now())`, [REGTEST]);
    // The account asked for both addresses first, so they are its own, and the sync service synced them since.
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "synced_at")
       VALUES ($1, $2, $4, 'synced', now()), ($1, $3, $4, 'synced', now())`,
      [REGTEST, RECEIVE, CHANGE, ACCOUNT],
    );
    await owner.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       SELECT $1, $2, a, now() - interval '1 minute', now() - interval '1 minute' FROM unnest($3::text[]) AS a`,
      [REGTEST, ACCOUNT, [RECEIVE, CHANGE]],
    );
    await owner.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id")
       SELECT $1, a, $2 FROM unnest($3::text[]) AS a`,
      [REGTEST, ACCOUNT, [RECEIVE, CHANGE]],
    );
  });

  // Ownership survives the expiry of the watch row: after the sync service stopped watching the addresses, another
  // account asked for them first and its watch rows name it, but the addresses stay the owner's.
  it('lets only the owner prepare from an address whose watch row another account added after its expiry', async () => {
    const other = '00000000-0000-4000-8000-0000000000c9';
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [other]);
    await owner.query(`UPDATE "btc_watched_address" SET "wallet_account_id" = $1`, [other]);
    await owner.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       SELECT $1, $2, a, now() - interval '1 minute', now() - interval '1 minute' FROM unnest($3::text[]) AS a`,
      [REGTEST, other, [RECEIVE, CHANGE]],
    );
    const utxo = spendableUtxo(100_000, '4');
    await storeOutputs(Buffer.from(PREVIOUS_TRANSACTIONS.get(utxo.txid) as string, 'hex'), utxo.value, 1);
    expect(await walletCodeAsync(() => service.prepare(other, REGTEST, prepareDto({ amount: '50000' })))).toEqual({
      status: 409,
      code: 'AccountSyncPending',
    });
    await expect(service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '50000' }))).resolves.toMatchObject({
      amount: 50_000,
    });
  });

  /** Stores a previous transaction and `count` of its outputs, from `first` on, as unspent outputs of RECEIVE. */
  async function storeOutputs(raw: Buffer, value: number, count: number, first = 0): Promise<string> {
    const id = txidFromSerialization(raw);
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at")
       VALUES ($1, $2, $3, 1, 'confirmed', now())`,
      [REGTEST, id, raw.toString('hex')],
    );
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
       SELECT $1, $2, g, $3, $4, $5, 100, now() FROM generate_series($6::int, $6::int + $7::int - 1) g`,
      [REGTEST, id, RECEIVE, value, script(RECEIVE).toString('hex'), first, count],
    );
    return id;
  }

  /** A previous transaction of 3,000 outputs of 10,000 sats to RECEIVE: 93 kB, as in the audit. */
  function largeTransaction(byte: string): Buffer {
    return serializeWithoutWitness(
      [{ txid: txid(byte), vout: 0 }],
      Array.from({ length: 3_000 }, () => ({ value: 10_000, script: script(RECEIVE) })),
      FINAL_SEQUENCE,
    );
  }

  it('selects at most twice over a bounded read when thousands of outputs come from large transactions', async () => {
    const raws = ['1', '2'].map(largeTransaction);
    expect(raws[0].length).toBeGreaterThan(90_000);
    for (const raw of raws) {
      await storeOutputs(raw, 10_000, 3_000);
    }
    const selections = jest.spyOn(coinSelection, 'selectCoins');
    const reads: number[] = [];
    const original = SpendTransaction.prototype.spendableOutputs;
    const spy = jest.spyOn(SpendTransaction.prototype, 'spendableOutputs').mockImplementation(async function (
      this: SpendTransaction,
      ...args
    ) {
      const outputs = await original.apply(this, args);
      reads.push(outputs.length);
      return outputs;
    });
    try {
      let started = Date.now();
      // 1,000,000 sats need 101 inputs; 6 previous transactions of 93 kB fit the bound.
      expect(await walletCodeAsync(() => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '1000000' })))).toEqual(
        { status: 422, code: 'PsbtTooLarge' },
      );
      const refusedMs = Date.now() - started;
      // Leaving out the largest previous transactions (one walk), then lightest first: two selections.
      expect(selections).toHaveBeenCalledTimes(2);
      expect(reads).toEqual([MAX_SPENDABLE_OUTPUTS_READ]);

      started = Date.now();
      const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '50000' }));
      const preparedMs = Date.now() - started;
      expect(prepared).toMatchObject({ amount: 50_000, oversizedUtxos: 0 });
      expect(prepared.inputs).toHaveLength(6);
      expect(selections).toHaveBeenCalledTimes(3);

      // Before the fix the refused prepare ran 5,900 selections (one per output left out) and took over 10 seconds.
      expect(refusedMs).toBeLessThan(2_000);
      expect(preparedMs).toBeLessThan(2_000);
    } finally {
      spy.mockRestore();
      selections.mockRestore();
    }
  });

  it('selects as before for a wallet whose previous transactions fit', async () => {
    const utxos = [100_000, 50_000, 20_000].map((value, index) => spendableUtxo(value, String(index + 4)));
    for (const utxo of utxos) {
      await storeOutputs(Buffer.from(PREVIOUS_TRANSACTIONS.get(utxo.txid) as string, 'hex'), utxo.value, 1);
    }
    const selectable = utxos.map((utxo) => ({
      txid: utxo.txid,
      vout: 0,
      value: utxo.value,
      address: RECEIVE,
      confirmed: true,
    }));
    for (const amount of ['120000', 'max'] as const) {
      const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount }));
      const before = coinSelection.selectCoins({
        utxos: selectable,
        amount: amount === 'max' ? 'max' : Number(amount),
        feeRate: 2,
        destinationScriptLength: 22,
        destinationDust: 294,
      });
      expect(prepared).toMatchObject({
        amount: before.amount,
        fee: before.fee,
        change: before.change,
        totalInput: before.totalInput,
        vsize: before.vsize,
        oversizedUtxos: 0,
        inputs: before.inputs.map(({ txid: id, vout, value, address }) => ({ txid: id, vout, value, address })),
      });
      await owner.query('DELETE FROM "bitcoin_prepared_payment"');
    }
  });
});
