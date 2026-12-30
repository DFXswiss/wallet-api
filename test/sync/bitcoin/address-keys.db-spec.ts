import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../../src/bitcoin/bitcoin-network';
import {
  accountKeyId,
  descriptorAccountKey,
  parseWalletDescriptor,
} from '../../../src/bitcoin/chain/wallet-descriptor';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { fillAddressKeys } from '../../../src/sync/bitcoin/address-keys';
import { testAccount } from '../support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const FIRST = '00000000-0000-4000-8000-0000000000f2';
const SECOND = '00000000-0000-4000-8000-0000000000f3';
const REGTEST = 'BitcoinRegtest';
const regtest = BITCOIN_NETWORKS.BitcoinRegtest;

// docs/sync-service.md, "Public keys of wallet addresses".
describe('fillAddressKeys (Postgres, role wallet_sync)', () => {
  const [one, two] = [0x51, 0x52].map((byte) => testAccount(Buffer.alloc(32, byte)));
  let owner: DataSource;
  let sync: DataSource;

  beforeAll(async () => {
    owner = await freshSchema();
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${SYNC_ROLE}`);
    sync = new DataSource({ type: 'postgres', url: url.toString() });
    await sync.initialize();
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
  });

  afterAll(async () => {
    await sync?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'account_wallet',
      'btc_utxo',
      'btc_address_transaction',
      'btc_address_request',
      'btc_watched_address',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    for (const [id, account] of [
      [FIRST, one],
      [SECOND, two],
    ] as const) {
      await owner.query(
        `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
         VALUES ($1::uuid, $2, 'xpub', $3, $4, $1::text)`,
        [id, ACCOUNT, REGTEST, account.descriptor],
      );
    }
  });

  const add = (wallet: string, address: string, descriptor: string | null, index: number | null, chain = REGTEST) =>
    owner.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
         "descriptor", "chain", "derivation_index") VALUES ($1, $2, $3, $4, 'wpkh', $5, $6, $7)`,
      [wallet, ACCOUNT, chain, address, descriptor, index === null ? null : 0, index],
    );

  const keys = async (): Promise<Map<string, string | null>> => {
    const rows: { address: string; key: string | null }[] = await owner.query(
      `SELECT "address", "public_key" AS "key" FROM "account_wallet_address"`,
    );
    return new Map(rows.map((row) => [row.address, row.key]));
  };

  const hex = (account: typeof one, index: number) => Buffer.from(account.key(0, index).publicKey).toString('hex');

  it('adds the key to every address of an xpub wallet without one, over several batches', async () => {
    for (let index = 0; index < 3; index++) {
      await add(FIRST, one.address(0, index), one.descriptor, index);
      await add(SECOND, two.address(0, index), two.descriptor, index);
    }
    // No derived address, and one of another blockchain, whose own job fills it.
    await add(FIRST, 'given', null, null);
    await add(FIRST, 'elsewhere', one.descriptor, 7, 'Bitcoin');
    const queries = jest.fn((sql: string, params?: readonly unknown[]) => sync.query(sql, [...(params ?? [])]));
    const db = { query: queries as never, transaction: sync.transaction.bind(sync) as never };
    await fillAddressKeys(db, regtest, 2);
    expect(await keys()).toEqual(
      new Map([
        ...[0, 1, 2].flatMap((index): [string, string | null][] => [
          [one.address(0, index), hex(one, index)],
          [two.address(0, index), hex(two, index)],
        ]),
        ['given', null],
        ['elsewhere', null],
      ]),
    );
    // Three batches and the read that finds no more; each address is written in a transaction of its own.
    expect(queries).toHaveBeenCalledTimes(4);
    queries.mockClear();
    await fillAddressKeys(db, regtest);
    expect(queries).toHaveBeenCalledTimes(1);
  });

  it('marks the address and its coins with the key first, and stores what the account sees of the address', async () => {
    const [address, asked] = [one.address(0, 0), one.address(0, 1)];
    for (const [index, each] of [address, asked].entries()) {
      await add(FIRST, each, one.descriptor, index);
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "synced_at")
         VALUES ($1, $2, 'synced', now())`,
        [REGTEST, each],
      );
      await owner.query(
        `UPDATE "btc_watched_address" SET "confirmed_balance" = 1000, "unconfirmed_balance" = 7 WHERE "address" = $1`,
        [each],
      );
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
         VALUES ($1, $2, $3, now() + make_interval(hours => $4))`,
        [REGTEST, ACCOUNT, each, index === 0 ? -1 : 1],
      );
      await owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
         VALUES ($1, $2, 0, $3, 1000, '0014', 100, now())`,
        [REGTEST, `${index}`.repeat(64), each],
      );
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 1000, 0, 100)`,
        [REGTEST, each, `${index}`.repeat(64)],
      );
    }
    await fillAddressKeys(sync, regtest);
    const descriptor = parseWalletDescriptor(one.descriptor, regtest);
    const keyId = accountKeyId('wpkh', descriptorAccountKey(descriptor));
    expect(keyId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(accountKeyId('tr', descriptorAccountKey(descriptor))).not.toBe(keyId);
    for (const table of ['btc_watched_address', 'btc_utxo', 'btc_address_transaction']) {
      expect(await owner.query(`SELECT DISTINCT "key_id" AS "keyId" FROM "${table}"`)).toEqual([{ keyId }]);
    }
    expect(
      await owner.query(
        `SELECT "address", "sync_state" AS "state", "used", "confirmed_balance"::int AS "confirmed",
           "unconfirmed_balance"::int AS "unconfirmed", "tx_count" AS "transactions"
         FROM "account_wallet_address" ORDER BY "derivation_index"`,
      ),
    ).toEqual([
      { address, state: 'synced', used: true, confirmed: 1000, unconfirmed: 7, transactions: 1 },
      // Not synced since the account asked for it: what another account's watch brought tells it nothing.
      { address: asked, state: 'pending', used: false, confirmed: 0, unconfirmed: 0, transactions: 0 },
    ]);
  });

  it('fails for an address its descriptor does not derive, after it filled the others', async () => {
    await add(FIRST, one.address(0, 0), one.descriptor, 1);
    await add(FIRST, one.address(0, 2), 'wpkh(nothing)', 2);
    await add(SECOND, two.address(0, 0), two.descriptor, 0);
    await expect(fillAddressKeys(sync, regtest, 1)).rejects.toThrow(
      '2 wallet addresses of BitcoinRegtest are not derived by their descriptor',
    );
    expect(await keys()).toEqual(
      new Map([
        [one.address(0, 0), null],
        [one.address(0, 2), null],
        [two.address(0, 0), hex(two, 0)],
      ]),
    );
  });
});
