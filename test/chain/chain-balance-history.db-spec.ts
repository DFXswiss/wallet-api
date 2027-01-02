import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { ChainBalanceHistoryService } from '../../src/bitcoin/chain/chain-balance-history.service';
import { ChainStore } from '../../src/bitcoin/chain/chain.store';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../../src/bitcoin/bitcoin-limits';
import { readSnapshot } from '../../src/database/read-snapshot';
import { freshSchema } from '../sync/support/database';
import { fixtureAccountKeySql, testAccount } from '../sync/support/chain-fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const NOW = 1_800_000_000;
const HOUR = 3600;
const DAY = 24 * HOUR;

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      return `${error.getStatus()} ${(error.getResponse() as { code?: string }).code}`;
    }
    throw error;
  }
  throw new Error('expected a rejection');
}

const txid = (index: number) => index.toString(16).padStart(64, '0');
const at = (seconds: number) => new Date(seconds * 1000);

describe('POST balance-history from the database (step 5)', () => {
  let source: DataSource;
  let environment: string;
  let service: ChainBalanceHistoryService;
  const account = testAccount(Buffer.alloc(32, 9));
  const A = account.address(0, 0);
  const B = account.address(1, 0);

  beforeAll(async () => {
    source = await freshSchema();
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
  });

  afterAll(() => source.destroy());

  beforeEach(async () => {
    await source.query(
      'TRUNCATE "btc_utxo", "btc_address_transaction", "btc_transaction", "btc_watched_address", ' +
        '"btc_wallet_descriptor", "account_wallet_binding", "btc_chain_tip", "price_point", "btc_address_request"',
    );
    environment = 'loc';
    service = new ChainBalanceHistoryService(
      { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) } as unknown as ConfigService,
      new ChainStore(source),
    );
  });

  const history = (request: Record<string, unknown>, blockchain = 'BitcoinRegtest') =>
    service.balanceHistory(ACCOUNT, blockchain, { currency: 'chf', period: '1w', ...request }, NOW * 1000);

  const prices = (points: [number, number][], period = '1w') =>
    source.query(
      `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
       SELECT 'btc', 'chf', $1, to_timestamp(p.time), p.price, now()
       FROM unnest($2::bigint[], $3::float8[]) AS p(time, price)`,
      [period, points.map(([time]) => time), points.map(([, price]) => price)],
    );

  const tip = (height: number, nodeHeight: number | null, blockchain = 'BitcoinRegtest') =>
    source.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ($1, $2, $3, $4, to_timestamp($5))`,
      // Written 5 seconds before the answer's time.
      [blockchain, height, 'ab'.repeat(32), nodeHeight, NOW - 5],
    );

  /** A synced address; `requested` when the account asked for it before (else its first request answers it pending). */
  const watched = async (
    address: string,
    confirmed: number,
    unconfirmed = 0,
    blockchain = 'BitcoinRegtest',
    requested = true,
  ) => {
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "synced_at",
         "synced_tip_height", "confirmed_balance", "unconfirmed_balance", "scripthash")
       VALUES ($1, $2, $3, 'synced', now(), 100, $4, $5, 'x')`,
      [blockchain, address, ACCOUNT, confirmed, unconfirmed],
    );
    if (requested) {
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
         VALUES ($1, $2, $3, now() - interval '1 hour')`,
        [blockchain, ACCOUNT, address],
      );
    }
  };

  /** A row of `btc_address_transaction`; `time` null leaves the block time unknown, `height` null is unconfirmed. */
  const moved = (
    address: string,
    id: string,
    received: number,
    sent: number,
    time: number | null,
    height: number | null = 90,
  ) =>
    source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time")
       VALUES ('BitcoinRegtest', $1, $2, $3, $4, $5, $6)`,
      [address, id, received, sent, height, time === null ? null : at(time)],
    );

  it('reconstructs the balance from the stored transactions and values it with the stored prices', async () => {
    await prices([
      [NOW - 8 * DAY, 40_000],
      [NOW - 3 * DAY, 50_000],
      [NOW, 60_000],
    ]);
    await tip(100, 100);
    // Funding of A 5 days ago, then a payment from A with change to B 2 days ago (counted once, fee 1000), and an
    // unconfirmed payment to B.
    await watched(A, 0);
    await watched(B, 149_000, 1_000);
    await moved(A, txid(1), 200_000, 0, NOW - 5 * DAY);
    await moved(A, txid(2), 0, 200_000, NOW - 2 * DAY);
    await moved(B, txid(2), 149_000, 0, NOW - 2 * DAY);
    await moved(B, txid(3), 1_000, 0, null, null);

    const result = await history({ addresses: [A, B, A.toUpperCase()] });

    expect(result).toMatchObject({
      blockchain: 'BitcoinRegtest',
      currency: 'chf',
      period: '1w',
      testValue: true,
      complete: true,
      syncedAt: expect.any(String),
    });
    expect(result.points).toHaveLength(120);
    expect(result.points[0].time).toBe(NOW - 7 * DAY);
    expect(result.points[119]).toEqual({ time: NOW, btc: '150000', fiat: 90 });
    const sats = new Set(result.points.map((point) => point.btc));
    expect(sats).toEqual(new Set(['0', '200000', '149000', '150000']));
    expect(result.points.find((point) => point.btc === '200000')?.fiat).toBe(80);
    // Known addresses keep their row; the request marks them requested.
    expect(await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address"`)).toEqual([{ n: 2 }]);
  });

  it('adds unknown addresses for the sync service and answers incomplete meanwhile', async () => {
    await prices([[NOW - DAY, 50_000]]);
    await tip(100, 100);
    const result = await history({ addresses: [A] });
    expect(result).toMatchObject({ complete: false, syncedAt: null });
    expect(result.points.every((point) => point.btc === '0')).toBe(true);
    expect(await source.query(`SELECT "address", "status" FROM "btc_watched_address"`)).toEqual([
      { address: A, status: 'pending' },
    ]);
  });

  it('answers an address the account asks for the first time as not synced, whoever watches it', async () => {
    await prices([[NOW - DAY, 50_000]]);
    await tip(100, 100);
    // Synced already (for another account or a descriptor), but never asked for by this account.
    await watched(A, 5_000, 0, 'BitcoinRegtest', false);
    await moved(A, txid(1), 5_000, 0, NOW - DAY);
    const first = await history({ addresses: [A] });
    expect(first).toMatchObject({ complete: false, syncedAt: null });
    expect(first.points.every((point) => point.btc === '0')).toBe(true);
    // An immediate second request answers the same; after a pass of the sync service the rows answer.
    expect(await history({ addresses: [A] })).toEqual(first);
    await source.query(`UPDATE "btc_watched_address" SET "synced_at" = now()`);
    const second = await history({ addresses: [A] });
    expect(second).toMatchObject({ complete: true });
    expect(second.points[119]).toMatchObject({ btc: '5000' });
  });

  it('says when the price series was synced and whether it is too old for the period', async () => {
    await prices([[NOW - DAY, 50_000]]);
    await tip(100, 100);
    await watched(A, 5_000);
    // 1 minute old: fresh for `1w` (15 minutes).
    await source.query(`UPDATE "price_point" SET "synced_at" = to_timestamp($1)`, [NOW - 60]);
    expect(await history({ addresses: [A] })).toMatchObject({
      complete: true,
      pricesSyncedAt: new Date((NOW - 60) * 1000).toISOString(),
      pricesStale: false,
    });
    // 1 hour old: still answered, valued with the last series, and flagged; the chain state is unaffected.
    await source.query(`UPDATE "price_point" SET "synced_at" = to_timestamp($1)`, [NOW - HOUR]);
    const result = await history({ addresses: [A] });
    expect(result).toMatchObject({
      complete: true,
      pricesSyncedAt: new Date((NOW - HOUR) * 1000).toISOString(),
      pricesStale: true,
    });
    expect(result.points[119]).toMatchObject({ btc: '5000', fiat: 2.5 });
  });

  it('is not complete while a confirmed transaction has no block time or the index lags its node', async () => {
    await prices([[NOW - DAY, 50_000]]);
    await tip(100, 100);
    await watched(A, 5_000);
    await moved(A, txid(1), 5_000, 0, null);
    expect(await history({ addresses: [A] })).toMatchObject({ complete: false });
    await source.query('TRUNCATE "btc_address_transaction", "btc_chain_tip"');
    await moved(A, txid(1), 5_000, 0, NOW - DAY);
    await tip(100, 103);
    expect(await history({ addresses: [A] })).toMatchObject({ complete: false });
  });

  it('starts `all` at the oldest transaction', async () => {
    await prices([[NOW - 400 * DAY, 10_000]], 'all');
    await tip(100, 100);
    await watched(A, 3_000);
    await moved(A, txid(1), 3_000, 0, NOW - 10 * DAY);
    const result = await history({ addresses: [A], period: 'all' });
    expect(result.points[0]).toEqual({ time: NOW - 10 * DAY, btc: '3000', fiat: 0.3 });
    expect(result.complete).toBe(true);
  });

  it('answers the registered descriptors without addresses', async () => {
    await prices([[NOW - DAY, 50_000]]);
    expect(await failure(history({}))).toBe('404 DescriptorNotRegistered');
    const [descriptor] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ('BitcoinRegtest', $1, $2, ${fixtureAccountKeySql('$2')}) RETURNING "id"`,
      [ACCOUNT, account.descriptor],
    );
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
         "status", "synced_at", "synced_tip_height", "confirmed_balance", "scripthash")
       VALUES ('BitcoinRegtest', $1, $2, 0, 0, 'synced', now(), 100, 2500, 'x')`,
      [A, descriptor.id],
    );
    await tip(100, 100);
    const result = await history({ addresses: null });
    expect(result).toMatchObject({ complete: true });
    expect(result.points[119]).toMatchObject({ btc: '2500' });
  });

  it('checks the blockchain, the addresses, the currency, and the period before the database', async () => {
    expect(await failure(history({ addresses: [A] }, 'Litecoin'))).toBe('404 EsploraNotConfigured');
    environment = 'prd';
    expect(await failure(history({ addresses: [A] }))).toBe('404 EsploraNotConfigured');
    environment = 'loc';
    expect(await failure(history({ addresses: [] }))).toBe('400 AddressInvalid');
    expect(await failure(history({ addresses: [A], currency: 'btc' }))).toBe('400 CurrencyInvalid');
    expect(await failure(history({ addresses: [A], period: '6m' }))).toBe('400 PeriodInvalid');
    expect(await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address"`)).toEqual([{ n: 0 }]);
  });

  it('answers 409 TooManyAddresses when the account has requested its cap of addresses', async () => {
    await prices([[NOW - DAY, 50_000]]);
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id")
       SELECT 'BitcoinRegtest', 'placeholder-' || n, $1 FROM generate_series(1, $2::int) AS n`,
      [ACCOUNT, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT],
    );
    expect(await failure(history({ addresses: [A] }))).toBe('409 TooManyAddresses');
  });

  it('answers 503 PricesNotSynced without the price series', async () => {
    await tip(100, 100);
    expect(await failure(history({ addresses: [A] }))).toBe('503 PricesNotSynced');
    // The route passes no time: the service takes the clock.
    const request = { addresses: [A], currency: 'chf', period: '1w' };
    expect(await failure(service.balanceHistory(ACCOUNT, 'BitcoinRegtest', request))).toBe('503 PricesNotSynced');
  });

  it('values mainnet coins without the test flag', async () => {
    await prices([[NOW - DAY, 50_000]]);
    const mainnet = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
    await tip(100, 100, 'Bitcoin');
    await watched(mainnet, 100_000, 0, 'Bitcoin');
    const result = await history({ addresses: [mainnet] }, 'Bitcoin');
    expect(result).toMatchObject({ testValue: false, complete: true });
    expect(result.points[119]).toEqual({ time: NOW, btc: '100000', fiat: 50 });
  });
});

describe('readSnapshot', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(() => source.destroy());

  it('reads one repeatable, read-only state', async () => {
    const seen = await readSnapshot(source, async (db) => {
      const [first] = await db.query(`SELECT count(*)::int AS "n" FROM "price_point"`);
      // A write committed by someone else meanwhile is not in this snapshot.
      await source.query(`INSERT INTO "price_point" VALUES ('btc', 'chf', '1d', now(), 1, now())`);
      const [second] = await db.query(`SELECT count(*)::int AS "n" FROM "price_point"`);
      const [mode] = await db.query('SHOW transaction_read_only');
      return [first.n, second.n, mode.transaction_read_only];
    });
    expect(seen).toEqual([0, 0, 'on']);
    expect(await source.query(`SELECT count(*)::int AS "n" FROM "price_point"`)).toEqual([{ n: 1 }]);
  });

  it('refuses writes and ends the transaction when the read fails', async () => {
    await expect(readSnapshot(source, (db) => db.query(`DELETE FROM "price_point"`))).rejects.toThrow(
      'read-only transaction',
    );
    expect(await source.query(`SELECT count(*)::int AS "n" FROM "price_point"`)).toEqual([{ n: 1 }]);
  });
});
