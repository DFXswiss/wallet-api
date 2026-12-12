import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { MAINNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { BitcoinReceiptService } from '../../src/bitcoin/receipt/bitcoin-receipt.service';
import { BitcoinReceiptStore } from '../../src/bitcoin/receipt/bitcoin-receipt.store';
import { buildChainReceipt } from '../../src/bitcoin/receipt/chain-receipt';
import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS } from '../../src/bitcoin/bitcoin-limits';
import { renderReceiptPdf } from '../../src/receipts/receipt-pdf';
import { PRICE_TOLERANCE_SECONDS, selectStoredPrice } from '../../src/receipts/receipt-price.store';
import { walletCodeAsync } from '../bitcoin-fixtures';
import { freshSchema } from '../sync/support/database';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
import {
  BLOCK_TIME,
  EXTERNAL,
  INCOMING_RAW,
  OUTGOING_RAW,
  OWN_CHANGE,
  OWN_RECEIVE,
  SELF_RAW,
} from './receipt.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-00000000e0a1';
const OTHER = '00000000-0000-4000-8000-00000000e0a2';
const NOW = Date.parse('2026-12-07T10:00:00Z');
const txid = (index: number) => index.toString(16).padStart(64, '0');
const T1 = txid(0xe1);
const IMPORT = '00000000-0000-4000-8000-00000000a0c1';
const OTHER_IMPORT = '00000000-0000-4000-8000-00000000a0c2';
const PRIVATE_KEY_WALLET = '00000000-0000-4000-8000-00000000a0c3';

describe('the receipt of a chain transaction from the database', () => {
  let source: DataSource;
  let environment: string;
  let store: BitcoinReceiptStore;
  let service: BitcoinReceiptService;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
  });

  afterAll(() => source.destroy());

  beforeEach(async () => {
    await source.query(
      'TRUNCATE "btc_address_transaction", "btc_transaction", "btc_watched_address", "btc_wallet_descriptor", ' +
        '"btc_chain_tip", "price_point", "price_tick", "btc_address_request", "btc_address_owner", "encrypted_secret", ' +
        '"account_wallet" CASCADE',
    );
    environment = 'loc';
    store = new BitcoinReceiptStore(source);
    service = new BitcoinReceiptService(
      { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) } as unknown as ConfigService,
      store,
    );
    await source.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ('Bitcoin', 870005, $1, 870005, now()), ('BitcoinRegtest', 105, $1, 105, now())`,
      ['ab'.repeat(32)],
    );
  });

  /** A descriptor of `account` on `blockchain`, of the passkey wallet or of the imported seed `importId`; its id. */
  const descriptor = async (
    account: string,
    blockchain = 'Bitcoin',
    importId: string | null = null,
    text = `wpkh(test-${account}-${blockchain}-${importId ?? 'passkey'})`,
  ): Promise<string> => {
    const [row] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key",
         "encrypted_secret_id")
       VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}, $4) RETURNING "id"`,
      [blockchain, account, text, importId],
    );
    return row.id;
  };

  /** An imported seed of `account` (M-03 part B): its encrypted secret row, as the device stored it. */
  const importSeed = (account: string, id: string) =>
    source.query(
      `INSERT INTO "encrypted_secret" ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce",
         "ciphertext")
       VALUES ($1, $2, 'imported-seed', 1, 'A256GCM', $3, $4)`,
      [id, account, Buffer.alloc(12, 1), Buffer.alloc(32, 2)],
    );

  /** A synced watched address, derived by `descriptorId` or requested by nobody yet. */
  const watched = (address: string, descriptorId: string | null = null, blockchain = 'Bitcoin', synced = 'now()') =>
    source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "status", "synced_at", "scripthash")
       VALUES ($1, $2, $3, 'synced', ${synced}, 'x')`,
      [blockchain, address, descriptorId],
    );

  const request = (account: string, address: string, first = "now() - interval '1 hour'", last = 'now()') =>
    source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       VALUES ('Bitcoin', $1, $2, ${first}, ${last})`,
      [account, address],
    );

  const transaction = (
    id: string,
    raw: string,
    status: 'mempool' | 'confirmed' | 'dropped' = 'confirmed',
    blockchain = 'Bitcoin',
    blockTime: Date | null = BLOCK_TIME,
  ) =>
    source.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_hash", "block_time", "fee",
         "vsize", "status", "synced_at")
       VALUES ($1, $2, $3, $4, $5, $6, 1000, 141, $7, now())`,
      [
        blockchain,
        id,
        raw,
        status === 'confirmed' ? 870_000 : null,
        status === 'confirmed' ? 'cd'.repeat(32) : null,
        status === 'confirmed' ? blockTime : null,
        status,
      ],
    );

  const moved = (address: string, id: string, received: number, sent: number, blockchain = 'Bitcoin') =>
    source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time")
       VALUES ($1, $2, $3, $4, $5, NULL, NULL)`,
      [blockchain, address, id, received, sent],
    );

  const price = (resolution: string, time: Date, value: number, currency = 'chf') =>
    source.query(
      `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
       VALUES ('btc', $1, $2, $3, $4, now())`,
      [currency, resolution, time, value],
    );

  const tick = (time: Date, value: number, currency = 'chf') =>
    source.query(
      `INSERT INTO "price_tick" ("asset", "currency", "time", "price", "synced_at") VALUES ('btc', $1, $2, $3, now())`,
      [currency, time, value],
    );

  const at = (offsetSeconds: number) => new Date(BLOCK_TIME.getTime() + offsetSeconds * 1000);

  /** The outgoing sample: OWN_RECEIVE (of the account's descriptor) pays EXTERNAL and OWN_CHANGE. */
  const outgoing = async (account = ACCOUNT) => {
    const id = await descriptor(account);
    await watched(OWN_RECEIVE, id);
    await watched(OWN_CHANGE, id);
    await transaction(T1, OUTGOING_RAW);
    await moved(OWN_RECEIVE, T1, 0, 150_000);
    await moved(OWN_CHANGE, T1, 29_000, 0);
  };

  const receipt = (query: Record<string, unknown> = {}, blockchain = 'Bitcoin', account = ACCOUNT) =>
    service.receipt(account, blockchain, { txid: T1, currency: 'chf', language: 'en', ...query }, NOW);

  it('reads the transaction of the account descriptor, its part in it, the tip, and the price at the block time', async () => {
    await outgoing();
    await price('1d', at(-3 * 3600), 70_000); // outside the 10 minutes of 1d
    await price('1w', at(-1800), 72_000.5); // within the hour of 1w: the finest series that has one
    await price('all', at(-60), 71_000); // nearer, but of a coarser series
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toEqual({
      transaction: {
        rawHex: OUTGOING_RAW,
        blockHeight: 870_000,
        blockHash: 'cd'.repeat(32),
        blockTime: BLOCK_TIME,
        fee: 1000,
        status: 'confirmed',
      },
      addresses: [
        { address: OWN_RECEIVE, received: 0, sent: 150_000 },
        { address: OWN_CHANGE, received: 29_000, sent: 0 },
      ].sort((a, b) => (a.address < b.address ? -1 : 1)),
      tipHeight: 870_005,
      prices: { stored: true, price: { price: 72_000.5, time: at(-1800), source: '1w' } },
    });
  });

  it('answers the PDF that the document of these rows renders to, with a file name of the transaction', async () => {
    await outgoing();
    await price('1w', at(-1800), 72_000.5);
    const file = await receipt({ language: 'de' });
    const rows = await store.read('Bitcoin', ACCOUNT, T1, 'chf', null);
    const expected = await renderReceiptPdf(
      buildChainReceipt({
        blockchain: 'Bitcoin',
        params: MAINNET_PARAMS,
        testNetwork: false,
        walletAccountId: ACCOUNT,
        importId: null,
        txid: T1,
        transaction: rows!.transaction,
        addresses: rows!.addresses,
        tipHeight: 870_005,
        currency: 'chf',
        price: rows!.prices!.price,
        issuedAt: new Date(NOW),
      }),
      'de',
    );
    expect(file.fileName).toBe(`transaction-receipt-Bitcoin-${T1.slice(0, 16)}-de.pdf`);
    expect(file.language).toBe('de');
    expect(Buffer.from(file.pdf).equals(Buffer.from(expected.pdf))).toBe(true);
  });

  it('accepts the transaction id in upper case', async () => {
    await outgoing();
    await price('1w', at(0), 72_000.5);
    await expect(receipt({ txid: T1.toUpperCase() })).resolves.toMatchObject({
      fileName: `transaction-receipt-Bitcoin-${T1.slice(0, 16)}-en.pdf`,
    });
  });

  it('reads no price farther from the block time than one step of its series', async () => {
    await outgoing();
    await price('1d', at(PRICE_TOLERANCE_SECONDS['1d'] + 1), 1);
    await price('1w', at(-PRICE_TOLERANCE_SECONDS['1w'] - 1), 2);
    await price('all', at(PRICE_TOLERANCE_SECONDS.all + 1), 3);
    await price('1y', at(0), 4, 'eur');
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      prices: { stored: true, price: null },
    });
    await price('1m', at(PRICE_TOLERANCE_SECONDS['1m']), 5);
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      prices: { stored: true, price: { price: 5, source: '1m' } },
    });
  });

  it('reads the nearest point of each series, the earlier one of two as near', async () => {
    await outgoing();
    await price('1w', at(-1800), 1);
    await price('1w', at(900), 2);
    await price('1w', at(-600), 3); // as near as the next one, and earlier
    await price('1w', at(600), 4);
    await price('1w', at(2400), 5);
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      prices: { stored: true, price: { price: 3, time: at(-600), source: '1w' } },
    });
    await price('1w', at(300), 6); // nearer than both
    await price('1m', at(0), 7); // a coarser series, nearer still: the finest series that has one wins
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      prices: { stored: true, price: { price: 6, time: at(300), source: '1w' } },
    });
  });

  it('reads a stored current price first, within its tolerance, and the series beyond it', async () => {
    await outgoing();
    await price('1d', at(0), 1);
    await tick(at(-PRICE_TOLERANCE_SECONDS.tick - 1), 2);
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      prices: { stored: true, price: { price: 1, source: '1d' } },
    });
    // Exactly at the tolerance still counts.
    await tick(at(PRICE_TOLERANCE_SECONDS.tick), 3);
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      prices: { stored: true, price: { price: 3, time: at(PRICE_TOLERANCE_SECONDS.tick), source: 'tick' } },
    });
    await tick(at(30), 4);
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      prices: { stored: true, price: { price: 4, time: at(30), source: 'tick' } },
    });
  });

  it('does not count stored current prices alone as synced prices of the currency', async () => {
    await outgoing();
    await tick(at(10), 5);
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      prices: { stored: false, price: null },
    });
    await price('all', at(-86_400 * 3), 1);
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      prices: { stored: true, price: { price: 5, source: 'tick' } },
    });
  });

  it('prefers the finest series with a point within its tolerance over a nearer point of a coarser one', () => {
    expect(
      selectStoredPrice([
        { source: '1y', time: at(0), price: 1, distance: PRICE_TOLERANCE_SECONDS['1y'] },
        { source: 'all', time: at(0), price: 2, distance: 0 },
      ]),
    ).toEqual({ price: 1, time: at(0), source: '1y' });
    expect(
      selectStoredPrice([
        { source: '1d', time: at(0), price: 1, distance: 0 },
        { source: 'tick', time: at(0), price: 2, distance: PRICE_TOLERANCE_SECONDS.tick },
      ]),
    ).toEqual({ price: 2, time: at(0), source: 'tick' });
    expect(selectStoredPrice([{ source: 'other', time: at(0), price: 1, distance: 0 }])).toBeNull();
  });

  it('answers 503 PricesNotSynced on Bitcoin while no price series of the currency is stored, ticks or not', async () => {
    await outgoing();
    await price('1w', at(0), 1, 'usd');
    await tick(at(0), 2);
    await expect(walletCodeAsync(() => receipt())).resolves.toEqual({ status: 503, code: 'PricesNotSynced' });
    await expect(receipt({ currency: 'usd' })).resolves.toMatchObject({ language: 'en' });
  });

  it('reads no price on a test network', async () => {
    const id = await descriptor(ACCOUNT, 'BitcoinRegtest');
    await watched(OWN_RECEIVE, id, 'BitcoinRegtest');
    await transaction(T1, INCOMING_RAW, 'confirmed', 'BitcoinRegtest');
    await moved(OWN_RECEIVE, T1, 150_000, 0, 'BitcoinRegtest');
    await expect(store.read('BitcoinRegtest', ACCOUNT, T1, null, null)).resolves.toMatchObject({
      prices: null,
      tipHeight: 105,
    });
    await expect(receipt({}, 'BitcoinRegtest')).resolves.toMatchObject({
      fileName: `transaction-receipt-BitcoinRegtest-${T1.slice(0, 16)}-en.pdf`,
    });
  });

  it('answers a pending transaction with a receipt and needs no price for it, also while none is stored', async () => {
    const id = await descriptor(ACCOUNT);
    await watched(OWN_RECEIVE, id);
    await transaction(T1, INCOMING_RAW, 'mempool');
    await moved(OWN_RECEIVE, T1, 150_000, 0);
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({
      transaction: { blockHeight: null, status: 'mempool' },
      prices: null,
    });
    await expect(receipt()).resolves.toMatchObject({ language: 'en' });
  });

  it('needs no price for a confirmed transaction without a block time', async () => {
    const id = await descriptor(ACCOUNT);
    await watched(OWN_RECEIVE, id);
    await transaction(T1, INCOMING_RAW, 'confirmed', 'Bitcoin', null);
    await moved(OWN_RECEIVE, T1, 150_000, 0);
    await expect(store.read('Bitcoin', ACCOUNT, T1, 'chf', null)).resolves.toMatchObject({ prices: null });
    await expect(receipt()).resolves.toMatchObject({ language: 'en' });
  });

  it('reads a transaction whose fee is not known, while no tip is stored', async () => {
    await outgoing();
    await source.query(`UPDATE "btc_transaction" SET "fee" = NULL`);
    await source.query(`DELETE FROM "btc_chain_tip"`);
    await expect(store.read('Bitcoin', ACCOUNT, T1, null, null)).resolves.toMatchObject({
      transaction: { fee: null },
      tipHeight: null,
      prices: null,
    });
  });

  it('answers 409 TransactionDropped for a transaction that left the mempool without a block', async () => {
    const id = await descriptor(ACCOUNT);
    await watched(OWN_RECEIVE, id);
    await transaction(T1, INCOMING_RAW, 'dropped');
    await moved(OWN_RECEIVE, T1, 150_000, 0);
    await price('1w', at(0), 1);
    await expect(walletCodeAsync(() => receipt())).resolves.toEqual({ status: 409, code: 'TransactionDropped' });
  });

  it('answers a transaction of an address the account asked for and the sync service synced since', async () => {
    await watched(OWN_RECEIVE);
    await request(ACCOUNT, OWN_RECEIVE);
    await transaction(T1, INCOMING_RAW);
    await moved(OWN_RECEIVE, T1, 150_000, 0);
    await expect(store.read('Bitcoin', ACCOUNT, T1, null, null)).resolves.toMatchObject({
      addresses: [{ address: OWN_RECEIVE, received: 150_000, sent: 0 }],
      tipHeight: 870_005,
    });
  });

  describe('answers 404 TransactionNotFound, the same for each, for a transaction that is not the account’s', () => {
    const notFound = async (account = ACCOUNT) => {
      await expect(store.read('Bitcoin', account, T1, 'chf', null)).resolves.toBeNull();
      await price('1w', at(0), 1);
      await expect(walletCodeAsync(() => receipt({}, 'Bitcoin', account))).resolves.toEqual({
        status: 404,
        code: 'TransactionNotFound',
      });
    };

    it('an unknown transaction', async () => {
      await outgoing();
      await expect(walletCodeAsync(() => receipt({ txid: txid(0xe2) }))).resolves.toEqual({
        status: 404,
        code: 'TransactionNotFound',
      });
    });

    it("a transaction of another account's descriptor", async () => {
      await outgoing(OTHER);
      await notFound();
    });

    it('a transaction of an address another account asked for', async () => {
      await watched(OWN_RECEIVE);
      await request(OTHER, OWN_RECEIVE);
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await notFound();
    });

    it('a transaction of an address the account asked for that another account owns', async () => {
      await watched(OWN_RECEIVE);
      await request(ACCOUNT, OWN_RECEIVE);
      await source.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ('Bitcoin', $1, $2)`,
        [OWN_RECEIVE, OTHER],
      );
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await notFound();
    });

    it('a transaction of a descriptor address that another account owns', async () => {
      await outgoing();
      await source.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id")
         VALUES ('Bitcoin', $1, $3), ('Bitcoin', $2, $3)`,
        [OWN_RECEIVE, OWN_CHANGE, OTHER],
      );
      await notFound();
    });

    it('a transaction of an address not synced since the account first asked for it', async () => {
      await watched(OWN_RECEIVE, null, 'Bitcoin', "now() - interval '2 hours'");
      await request(ACCOUNT, OWN_RECEIVE);
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await notFound();
    });

    it('a transaction of an address whose request expired', async () => {
      await watched(OWN_RECEIVE);
      const days = REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS + 1;
      await request(ACCOUNT, OWN_RECEIVE, `now() - interval '${days + 1} days'`, `now() - interval '${days} days'`);
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await notFound();
    });

    it("a transaction of the account's DFX Ultra descriptor, which is no descriptor of the passkey wallet", async () => {
      const id = await descriptor(ACCOUNT, 'Bitcoin', null, `wsh(sortedmulti(2,test-${ACCOUNT}-ultra))`);
      await watched(OWN_RECEIVE, id);
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await notFound();
    });

    it('a transaction whose own row the sync service has not stored', async () => {
      const id = await descriptor(ACCOUNT);
      await watched(OWN_RECEIVE, id);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await notFound();
    });

    it('a transaction of an address on another blockchain', async () => {
      await outgoing();
      await expect(walletCodeAsync(() => receipt({}, 'BitcoinRegtest'))).resolves.toEqual({
        status: 404,
        code: 'TransactionNotFound',
      });
    });
  });

  describe('answers one wallet of the account, never the coins of several seeds together (M-03 part B)', () => {
    /** The type the receipt of `importId`'s wallet states for T1, from the rows the store reads for that wallet. */
    const typeOf = async (importId: string | null) => {
      const rows = await store.read('Bitcoin', ACCOUNT, T1, null, importId);
      const document = buildChainReceipt({
        blockchain: 'Bitcoin',
        params: MAINNET_PARAMS,
        testNetwork: false,
        walletAccountId: ACCOUNT,
        importId,
        txid: T1,
        transaction: rows!.transaction,
        addresses: rows!.addresses,
        tipHeight: rows!.tipHeight,
        currency: 'chf',
        price: null,
        issuedAt: new Date(NOW),
      });
      return document.overview.find((field) => field.label === 'field.type')!.value;
    };

    /** SELF_RAW: OWN_RECEIVE of the passkey wallet pays OWN_CHANGE of the imported seed IMPORT, fee 1000. */
    const passkeyToImport = async () => {
      await importSeed(ACCOUNT, IMPORT);
      await watched(OWN_RECEIVE, await descriptor(ACCOUNT));
      await watched(OWN_CHANGE, await descriptor(ACCOUNT, 'Bitcoin', IMPORT));
      await transaction(T1, SELF_RAW);
      await moved(OWN_RECEIVE, T1, 0, 150_000);
      await moved(OWN_CHANGE, T1, 149_000, 0);
    };

    it('reads only the addresses of the chosen wallet: a payment between two of them is outgoing and incoming', async () => {
      await passkeyToImport();
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, null)).resolves.toMatchObject({
        addresses: [{ address: OWN_RECEIVE, received: 0, sent: 150_000 }],
      });
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, IMPORT)).resolves.toMatchObject({
        addresses: [{ address: OWN_CHANGE, received: 149_000, sent: 0 }],
      });
      await expect(typeOf(null)).resolves.toEqual({ kind: 'label', key: 'type.outgoing' });
      await expect(typeOf(IMPORT)).resolves.toEqual({ kind: 'label', key: 'type.incoming' });
    });

    it('answers the receipt of the imported seed that importId names', async () => {
      await passkeyToImport();
      await price('1w', at(0), 72_000.5);
      const read = jest.spyOn(store, 'read');
      await expect(receipt({ importId: IMPORT })).resolves.toMatchObject({ language: 'en' });
      expect(read).toHaveBeenCalledWith('Bitcoin', ACCOUNT, T1, 'chf', IMPORT);
    });

    it('a transaction of an imported seed only is not one of the passkey wallet, nor of another import', async () => {
      await importSeed(ACCOUNT, IMPORT);
      await importSeed(ACCOUNT, OTHER_IMPORT);
      await watched(OWN_RECEIVE, await descriptor(ACCOUNT, 'Bitcoin', IMPORT));
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, IMPORT)).resolves.toMatchObject({
        addresses: [{ address: OWN_RECEIVE }],
      });
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, null)).resolves.toBeNull();
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, OTHER_IMPORT)).resolves.toBeNull();
      await price('1w', at(0), 1);
      await expect(walletCodeAsync(() => receipt())).resolves.toEqual({ status: 404, code: 'TransactionNotFound' });
    });

    it('an import id of another account, or of no import, answers 404 TransactionNotFound', async () => {
      await importSeed(OTHER, IMPORT);
      await watched(OWN_RECEIVE, await descriptor(OTHER, 'Bitcoin', IMPORT));
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await price('1w', at(0), 1);
      for (const importId of [IMPORT, OTHER_IMPORT]) {
        await expect(walletCodeAsync(() => receipt({ importId }))).resolves.toEqual({
          status: 404,
          code: 'TransactionNotFound',
        });
      }
    });

    /**
     * A wallet of section "Wallets" of `account` that holds the fixed address `address`: an address wallet, or a
     * private-key wallet with its encrypted secret. Its id.
     */
    const fixedWallet = async (account: string, address: string, kind: 'address' | 'private-key' = 'address') => {
      const id = kind === 'address' ? null : PRIVATE_KEY_WALLET;
      if (id) {
        await source.query(
          `INSERT INTO "encrypted_secret" ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce",
             "ciphertext")
           VALUES ($1, $2, 'private-key', 1, 'A256GCM', $3, $4)`,
          [id, account, Buffer.alloc(12, 1), Buffer.alloc(32, 2)],
        );
      }
      const [row] = await source.query(
        `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "encrypted_secret_id")
         VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, 'Bitcoin', $1::uuid) RETURNING "id"`,
        [id, account, kind],
      );
      await source.query(
        `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
         VALUES ($1, $2, 'Bitcoin', $3, 'wpkh')`,
        [row.id, account, address],
      );
      return row.id as string;
    };

    it('answers the fixed address of a wallet for its id, and for the passkey wallet as in account', async () => {
      const wallet = await fixedWallet(ACCOUNT, OWN_RECEIVE);
      await watched(OWN_RECEIVE);
      await request(ACCOUNT, OWN_RECEIVE);
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, wallet)).resolves.toMatchObject({
        addresses: [{ address: OWN_RECEIVE, received: 150_000 }],
      });
      // A watch-only wallet's address spends for the passkey wallet and is one of its given addresses in `account`:
      // the passkey wallet's receipt answers it in full as well.
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, null)).resolves.toMatchObject({
        addresses: [{ address: OWN_RECEIVE, received: 150_000 }],
      });
      // Another account's wallet id is no wallet of this account.
      await expect(store.read('Bitcoin', OTHER, T1, null, wallet)).resolves.toBeNull();
    });

    it("answers a private-key wallet's address for that wallet only, never for the passkey wallet", async () => {
      const wallet = await fixedWallet(ACCOUNT, OWN_RECEIVE, 'private-key');
      await watched(OWN_RECEIVE);
      await request(ACCOUNT, OWN_RECEIVE);
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, wallet)).resolves.not.toBeNull();
      // it spends for the private-key wallet (`spendWallet`), so it is not the passkey wallet's
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, null)).resolves.toBeNull();
    });

    it('keeps answering a fixed address whose request is older than the windows, once synced after it', async () => {
      const wallet = await fixedWallet(ACCOUNT, OWN_RECEIVE);
      await watched(OWN_RECEIVE);
      const long = `now() - interval '${REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS + 30} days'`;
      await request(ACCOUNT, OWN_RECEIVE, long, long);
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, wallet)).resolves.not.toBeNull();
      // Not synced since the account first asked for it: not yet the wallet's.
      await source.query(`UPDATE "btc_address_request" SET "first_requested_at" = now() + interval '1 hour'`);
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, wallet)).resolves.toBeNull();
    });

    it('answers the fixed address of a watch-only wallet that an own descriptor derives, without a request', async () => {
      const wallet = await fixedWallet(ACCOUNT, OWN_RECEIVE);
      await watched(OWN_RECEIVE, await descriptor(ACCOUNT));
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, wallet)).resolves.not.toBeNull();
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, null)).resolves.not.toBeNull();
    });

    it("leaves a private-key wallet's address that an own descriptor derives to that descriptor's wallet", async () => {
      const wallet = await fixedWallet(ACCOUNT, OWN_RECEIVE, 'private-key');
      await watched(OWN_RECEIVE, await descriptor(ACCOUNT));
      await request(ACCOUNT, OWN_RECEIVE);
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, wallet)).resolves.toBeNull();
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, null)).resolves.not.toBeNull();
    });

    it('an address the account asked for belongs to the passkey wallet, never to an imported seed', async () => {
      await importSeed(ACCOUNT, IMPORT);
      await watched(OWN_RECEIVE);
      await request(ACCOUNT, OWN_RECEIVE);
      await transaction(T1, INCOMING_RAW);
      await moved(OWN_RECEIVE, T1, 150_000, 0);
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, null)).resolves.not.toBeNull();
      await expect(store.read('Bitcoin', ACCOUNT, T1, null, IMPORT)).resolves.toBeNull();
    });
  });

  it('lists the external output of the stored transaction as its recipient', async () => {
    await outgoing();
    const rows = await store.read('Bitcoin', ACCOUNT, T1, null, null);
    const document = buildChainReceipt({
      blockchain: 'Bitcoin',
      params: MAINNET_PARAMS,
      testNetwork: false,
      walletAccountId: ACCOUNT,
      importId: null,
      txid: T1,
      transaction: rows!.transaction,
      addresses: rows!.addresses,
      tipHeight: rows!.tipHeight,
      currency: 'chf',
      price: null,
      issuedAt: new Date(NOW),
    });
    expect(document.lines.map((line) => line.detail)).toEqual([EXTERNAL, undefined]);
  });

  describe('checks the request before it reads the database', () => {
    it.each<[string, Record<string, unknown>, string, number, string]>([
      ['an unknown blockchain', {}, 'Litecoin', 404, 'EsploraNotConfigured'],
      ['a transaction id that is too short', { txid: 'ab' }, 'Bitcoin', 400, 'TxidInvalid'],
      ['a transaction id that is no hex', { txid: 'g'.repeat(64) }, 'Bitcoin', 400, 'TxidInvalid'],
      ['a transaction id that is no string', { txid: ['a'] }, 'Bitcoin', 400, 'TxidInvalid'],
      ['no currency', { currency: undefined }, 'Bitcoin', 400, 'CurrencyInvalid'],
      ['an unknown currency', { currency: 'btc' }, 'Bitcoin', 400, 'CurrencyInvalid'],
      ['an unknown language', { language: 'es' }, 'Bitcoin', 400, 'LanguageInvalid'],
      ['an import id that is no UUID', { importId: 'seed' }, 'Bitcoin', 400, 'ImportIdInvalid'],
      ['an import id that is no string', { importId: [IMPORT] }, 'Bitcoin', 400, 'ImportIdInvalid'],
    ])('%s', async (_case, query, blockchain, status, code) => {
      const read = jest.spyOn(store, 'read');
      await expect(walletCodeAsync(() => receipt(query, blockchain))).resolves.toEqual({ status, code });
      expect(read).not.toHaveBeenCalled();
    });

    it('BitcoinRegtest on prd', async () => {
      environment = 'prd';
      await expect(walletCodeAsync(() => receipt({}, 'BitcoinRegtest'))).resolves.toEqual({
        status: 404,
        code: 'EsploraNotConfigured',
      });
    });
  });
});
