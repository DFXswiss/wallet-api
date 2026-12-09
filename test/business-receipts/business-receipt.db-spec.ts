import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { BitcoinReceiptService } from '../../src/bitcoin/receipt/bitcoin-receipt.service';
import { BitcoinReceiptStore } from '../../src/bitcoin/receipt/bitcoin-receipt.store';
import { BusinessReceiptService } from '../../src/business-receipts/business-receipt.service';
import { BusinessReceiptStore } from '../../src/business-receipts/business-receipt.store';
import type { HistoryEntryDetail } from '../../src/dfx-history/history-entry';
import { freshSchema } from '../sync/support/database';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { allFeaturesOn } from '../wallet-features.fixtures';
import { BUY, PENDING, RECEIVE, SELL, SEND } from './business-receipt.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-00000000e0d1';
const OTHER = '00000000-0000-4000-8000-00000000e0d2';
const IMPORT = '00000000-0000-4000-8000-00000000a0e1';
const NOW = Date.parse('2026-12-08T10:00:00Z');

/** Stores an entry as the sync service does: the list view in `entry`, the rest in `detail`. */
async function storeEntry(source: DataSource, account: string, value: HistoryEntryDetail): Promise<void> {
  const { id, kind, state, time, legs, fiatLegs, chainTxIds, dfxReference, ...detail } = value;
  await source.query(
    `INSERT INTO "wallet_history_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail", "dfx_uid")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      account,
      id,
      kind,
      state,
      time,
      JSON.stringify({ id, kind, state, time, legs, fiatLegs, chainTxIds, dfxReference }),
      JSON.stringify(detail),
      dfxReference,
    ],
  );
}

describe('the business receipts from the database', () => {
  let source: DataSource;
  let store: BusinessReceiptStore;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
  });

  afterAll(() => source.destroy());

  beforeEach(async () => {
    await source.query(
      'TRUNCATE "wallet_history_entry", "price_point", "btc_address_transaction", "btc_transaction", ' +
        '"btc_watched_address", "btc_wallet_descriptor", "btc_address_owner", "encrypted_secret" CASCADE',
    );
    store = new BusinessReceiptStore(source);
  });

  const price = (resolution: string, time: string, value: number, currency = 'chf') =>
    source.query(
      `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
       VALUES ('btc', $1, $2, $3, $4, now())`,
      [currency, resolution, time, value],
    );

  /** A descriptor of the account (the passkey wallet, or the imported seed `importId`) holding `address`. */
  const holds = async (account: string, address: string, txid: string, importId: string | null, script = 'wpkh') => {
    if (importId) {
      await source.query(
        `INSERT INTO "encrypted_secret" ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce",
           "ciphertext")
         VALUES ($1, $2, 'imported-seed', 1, 'A256GCM', $3, $4) ON CONFLICT DO NOTHING`,
        [importId, account, Buffer.alloc(12, 1), Buffer.alloc(32, 2)],
      );
    }
    const text = `${script}(test-${account}-${importId ?? 'passkey'}-${address})`;
    const [descriptor] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key",
         "encrypted_secret_id")
       VALUES ('Bitcoin', $1, $2, ${fixtureAccountKeySql('$2')}, $3) RETURNING "id"`,
      [account, text, importId],
    );
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "status", "synced_at", "scripthash")
       VALUES ('Bitcoin', $1, $2, 'synced', now(), 'x')`,
      [address, descriptor.id],
    );
    await source.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_hash", "block_time", "fee",
         "vsize", "status", "synced_at")
       VALUES ('Bitcoin', $1, '00', 870000, $2, now(), 1000, 141, 'confirmed', now()) ON CONFLICT DO NOTHING`,
      [txid, 'cd'.repeat(32)],
    );
    await source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time")
       VALUES ('Bitcoin', $1, $2, 500000, 0, NULL, NULL)`,
      [address, txid],
    );
  };

  it('reads an entry of the account with the stored price at the time it was completed', async () => {
    await storeEntry(source, ACCOUNT, BUY);
    await price('1d', '2026-11-30T11:03:00Z', 71_000);
    await price('1d', '2026-11-30T10:40:00Z', 70_000);
    await price('1d', '2026-11-30T11:01:00Z', 72_500, 'eur');
    const rows = await store.read(ACCOUNT, BUY.id, 'chf');
    expect(rows).toEqual({
      entry: BUY,
      storedPrice: { price: 71_000, time: new Date('2026-11-30T11:03:00Z'), resolution: '1d' },
      importId: null,
    });
    expect(await store.read(OTHER, BUY.id, 'chf')).toBeNull();
    expect(await store.read(ACCOUNT, 'd-NONE', 'chf')).toBeNull();
    expect((await store.read(ACCOUNT, BUY.id, 'usd'))?.storedPrice).toBeNull();
  });

  it('reads no price for an entry that is not valued', async () => {
    await storeEntry(source, ACCOUNT, PENDING);
    await price('1d', PENDING.time, 71_000);
    expect(await store.read(ACCOUNT, PENDING.id, 'chf')).toEqual({ entry: PENDING, storedPrice: null, importId: null });
  });

  it('finds the wallet of the account that holds a chain transaction: the passkey wallet first, else the import', async () => {
    await storeEntry(source, ACCOUNT, RECEIVE);
    await storeEntry(source, ACCOUNT, SEND);
    const receiveTx = RECEIVE.chainTxIds[0].txId;
    const sendTx = SEND.chainTxIds[0].txId;
    // Not held by any descriptor of the account (only another account's): the passkey wallet.
    await holds(OTHER, 'bc1qother', receiveTx, null);
    expect((await store.read(ACCOUNT, RECEIVE.id, 'chf'))?.importId).toBeNull();
    await holds(ACCOUNT, 'bc1qimport', receiveTx, IMPORT);
    expect((await store.read(ACCOUNT, RECEIVE.id, 'chf'))?.importId).toBe(IMPORT);
    // A DFX Ultra descriptor of the account is no wallet of a chain receipt: the imported seed stays the wallet.
    await holds(ACCOUNT, 'bc1qultra', receiveTx, null, 'wsh');
    expect((await store.read(ACCOUNT, RECEIVE.id, 'chf'))?.importId).toBe(IMPORT);
    // Neither is a passkey descriptor's address that another account owns.
    await holds(ACCOUNT, 'bc1qowned', receiveTx, null);
    await source.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ('Bitcoin', $1, $2)`,
      ['bc1qowned', OTHER],
    );
    expect((await store.read(ACCOUNT, RECEIVE.id, 'chf'))?.importId).toBe(IMPORT);
    await holds(ACCOUNT, 'bc1qpasskey', receiveTx, null);
    expect((await store.read(ACCOUNT, RECEIVE.id, 'chf'))?.importId).toBeNull();
    await holds(ACCOUNT, 'bc1qimport2', sendTx, IMPORT);
    expect((await store.read(ACCOUNT, SEND.id, 'chf'))?.importId).toBe(IMPORT);
    const empty = { ...RECEIVE, id: 'c-Bitcoin-empty', chainTxIds: [] };
    await storeEntry(source, ACCOUNT, empty);
    expect((await store.read(ACCOUNT, empty.id, 'chf'))?.importId).toBeNull();
  });

  it('lists the completed entries of the account newest first, each with the stored EUR price at its time', async () => {
    for (const entry of [BUY, SELL, PENDING, RECEIVE]) {
      await storeEntry(source, ACCOUNT, entry);
    }
    await storeEntry(source, OTHER, { ...BUY, id: 'd-B9' });
    // BUY: a 1d point 2 minutes off wins over a 1w point 1 minute off (the finer series first).
    await price('1d', '2026-11-30T11:02:00Z', 70_100, 'eur');
    await price('1w', '2026-11-30T11:01:00Z', 70_200, 'eur');
    await price('1d', '2026-11-30T11:00:30Z', 99_999, 'chf');
    // SELL: only a point too far for its series.
    await price('1d', '2026-11-29T10:00:00Z', 69_000, 'eur');
    const entries = await store.completed(ACCOUNT);
    expect(entries.map(({ entry }) => entry.id)).toEqual([BUY.id, SELL.id, RECEIVE.id]);
    expect(entries[0]).toEqual({
      entry: BUY,
      eurPrice: { price: 70_100, time: new Date('2026-11-30T11:02:00Z'), resolution: '1d' },
    });
    expect(entries[1].eurPrice).toBeNull();
    expect(entries[2].eurPrice).toBeNull();
    expect(await store.completed(OTHER)).toHaveLength(1);
  });

  it('renders the receipt and the export of an account from its rows', async () => {
    await storeEntry(source, ACCOUNT, BUY);
    await price('1d', '2026-11-30T11:02:00Z', 70_100, 'eur');
    const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;
    const service = new BusinessReceiptService(
      store,
      new BitcoinReceiptService(config, new BitcoinReceiptStore(source)),
      allFeaturesOn(),
      allFamiliesOn(),
    );
    const file = await service.receipt(ACCOUNT, BUY.id, { currency: 'eur', language: 'en' }, NOW);
    expect(file.fileName).toBe('receipt-d-B1-en.pdf');
    expect(Buffer.from(file.pdf.slice(0, 5)).toString()).toBe('%PDF-');
    const csv = await service.cointracking(ACCOUNT, undefined, NOW);
    expect(csv.fileName).toBe('cointracking-dfx-wallet-all-2026-12-08.csv');
    expect(csv.csv.split('\r\n')[1]).toContain(',95.34,');
  });
});
