import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS } from '../../src/bitcoin/bitcoin-limits';
import { BitcoinReceiptService } from '../../src/bitcoin/receipt/bitcoin-receipt.service';
import { BitcoinReceiptStore } from '../../src/bitcoin/receipt/bitcoin-receipt.store';
import { BusinessReceiptService } from '../../src/business-receipts/business-receipt.service';
import { BusinessReceiptStore } from '../../src/business-receipts/business-receipt.store';
import type { WalletNetworks } from '../../src/config/wallet-networks';
import { DfxHistoryService } from '../../src/dfx-history/dfx-history.service';
import { DfxHistoryStore } from '../../src/dfx-history/dfx-history.store';
import type { HistoryEntryDetail } from '../../src/dfx-history/history-entry';
import { freshSchema } from '../sync/support/database';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { allFeaturesOn } from '../wallet-features.fixtures';
import { BUY, FIAT_DEPOSIT, FIAT_PAYOUT, PENDING, RECEIVE, SELL, SEND, SWAP } from './business-receipt.fixtures';
import { allNetworksOn, networksWith } from '../wallet-networks.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-00000000e0d1';
const OTHER = '00000000-0000-4000-8000-00000000e0d2';
const IMPORT = '00000000-0000-4000-8000-00000000a0e1';
const PRIVATE_KEY_WALLET = '00000000-0000-4000-8000-00000000a0e2';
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
      'TRUNCATE "wallet_history_entry", "price_point", "price_tick", "btc_address_transaction", "btc_transaction", ' +
        '"btc_watched_address", "btc_wallet_descriptor", "btc_address_owner", "btc_address_request", ' +
        '"encrypted_secret", "account_wallet" CASCADE',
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
      storedPrice: { price: 71_000, time: new Date('2026-11-30T11:03:00Z'), source: '1d' },
      storedFiatPrices: {},
      importId: null,
    });
    expect(await store.read(OTHER, BUY.id, 'chf')).toBeNull();
    expect(await store.read(ACCOUNT, 'd-NONE', 'chf')).toBeNull();
    expect((await store.read(ACCOUNT, BUY.id, 'usd'))?.storedPrice).toBeNull();
  });

  it('reads no price for an entry that is not valued', async () => {
    await storeEntry(source, ACCOUNT, PENDING);
    await price('1d', PENDING.time, 71_000);
    expect(await store.read(ACCOUNT, PENDING.id, 'chf')).toEqual({
      entry: PENDING,
      storedPrice: null,
      storedFiatPrices: {},
      importId: null,
    });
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

  /**
   * A wallet of section "Wallets" of `account` holding the fixed address `address` of the transaction `txid`: watched
   * (derived by `descriptorId` or by none), requested by the account at `requested`, and synced. Its id.
   */
  const fixedWallet = async (
    account: string,
    kind: 'private-key' | 'xpub' | 'address',
    address: string,
    txid: string,
    { descriptorId = null as string | null, requested = "now() - interval '1 hour'" } = {},
  ): Promise<string> => {
    const id = kind === 'private-key' ? PRIVATE_KEY_WALLET : null;
    if (id) {
      await source.query(
        `INSERT INTO "encrypted_secret" ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce",
           "ciphertext")
         VALUES ($1, $2, 'private-key', 1, 'A256GCM', $3, $4)`,
        [id, account, Buffer.alloc(12, 1), Buffer.alloc(32, 2)],
      );
    }
    const xpub = kind === 'xpub' ? `wpkh(xpub-test-${account})` : null;
    const [wallet] = await source.query(
      `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "encrypted_secret_id",
         "descriptor", "account_key")
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, 'Bitcoin', $1::uuid, $4, $4) RETURNING "id"`,
      [id, account, kind, xpub],
    );
    await source.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
       VALUES ($1, $2, 'Bitcoin', $3, 'wpkh')`,
      [wallet.id, account, address],
    );
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "status", "synced_at", "scripthash")
       VALUES ('Bitcoin', $1, $2, 'synced', now(), 'x')`,
      [address, descriptorId],
    );
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       VALUES ('Bitcoin', $1, $2, ${requested}, ${requested})`,
      [account, address],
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
    return wallet.id as string;
  };

  /** Whether the chain receipt of `txid` answers it for the wallet `importId` (null: the passkey wallet). */
  const chainReceiptAnswers = async (txid: string, importId: string | null) =>
    (await new BitcoinReceiptStore(source).read('Bitcoin', ACCOUNT, txid, null, importId)) !== null;

  it("finds the private-key wallet that holds a chain transaction's fixed address, as the chain receipt does", async () => {
    await storeEntry(source, ACCOUNT, RECEIVE);
    const txid = RECEIVE.chainTxIds[0].txId;
    const wallet = await fixedWallet(ACCOUNT, 'private-key', 'bc1qkey', txid);
    const rows = await store.read(ACCOUNT, RECEIVE.id, 'chf');
    expect(rows?.importId).toBe(wallet);
    // The chain receipt answers it for that wallet, never for the passkey wallet (that would be 404).
    expect(await chainReceiptAnswers(txid, wallet)).toBe(true);
    expect(await chainReceiptAnswers(txid, null)).toBe(false);
    // Another account has no wallet of it.
    await storeEntry(source, OTHER, RECEIVE);
    expect((await store.read(OTHER, RECEIVE.id, 'chf'))?.importId).toBeNull();
  });

  it("leaves a private-key wallet's address that an own descriptor derives to that descriptor's wallet", async () => {
    await storeEntry(source, ACCOUNT, RECEIVE);
    const txid = RECEIVE.chainTxIds[0].txId;
    // Derived only by a DFX Ultra descriptor of the account: an own descriptor, but no wallet of a chain receipt.
    const [ultra] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ('Bitcoin', $1, $2, ${fixtureAccountKeySql('$2')}) RETURNING "id"`,
      [ACCOUNT, 'wsh(test-ultra)'],
    );
    await fixedWallet(ACCOUNT, 'private-key', 'bc1qkey', txid, { descriptorId: ultra.id });
    expect((await store.read(ACCOUNT, RECEIVE.id, 'chf'))?.importId).toBeNull();
  });

  it.each(['xpub', 'address'] as const)(
    'finds the %s wallet that holds a chain transaction, also after its request expired',
    async (kind) => {
      await storeEntry(source, ACCOUNT, RECEIVE);
      const txid = RECEIVE.chainTxIds[0].txId;
      const long = `now() - interval '${REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS + 30} days'`;
      const wallet = await fixedWallet(ACCOUNT, kind, 'bc1qwatch', txid, { requested: long });
      // That wallet's receipt (its reference and coin scope), not the passkey wallet's, which no longer answers it.
      expect((await store.read(ACCOUNT, RECEIVE.id, 'chf'))?.importId).toBe(wallet);
      expect(await chainReceiptAnswers(txid, wallet)).toBe(true);
      expect(await chainReceiptAnswers(txid, null)).toBe(false);
      // A passkey descriptor's address in the same transaction makes it the passkey wallet's, as before.
      await holds(ACCOUNT, 'bc1qpasskey', txid, null);
      expect((await store.read(ACCOUNT, RECEIVE.id, 'chf'))?.importId).toBeNull();
    },
  );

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
      eurPrice: { price: 70_100, time: new Date('2026-11-30T11:02:00Z'), source: '1d' },
      fiatEurPrices: {},
    });
    expect(entries[1].eurPrice).toBeNull();
    expect(entries[2].eurPrice).toBeNull();
    expect(await store.completed(OTHER)).toHaveLength(1);
    // Without any amount in CHF no rate of CHF is read.
    await source.query(`DELETE FROM "wallet_history_entry" WHERE "wallet_account_id" = $1`, [OTHER]);
    await storeEntry(source, OTHER, SELL);
    expect(await store.completed(OTHER)).toEqual([{ entry: SELL, eurPrice: null, fiatEurPrices: {} }]);
  });

  it('takes a stored EUR current price at most 2 minutes from an entry before the series', async () => {
    await storeEntry(source, ACCOUNT, BUY);
    const tick = (time: string, value: number, currency = 'eur') =>
      source.query(
        `INSERT INTO "price_tick" ("asset", "currency", "time", "price", "synced_at") VALUES ('btc', $1, $2, $3, now())`,
        [currency, time, value],
      );
    await price('1d', '2026-11-30T11:00:30Z', 70_100, 'eur');
    // One second beyond the tolerance, and one of another currency: the series answers.
    await tick('2026-11-30T10:57:59Z', 69_900);
    await tick('2026-11-30T11:00:10Z', 99_999, 'chf');
    expect((await store.completed(ACCOUNT))[0].eurPrice).toEqual({
      price: 70_100,
      time: new Date('2026-11-30T11:00:30Z'),
      source: '1d',
    });
    // Exactly at the tolerance of 2 minutes still counts.
    await tick('2026-11-30T10:58:00Z', 70_200);
    expect((await store.completed(ACCOUNT))[0].eurPrice).toEqual({
      price: 70_200,
      time: new Date('2026-11-30T10:58:00Z'),
      source: 'tick',
    });
    await tick('2026-11-30T11:01:30Z', 70_300);
    expect((await store.completed(ACCOUNT))[0].eurPrice).toEqual({
      price: 70_300,
      time: new Date('2026-11-30T11:01:30Z'),
      source: 'tick',
    });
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
      allNetworksOn(),
    );
    const file = await service.receipt(ACCOUNT, BUY.id, { currency: 'eur', language: 'en' }, NOW);
    expect(file.fileName).toBe('receipt-d-B1-en.pdf');
    expect(Buffer.from(file.pdf.slice(0, 5)).toString()).toBe('%PDF-');
    const csv = await service.cointracking(ACCOUNT, undefined, NOW);
    expect(csv.fileName).toBe('cointracking-dfx-wallet-all-2026-12-08.csv');
    expect(csv.csv.split('\r\n')[1]).toContain(',95.34,');
  });

  // README.md, "Wallet networks": the switch of a production network takes no entry out of the history or its
  // documents; an entry of a test network that is off stays withheld. No surface reads how the account keeps its seed.
  it.each(['prf', 'password'])(
    'answers the entries of production networks that are off in list, detail, receipt and export (%s account)',
    async (protection) => {
      await source.query(`UPDATE "wallet_account" SET "seed_protection" = $2 WHERE "id" = $1`, [ACCOUNT, protection]);
      const reversed: HistoryEntryDetail = {
        ...SWAP,
        id: 'd-W2',
        time: '2026-11-27T08:00:00.000Z',
        legs: SWAP.legs.map((leg) => ({ ...leg, direction: leg.direction === 'in' ? 'out' : 'in' })),
        dfxReference: 'W2',
        fees: [{ kind: 'dfx', amount: '0.003', assetId: 'Ethereum:ETH' }],
        rates: [{ from: 'Ethereum:ETH', to: 'Bitcoin:BTC', rate: '0.0331', kind: 'exchange' }],
        chainTransactions: SWAP.chainTransactions.map((tx) => ({
          ...tx,
          direction: tx.direction === 'in' ? 'out' : 'in',
        })),
      };
      const test: HistoryEntryDetail = {
        ...RECEIVE,
        id: `c-BitcoinMutinynet-${'e5'.repeat(32)}`,
        time: '2026-11-27T20:00:00.000Z',
        legs: [{ assetId: 'BitcoinMutinynet:BTC', amount: '0.7', direction: 'in' }],
        chainTxIds: [{ networkId: 'BitcoinMutinynet', txId: 'e5'.repeat(32) }],
        chainTransactions: [],
      };
      for (const entry of [SWAP, test, reversed]) {
        await storeEntry(source, ACCOUNT, entry);
      }
      const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;
      const services = (networks: WalletNetworks) => ({
        history: new DfxHistoryService(new DfxHistoryStore(source), config, networks),
        documents: new BusinessReceiptService(
          store,
          new BitcoinReceiptService(config, new BitcoinReceiptStore(source)),
          allFeaturesOn(),
          allFamiliesOn(),
          networks,
        ),
      });
      const off = services(
        networksWith({ Bitcoin: false, Spark: false, Lightning: false, Ethereum: false, BitcoinMutinynet: false }),
      );
      const on = services(allNetworksOn());

      expect((await off.history.page(ACCOUNT, undefined, undefined)).entries.map((entry) => entry.id)).toEqual([
        SWAP.id,
        reversed.id,
      ]);
      expect((await on.history.page(ACCOUNT, undefined, undefined)).entries.map((entry) => entry.id)).toEqual([
        SWAP.id,
        test.id,
        reversed.id,
      ]);
      // Page by page: the withheld entry leaves its page empty, and the cursor goes on after it.
      const pages: string[][] = [];
      let cursor: string | undefined;
      do {
        const page = await off.history.page(ACCOUNT, '1', cursor);
        pages.push(page.entries.map((entry) => entry.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(pages).toEqual([[SWAP.id], [], [reversed.id]]);

      const query = { currency: 'eur', language: 'en' };
      for (const entry of [SWAP, reversed]) {
        expect(await off.history.entry(ACCOUNT, entry.id)).toEqual(entry);
        const file = await off.documents.receipt(ACCOUNT, entry.id, query, NOW);
        expect(Buffer.from(file.pdf.slice(0, 5)).toString()).toBe('%PDF-');
      }
      const refused = { status: 403, response: { code: 'WalletNetworkDisabled' } };
      await expect(off.history.entry(ACCOUNT, test.id)).rejects.toMatchObject(refused);
      await expect(off.documents.receipt(ACCOUNT, test.id, query, NOW)).rejects.toMatchObject(refused);

      const rows = (await off.documents.cointracking(ACCOUNT, undefined, NOW)).csv.trim().split('\r\n').slice(1);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatch(/^Trade,0\.30125,ETH,0\.01,BTC,0\.0001,BTC,DFX Wallet,,DFX W1,/);
      expect(rows[1]).toMatch(/^Trade,0\.01,BTC,0\.30125,ETH,0\.003,ETH,DFX Wallet,,DFX W2,/);
      expect((await on.documents.cointracking(ACCOUNT, undefined, NOW)).csv.trim().split('\r\n')).toHaveLength(4);
    },
  );

  it('renders the receipt of a bank payout from the fiat balance and exports it as a withdrawal', async () => {
    await storeEntry(source, ACCOUNT, FIAT_PAYOUT);
    await storeEntry(source, ACCOUNT, FIAT_DEPOSIT);
    expect(await store.read(ACCOUNT, FIAT_PAYOUT.id, 'chf')).toEqual({
      entry: FIAT_PAYOUT,
      storedPrice: null,
      storedFiatPrices: {},
      importId: null,
    });
    const config = { get: () => undefined } as unknown as ConfigService;
    const service = new BusinessReceiptService(
      store,
      new BitcoinReceiptService(config, new BitcoinReceiptStore(source)),
      allFeaturesOn(),
      allFamiliesOn(),
      allNetworksOn(),
    );
    const file = await service.receipt(ACCOUNT, FIAT_PAYOUT.id, { currency: 'chf', language: 'de' }, NOW);
    expect(file.fileName).toBe(`receipt-${FIAT_PAYOUT.id}-de.pdf`);
    expect(Buffer.from(file.pdf.slice(0, 5)).toString()).toBe('%PDF-');
    const csv = (await service.cointracking(ACCOUNT, 'withoutDfxExport', NOW)).csv.split('\r\n');
    expect(csv[1]).toMatch(/^Withdrawal,,,250,CHF,/);
    expect(csv[2]).toMatch(/^Deposit,80,EUR,/);
  });

  it('values a fiat entry in another currency with the stored rate of dfx.fiat-rates at its time', async () => {
    await storeEntry(source, ACCOUNT, FIAT_PAYOUT);
    // The value of one CHF in EUR, as dfx.fiat-rates writes it (asset `chf`), 3 minutes after the payout completed;
    // one of another series too far away, and one CHF in USD, which a EUR receipt does not read.
    const rate = (resolution: string, time: string, value: number, currency = 'eur') =>
      source.query(
        `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
         VALUES ('chf', $1, $2, $3, $4, now())`,
        [currency, resolution, time, value],
      );
    await rate('1d', '2026-12-02T09:03:00Z', 1.0625);
    await rate('1w', '2026-12-02T11:00:00Z', 2);
    await rate('1d', '2026-12-02T09:00:00Z', 1.2, 'usd');
    const stored = { price: 1.0625, time: new Date('2026-12-02T09:03:00Z'), source: '1d' };
    expect(await store.read(ACCOUNT, FIAT_PAYOUT.id, 'eur')).toEqual({
      entry: FIAT_PAYOUT,
      storedPrice: null,
      storedFiatPrices: { CHF: stored },
      importId: null,
    });
    // In its own currency nothing is read; a currency without a stored rate stays without one.
    expect((await store.read(ACCOUNT, FIAT_PAYOUT.id, 'chf'))?.storedFiatPrices).toEqual({});
    await source.query(`DELETE FROM "price_point" WHERE "asset" = 'chf' AND "currency" = 'usd'`);
    expect((await store.read(ACCOUNT, FIAT_PAYOUT.id, 'usd'))?.storedFiatPrices).toEqual({});
    const [exported] = await store.completed(ACCOUNT);
    expect(exported).toEqual({ entry: FIAT_PAYOUT, eurPrice: null, fiatEurPrices: { CHF: stored } });

    const config = { get: () => undefined } as unknown as ConfigService;
    const service = new BusinessReceiptService(
      store,
      new BitcoinReceiptService(config, new BitcoinReceiptStore(source)),
      allFeaturesOn(),
      allFamiliesOn(),
      allNetworksOn(),
    );
    const file = await service.receipt(ACCOUNT, FIAT_PAYOUT.id, { currency: 'eur', language: 'en' }, NOW);
    expect(Buffer.from(file.pdf.slice(0, 5)).toString()).toBe('%PDF-');
    const csv = (await service.cointracking(ACCOUNT, 'all', NOW)).csv.split('\r\n');
    // 250.00 CHF at 1.0625 EUR
    expect(csv[1]).toMatch(/^Withdrawal,,,250,CHF,.*,265\.63$/);
  });
});
