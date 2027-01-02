import { DataSource, QueryRunner } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../src/bitcoin/bitcoin-network';
import { accountKeyId, descriptorAccountKey, parseWalletDescriptor } from '../../src/bitcoin/chain/wallet-descriptor';
import { XPUB_GAP_LIMIT } from '../../src/bitcoin/chain/xpub-wallet';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { TABLE_LOCK_TIMEOUT_MS, lockTables } from '../../src/database/migration-steps';
import { DeviceAccounts1799470000000 } from '../../src/migrations/1799470000000-DeviceAccounts';
import {
  DEVICE_ACCOUNT_INDEXES,
  DeviceAccountIndexes1799578200000,
  KEY_ADDRESS_BATCH,
} from '../../src/migrations/1799578200000-DeviceAccountIndexes';
import { KeySets1799581200000 } from '../../src/migrations/1799581200000-KeySets';
import { KeySetIndexes1799581260000 } from '../../src/migrations/1799581260000-KeySetIndexes';
import { syncAddressKeys } from '../../src/sync/bitcoin/address-keys';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { extendWalletGaps } from '../../src/sync/bitcoin/wallet-gaps';
import { SyncDatabase } from '../../src/sync/database';
import { testAccount } from './support/chain-fixtures';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from './support/database';
import { MemoryLogger } from './support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const WALLET = '00000000-0000-4000-8000-0000000000e2';

/** Both migrations of the feature, in the order of the runner and back. */
const up = async (runner: QueryRunner) => {
  await new DeviceAccounts1799470000000().up(runner);
  await new DeviceAccountIndexes1799578200000().up(runner);
};
const down = async (runner: QueryRunner) => {
  await new DeviceAccountIndexes1799578200000().down(runner);
  await new DeviceAccounts1799470000000().down(runner);
};

/** The migrations of the key sets, which come after both: what the jobs of this version need. */
const keySetsUp = async (runner: QueryRunner) => {
  await new KeySets1799581200000().up(runner);
  await new KeySetIndexes1799581260000().up(runner);
};
const keySetsDown = async (runner: QueryRunner) => {
  await new KeySetIndexes1799581260000().down(runner);
  await new KeySets1799581200000().down(runner);
};

const present = async (source: DataSource) => {
  const [row] = await source.query(
    `SELECT to_regclass('account_wallet_binding') IS NOT NULL AS "binding",
            to_regclass('key_proof_challenge') IS NOT NULL AS "challenge",
            to_regclass('account_gap_work') IS NOT NULL AS "gapWork",
            to_regclass('address_request_work') IS NOT NULL AS "requestWork",
            to_regclass('key_release_work') IS NOT NULL AS "releaseWork",
            (SELECT count(*)::int FROM information_schema.columns
             WHERE ("table_name", "column_name") IN (('account_wallet', 'scanned_at'), ('btc_utxo', 'key_id'),
               ('btc_watched_address', 'key_id'), ('account_wallet_address', 'public_key'),
               ('btc_watched_address', 'rows_synced_at'), ('btc_watched_address', 'rows_key_id'),
               ('btc_watched_address', 'rows_tx_count'), ('btc_watched_address', 'wallets_left'),
               ('btc_watched_address', 'gaps_left'), ('account_wallet', 'extend_at'),
               ('btc_address_transaction', 'key_id'), ('account_wallet_address', 'sync_state'),
               ('account_wallet_address', 'used'), ('account_wallet_address', 'confirmed_balance'),
               ('account_wallet_address', 'unconfirmed_balance'), ('account_wallet_address', 'tx_count'))) AS "columns",
            (SELECT count(*)::int FROM pg_indexes WHERE "indexname" IN ('IDX_btc_utxo_key', 'IDX_btc_address_transaction_key',
               'IDX_account_wallet_address_key_missing', 'IDX_account_wallet_address_waiting',
               'IDX_account_wallet_address_free', 'IDX_account_wallet_address_wallets',
               'IDX_btc_watched_address_wallets_left', 'IDX_btc_watched_address_gaps_left', 'IDX_account_key_address_key',
               'IDX_bitcoin_prepared_payment_inputs', 'IDX_account_wallet_extend_at')) AS "indexes",
            to_regclass('"IDX_account_wallet_address_address"') IS NOT NULL AS "earlierIndex",
            to_regclass('account_key_address') IS NOT NULL AS "keyAddresses",
            (SELECT count(*)::int FROM pg_trigger
             WHERE "tgname" IN ('wallet_address_synced', 'account_key_address_wallet', 'account_key_address_watched',
               'key_bound', 'key_unbound', 'payment_queued') OR "tgname" LIKE 'wallet_view_%' OR "tgname" LIKE 'address_requested%') AS "triggers",
            (SELECT count(*)::int FROM pg_proc
             WHERE "proname" LIKE 'wallet_address_%' OR "proname" LIKE 'account_key_%'
               OR "proname" LIKE 'wallet_view_%' OR "proname" LIKE 'address_requested%'
               OR "proname" IN ('bitcoin_payment_addresses', 'key_bound', 'key_unbound', 'payment_queued')) AS "functions",
            (SELECT count(*)::int FROM pg_constraint
             WHERE "conrelid" = 'account_wallet_address'::regclass AND NOT "convalidated") AS "unvalidated"`,
  );
  return row;
};

const privileges = (source: DataSource, role: string, table: string): Promise<string[]> =>
  source
    .query(
      `SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p WHERE has_table_privilege($1, $2, p)`,
      [role, table],
    )
    .then((rows: { p: string }[]) => rows.map((row) => row.p));

const columnUpdate = async (
  source: DataSource,
  table: string,
  column: string,
  role: string = API_ROLE,
): Promise<boolean> => {
  const [row] = await source.query(`SELECT has_column_privilege($1, $2, $3, 'UPDATE') AS "may"`, [role, table, column]);
  return row.may;
};

const ABSENT = {
  binding: false,
  challenge: false,
  gapWork: false,
  requestWork: false,
  releaseWork: false,
  columns: 0,
  indexes: 0,
  earlierIndex: true,
  keyAddresses: false,
  triggers: 0,
  functions: 0,
  unvalidated: 0,
};
const PRESENT = {
  binding: true,
  challenge: true,
  gapWork: true,
  requestWork: true,
  releaseWork: true,
  columns: 16,
  indexes: 11,
  earlierIndex: false,
  keyAddresses: true,
  triggers: 23,
  functions: 25,
  unvalidated: 0,
};
/** After the first migration alone: the index of its own new table, and the checks of the rows from before to come. */
const CATALOG = { ...PRESENT, indexes: 1, earlierIndex: true, unvalidated: 2 };

describe('the migrations DeviceAccounts1799470000000 and DeviceAccountIndexes1799578200000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    // The state these migrations leave: the later ones extend the binding and the grants.
    const runner = source.createQueryRunner();
    await keySetsDown(runner).finally(() => runner.release());
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
    await source.query(
      `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
       VALUES ($1, $2, 'xpub', 'BitcoinRegtest', 'wpkh(key)', 'key')`,
      [WALLET, ACCOUNT],
    );
  });

  afterAll(async () => {
    await source?.destroy();
  });

  it('gives wallet-api what a proof needs and the sync service none of the new tables', async () => {
    expect(await privileges(source, API_ROLE, 'account_wallet_binding')).toEqual(['SELECT', 'INSERT', 'UPDATE']);
    expect(await privileges(source, API_ROLE, 'key_proof_challenge')).toEqual(['SELECT', 'INSERT', 'DELETE']);
    for (const table of ['account_wallet_binding', 'key_proof_challenge']) {
      expect(await privileges(source, SYNC_ROLE, table)).toEqual([]);
    }
    // Both leave work for the job of the gaps, which alone takes it away.
    expect(await privileges(source, API_ROLE, 'account_gap_work')).toEqual(['SELECT', 'INSERT']);
    expect(await privileges(source, SYNC_ROLE, 'account_gap_work')).toEqual(['SELECT', 'INSERT', 'DELETE']);
    // And for the address job.
    expect(await privileges(source, API_ROLE, 'address_request_work')).toEqual(['INSERT']);
    expect(await privileges(source, SYNC_ROLE, 'address_request_work')).toEqual(['SELECT', 'INSERT', 'DELETE']);
    // And for the job that ends the payments of others from a bound key; wallet-api reads what a removal still blocks.
    expect(await privileges(source, API_ROLE, 'key_release_work')).toEqual(['SELECT', 'INSERT']);
    expect(await privileges(source, SYNC_ROLE, 'key_release_work')).toEqual(['SELECT', 'DELETE']);
    // But which wallet is bound with a key, and what the job of the gaps reads and ends as a top-up of wallet-api does.
    const columns = async (table: string, privilege: string): Promise<string[]> => {
      const [row] = await source.query(
        `SELECT array_agg("attname"::text ORDER BY "attname") AS "columns" FROM pg_attribute
         WHERE "attrelid" = $2::regclass AND "attnum" > 0 AND NOT "attisdropped"
           AND has_column_privilege($1, "attrelid", "attnum", $3)`,
        [SYNC_ROLE, table, privilege],
      );
      return row.columns ?? [];
    };
    expect(await columns('account_wallet_binding', 'SELECT')).toEqual([
      'blockchain',
      'key_id',
      'wallet_account_id',
      'wallet_id',
    ]);
    expect(await columns('account_wallet', 'SELECT')).toEqual([
      'account_key',
      'blockchain',
      'created_at',
      'descriptor',
      'extend_at',
      'id',
      'kind',
      'wallet_account_id',
    ]);
    // Not the transaction (`psbt`), its outputs or its amount.
    expect(await columns('bitcoin_prepared_payment', 'SELECT')).toEqual([
      'blockchain',
      'created_at',
      'expires_at',
      'id',
      'inputs',
      'submitted_at',
      'wallet_account_id',
    ]);
    expect(await columns('bitcoin_prepared_payment', 'UPDATE')).toEqual(['expires_at']);
    expect(await columns('btc_address_request', 'UPDATE')).toEqual(['first_requested_at', 'last_requested_at']);
    for (const table of ['account_wallet', 'account_wallet_binding']) {
      expect(await columns(table, 'INSERT')).toEqual([]);
    }
    expect(await columns('account_wallet_binding', 'UPDATE')).toEqual([]);
    expect(await columns('account_wallet', 'UPDATE')).toEqual(['extend_at']);
    expect(await columnUpdate(source, 'account_wallet', 'scanned_at')).toBe(true);
    for (const column of ['extend_at', 'descriptor']) {
      expect(await columnUpdate(source, 'account_wallet', column)).toBe(false);
    }
    expect(await columnUpdate(source, 'btc_watched_address', 'key_id')).toBe(true);
    for (const column of ['status', 'rows_synced_at', 'rows_key_id', 'rows_tx_count', 'wallets_left', 'gaps_left']) {
      expect(await columnUpdate(source, 'btc_watched_address', column)).toBe(false);
    }
    expect(await columnUpdate(source, 'btc_utxo', 'key_id')).toBe(false);
    expect(await columnUpdate(source, 'btc_address_transaction', 'key_id')).toBe(false);
    expect(await privileges(source, API_ROLE, 'btc_address_owner')).toEqual(['SELECT']);
  });

  it('lets the sync service alone write the public key and the state of an address, and nothing else of the row', async () => {
    for (const column of ['public_key', 'sync_state', 'used', 'confirmed_balance', 'unconfirmed_balance', 'tx_count']) {
      expect(await columnUpdate(source, 'account_wallet_address', column, SYNC_ROLE)).toBe(true);
      expect(await columnUpdate(source, 'account_wallet_address', column)).toBe(false);
    }
    expect(await columnUpdate(source, 'account_wallet_address', 'address', SYNC_ROLE)).toBe(false);
    expect(await privileges(source, SYNC_ROLE, 'account_wallet_address')).toEqual(['SELECT', 'INSERT']);
  });

  it('takes only a compressed public key in lower-case hex, or none', async () => {
    const insert = (address: string, key: string | null) =>
      source.query(
        `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
           "public_key") VALUES ($1, $2, 'BitcoinRegtest', $3, 'wpkh', $4)`,
        [WALLET, ACCOUNT, address, key],
      );
    await insert('keyed', `02${'ab'.repeat(32)}`);
    await insert('keyless', null);
    for (const key of [`02${'AB'.repeat(32)}`, `04${'ab'.repeat(32)}`, `02${'ab'.repeat(31)}`]) {
      await expect(insert('refused', key)).rejects.toThrow('CHK_account_wallet_address_public_key');
    }
  });

  it('takes only a known state of an address', async () => {
    await expect(
      source.query(
        `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
           "sync_state") VALUES ($1, $2, 'BitcoinRegtest', 'state', 'wpkh', 'error')`,
        [WALLET, ACCOUNT],
      ),
    ).rejects.toThrow('CHK_account_wallet_address_sync_state');
  });

  it('binds a key to one wallet at a time', async () => {
    const insert = `INSERT INTO "account_wallet_binding" ("wallet_id", "wallet_account_id", "blockchain", "key_id")
      SELECT "id", "wallet_account_id", "blockchain", '00000000-0000-4000-8000-0000000000e9' FROM "account_wallet"
      WHERE "id" = $1`;
    const other = '00000000-0000-4000-8000-0000000000e3';
    await source.query(
      `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
       VALUES ($1, $2, 'xpub', 'BitcoinRegtest', 'wpkh(other)', 'other')`,
      [other, ACCOUNT],
    );
    await source.query(insert, [WALLET]);
    await expect(source.query(insert, [other])).rejects.toThrow('UQ_account_wallet_binding_key');
    // The binding goes with its wallet.
    await source.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [WALLET]);
    await source.query(insert, [other]);
  });

  it('takes only a nonce of 32 lower-case hex characters, for a wallet of the account, and removes it with the wallet', async () => {
    const wallet = '00000000-0000-4000-8000-0000000000e4';
    await source.query(
      `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
       VALUES ($1, $2, 'xpub', 'BitcoinRegtest', 'wpkh(challenged)', 'challenged')`,
      [wallet, ACCOUNT],
    );
    const insert = (nonce: string, id = wallet) =>
      source.query(
        `INSERT INTO "key_proof_challenge" ("wallet_id", "wallet_account_id", "nonce", "expires_at")
         VALUES ($1, $2, $3, now())`,
        [id, ACCOUNT, nonce],
      );
    await insert('0a'.repeat(16));
    await expect(insert('0A'.repeat(16))).rejects.toThrow('CHK_key_proof_challenge_nonce');
    await expect(insert('0b'.repeat(16), WALLET)).rejects.toThrow('FK_key_proof_challenge_wallet');
    await source.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [wallet]);
    expect(await source.query(`SELECT * FROM "key_proof_challenge"`)).toEqual([]);
  });

  it('names the holder and the time of a removal in its work, or neither', async () => {
    const insert = (account: string | null, at: Date | null) =>
      source.query(
        `INSERT INTO "key_release_work" ("blockchain", "key_id", "wallet_account_id", "released_at")
         VALUES ('BitcoinRegtest', gen_random_uuid(), $1, $2)`,
        [account, at],
      );
    await expect(insert(ACCOUNT, null)).rejects.toThrow('CHK_key_release_work_removal');
    await expect(insert(null, new Date())).rejects.toThrow('CHK_key_release_work_removal');
  });

  /** Which key derives the addresses, by address. */
  const keys = async (): Promise<Record<string, string>> =>
    Object.fromEntries(
      (await source.query(`SELECT "address", "key_id" AS "key" FROM "account_key_address"`)).map(
        (row: { address: string; key: string }) => [row.address, row.key],
      ),
    );

  /** An `xpub` wallet of the account key `key` with derived addresses, and one address it did not derive. */
  const wallet = async (key: string, scriptType: string, addresses: readonly string[]) => {
    const [{ id }] = await source.query(
      `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
       VALUES ($1, 'xpub', 'BitcoinRegtest', $2, $2) RETURNING "id"`,
      [ACCOUNT, key],
    );
    await source.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
         "descriptor", "chain", "derivation_index")
       SELECT $1::uuid, $2::uuid, 'BitcoinRegtest', a, $3::text, 'd', 0, n - 1
       FROM unnest($4::text[]) WITH ORDINALITY AS r(a, n)
       UNION ALL SELECT $1::uuid, $2::uuid, 'BitcoinRegtest', $5::text, $3::text, NULL, NULL, NULL`,
      [id, ACCOUNT, scriptType, addresses, `${key}-given`],
    );
  };

  /** A registered descriptor of the account key `key`, and an address it derives. */
  const descriptor = async (text: string, key: string, address: string) => {
    const [{ id }] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key")
       VALUES ('BitcoinRegtest', $1, $2) RETURNING "id"`,
      [text, key],
    );
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
       VALUES ('BitcoinRegtest', $1, $2, 0, 0)`,
      [address, id],
    );
    return id as string;
  };

  it('stores which key derives an address with the address, whoever writes it, once and for good', async () => {
    for (const role of [API_ROLE, SYNC_ROLE]) {
      expect(await privileges(source, role, 'account_key_address')).toEqual(['SELECT', 'INSERT']);
    }
    const [one, two] = ['1', '2'].map((digit) => digit.repeat(130));
    await wallet('k1', 'wpkh', ['w2', 'w1']);
    await wallet('k2', 'tr', ['t1']);
    const id = await descriptor('wpkh(one)', one, 'd1');
    await descriptor('tr(two)', two, 'd2');
    // A row that is there already is linked to the descriptor; one that is unlinked keeps its key.
    await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', 'd3')`);
    expect((await keys()).d3).toBeUndefined();
    await source.query(`UPDATE "btc_watched_address" SET "descriptor_id" = $1 WHERE "address" = 'd3'`, [id]);
    const expected = {
      w1: accountKeyId('wpkh', 'k1'),
      w2: accountKeyId('wpkh', 'k1'),
      t1: accountKeyId('tr', 'k2'),
      d1: accountKeyId('wpkh', one),
      d3: accountKeyId('wpkh', one),
    };
    expect(await keys()).toEqual(expected);
    await source.query(`DELETE FROM "btc_wallet_descriptor"`);
    await source.query(`DELETE FROM "btc_watched_address"`);
    await source.query(`DELETE FROM "account_wallet" WHERE "account_key" IN ('k1', 'k2')`);
    await wallet('k3', 'wpkh', ['w1']);
    expect(await keys()).toEqual(expected);
  });

  it('goes down and up again, with the keys of the addresses derived before', async () => {
    const runner = source.createQueryRunner();
    try {
      await new DeviceAccountIndexes1799578200000().down(runner);
      expect(await present(source)).toEqual({ ...CATALOG, unvalidated: 0 });
      await new DeviceAccounts1799470000000().down(runner);
      expect(await present(source)).toEqual(ABSENT);
      const key = '3'.repeat(130);
      await wallet('k4', 'wpkh', ['w4', 'w5']);
      await descriptor('wpkh(three)', key, 'd4');
      await descriptor('tr(four)', '4'.repeat(130), 'd5');
      await new DeviceAccounts1799470000000().up(runner);
      expect(await present(source)).toEqual(CATALOG);
      // The first one reads no row; an address written from here on is stored by the triggers.
      expect(await keys()).toEqual({});
      await new DeviceAccountIndexes1799578200000().up(runner);
      expect(await present(source)).toEqual(PRESENT);
      expect(await keys()).toEqual({
        w1: accountKeyId('wpkh', 'k3'),
        w4: accountKeyId('wpkh', 'k4'),
        w5: accountKeyId('wpkh', 'k4'),
        d4: accountKeyId('wpkh', key),
      });
      expect(await columnUpdate(source, 'account_wallet_address', 'public_key', SYNC_ROLE)).toBe(true);
    } finally {
      await runner.release();
    }
  });

  it('has the scan of a wallet from before go on behind an address another wallet of the account holds, without a read', async () => {
    const REGTEST = 'BitcoinRegtest';
    const network = BITCOIN_NETWORKS.BitcoinRegtest;
    const key = testAccount(Buffer.alloc(32, 0x71));
    const held = key.address(0, XPUB_GAP_LIMIT - 1);
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${SYNC_ROLE}`);
    const syncDb = SyncDatabase.connect(url.toString(), new MemoryLogger());
    const runner = source.createQueryRunner();
    try {
      await source.query(`DELETE FROM "account_wallet"`);
      await down(runner);
      const add = async (kind: string, descriptor: string | null, accountKey: string | null): Promise<string> =>
        (
          await source.query(
            `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
             VALUES ($1, $2, $3, $4, $5) RETURNING "id"`,
            [ACCOUNT, kind, REGTEST, descriptor, accountKey],
          )
        )[0].id;
      const holder = await add('address', null, null);
      const xpub = await add(
        'xpub',
        key.descriptor,
        descriptorAccountKey(parseWalletDescriptor(key.descriptor, network)),
      );
      for (const chain of [0, 1] as const) {
        for (let index = 0; index < XPUB_GAP_LIMIT; index++) {
          const address = key.address(chain, index);
          const own = address !== held;
          await source.query(
            `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address",
               "script_type", "descriptor", "chain", "derivation_index") VALUES ($1, $2, $3, $4, 'wpkh', $5, $6, $7)`,
            [
              own ? xpub : holder,
              ACCOUNT,
              REGTEST,
              address,
              ...(own ? [key.descriptor, chain, index] : [null, null, null]),
            ],
          );
          await source.query(
            `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "synced_at")
             VALUES ($1, $2, 'synced', now())`,
            [REGTEST, address],
          );
          await source.query(
            `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
             VALUES ($1, $2, $3, now() - interval '1 hour')`,
            [REGTEST, ACCOUNT, address],
          );
        }
      }
      await up(runner);
      await keySetsUp(runner);
      const jobs = async () => {
        await syncAddressKeys(syncDb, network);
        await extendWalletGaps(syncDb, REGTEST);
      };
      await jobs();
      const txid = 'a'.repeat(64);
      const block = { txid, blockHeight: 100, blockTime: new Date(0) };
      await new BitcoinStore(syncDb, REGTEST).saveAddressSync({
        address: held,
        electrumStatus: 'paid',
        tipHeight: 105,
        confirmedBalance: 1_000n,
        unconfirmedBalance: 0n,
        transactions: [{ ...block, rawHex: '00', blockHash: 'h', fee: 1n, vsize: 1 }],
        addressTransactions: [{ ...block, received: 1_000n, sent: 0n }],
        utxos: [{ txid, vout: 0, value: 1_000n, script: '00', blockHeight: 100, spentByTxid: null }],
      });
      await jobs();
      const [{ last }] = await source.query(
        `SELECT max("derivation_index") AS "last" FROM "account_wallet_address" WHERE "wallet_id" = $1 AND "chain" = 0`,
        [xpub],
      );
      expect(last).toBe(2 * XPUB_GAP_LIMIT - 1);
      await keySetsDown(runner);
    } finally {
      await runner.release();
      await syncDb.close();
    }
  });

  describe('the indexes and the rows from before, outside the transaction of the run', () => {
    const NAMES = DEVICE_ACCOUNT_INDEXES.map(({ name }) => name);
    /** The indexes of the migration that exist, by name: their object id, whether Postgres reads them, their definition. */
    const built = async (): Promise<Record<string, { oid: string; valid: boolean; definition: string }>> => {
      const rows: { name: string; oid: string; valid: boolean; definition: string }[] = await source.query(
        `SELECT c."relname" AS "name", c."oid"::text AS "oid", i."indisvalid" AND i."indisready" AS "valid",
           pg_get_indexdef(c."oid") AS "definition"
         FROM pg_index i JOIN pg_class c ON c."oid" = i."indexrelid" WHERE c."relname" = ANY($1::text[])`,
        [NAMES],
      );
      return Object.fromEntries(rows.map(({ name, ...index }) => [name, index]));
    };
    const valid = async () =>
      Object.entries(await built())
        .filter(([, index]) => index.valid)
        .map(([name]) => name)
        .sort();
    const all = [...NAMES].sort();
    /** An index of the migration that a build left invalid, with another definition; it goes with a column of the migration too. */
    const leftover = async (name: string) => {
      await source.query(`DROP INDEX IF EXISTS "${name}"`);
      await expect(
        source.query(`CREATE UNIQUE INDEX CONCURRENTLY "${name}" ON "account_wallet_address" ("script_type")
           WHERE NOT "used"`),
      ).rejects.toThrow('could not create unique index');
    };
    let runner: QueryRunner;

    beforeEach(async () => {
      runner = source.createQueryRunner();
      await source.query(`DELETE FROM "account_wallet"`);
      await source.query(`DELETE FROM "btc_watched_address"`);
      await source.query(`DELETE FROM "btc_wallet_descriptor"`);
      await source.query(`DELETE FROM "account_key_address"`);
      await source.query(`DELETE FROM "account_gap_work"`);
    });

    afterEach(async () => {
      if (runner.isTransactionActive) {
        await runner.rollbackTransaction();
      }
      await runner.release();
    });

    it('commits the run before its work and leaves a transaction open for the runner, up and down', async () => {
      const migration = new DeviceAccountIndexes1799578200000();
      const probe = '00000000-0000-4000-8000-0000000000b1';
      const committed = async () =>
        (await source.query(`SELECT 1 FROM "wallet_account" WHERE "id" = $1`, [probe])).length > 0;
      expect(await valid()).toEqual(all);
      await runner.startTransaction();
      await runner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [probe]);
      await migration.down(runner);
      expect([await committed(), runner.isTransactionActive, await built()]).toEqual([true, true, {}]);
      await runner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [probe]);
      await migration.up(runner);
      expect([await committed(), runner.isTransactionActive, await valid()]).toEqual([false, true, all]);
    });

    it('goes down and up on a database without a row', async () => {
      await down(runner);
      expect(await present(source)).toEqual(ABSENT);
      await up(runner);
      expect(await present(source)).toEqual(PRESENT);
      expect(await valid()).toEqual(all);
      expect(await source.query(`SELECT * FROM "account_key_address"`)).toEqual([]);
      expect(await source.query(`SELECT * FROM "account_gap_work"`)).toEqual([]);
    });

    it('stores the key of every address from before in several batches, and keeps the one that is there', async () => {
      const [first, second] = ['5'.repeat(130), '6'.repeat(130)];
      const count = KEY_ADDRESS_BATCH + 7;
      await down(runner);
      await wallet(
        'b1',
        'wpkh',
        Array.from({ length: count }, (_v, index) => `a${index}`),
      );
      const id = await descriptor('wpkh(first)', first, 'x');
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
         SELECT 'BitcoinRegtest', 'c' || n, $1, 0, n FROM generate_series(1, $2::int) n`,
        [id, count],
      );
      await descriptor('tr(second)', second, 'y');
      // Held by a wallet and derived by a descriptor of another key: the wallet comes first, as in one statement.
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
         VALUES ('BitcoinRegtest', 'a3', $1, 0, 900000)`,
        [id],
      );
      await new DeviceAccounts1799470000000().up(runner);
      const reads: string[] = [];
      const query = runner.query.bind(runner);
      const spy = jest.spyOn(runner, 'query').mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('"batch"')) {
          reads.push(sql);
        }
        return query(sql, params);
      });
      await new DeviceAccountIndexes1799578200000().up(runner);
      spy.mockRestore();
      // Two full or partial batches and the empty one, for each of the two tables.
      expect(reads).toHaveLength(6);
      const stored = await source.query(
        `SELECT "key_id" AS "key", count(*)::int AS "count" FROM "account_key_address" GROUP BY 1 ORDER BY 2, 1`,
      );
      expect(new Map(stored.map((row: { key: string; count: number }) => [row.key, row.count]))).toEqual(
        new Map([
          [accountKeyId('wpkh', 'b1'), count],
          [accountKeyId('wpkh', first), count + 1],
        ]),
      );
      expect((await keys()).a3).toBe(accountKeyId('wpkh', 'b1'));
      expect(await source.query(`SELECT "blockchain", "wallet_account_id" FROM "account_gap_work"`)).toEqual([
        { blockchain: 'BitcoinRegtest', wallet_account_id: ACCOUNT },
      ]);
    }, 60_000);

    it('is repeated after an interruption: its rows stay, an invalid index is built again and a valid one kept', async () => {
      await down(runner);
      await wallet('b2', 'wpkh', ['r1', 'r2']);
      await new DeviceAccounts1799470000000().up(runner);
      const query = runner.query.bind(runner);
      const spy = jest.spyOn(runner, 'query').mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('IDX_account_wallet_address_waiting')) {
          throw new Error('the container stops');
        }
        return query(sql, params);
      });
      await runner.startTransaction();
      await expect(new DeviceAccountIndexes1799578200000().up(runner)).rejects.toThrow('the container stops');
      spy.mockRestore();
      await runner.rollbackTransaction();
      const before = await built();
      expect(Object.keys(before)).toHaveLength(NAMES.indexOf('IDX_account_wallet_address_waiting'));
      await leftover('IDX_account_wallet_address_free');
      expect((await built()).IDX_account_wallet_address_free.valid).toBe(false);
      await new DeviceAccountIndexes1799578200000().up(runner);
      const after = await built();
      expect(await valid()).toEqual(all);
      expect(after.IDX_account_wallet_address_free.definition).not.toContain('UNIQUE');
      for (const name of Object.keys(before)) {
        expect(after[name]).toEqual(before[name]);
      }
      expect(Object.keys(await keys()).sort()).toEqual(['r1', 'r2']);
      expect(await present(source)).toEqual(PRESENT);
      // And once more over a finished one.
      await new DeviceAccountIndexes1799578200000().up(runner);
      expect(await built()).toEqual(after);
    });

    it('leaves nothing behind when the first one goes down after the second did a part of its work', async () => {
      await wallet('b3', 'wpkh', ['p1', 'p2']);
      await leftover('IDX_account_wallet_address_free');
      // The concurrent build of the earlier index, in the `down` of the second one, was interrupted as well.
      await leftover('IDX_account_wallet_address_address');
      await new DeviceAccounts1799470000000().down(runner);
      expect([await present(source), await built()]).toEqual([ABSENT, {}]);
      const [{ definition }] = await source.query(
        `SELECT pg_get_indexdef('"IDX_account_wallet_address_address"'::regclass) AS "definition"`,
      );
      expect(definition).toMatch(/^CREATE INDEX .*\(blockchain, address\)$/);
      await up(runner);
      expect(await present(source)).toEqual(PRESENT);
    });

    it('stops no read and no write of a table while it works', async () => {
      await wallet('b4', 'wpkh', ['l1', 'l2']);
      await new DeviceAccountIndexes1799578200000().down(runner);
      // What the open transaction of a service holds while it reads and writes: the strongest lock it lets others take is
      // the one of a concurrent build.
      const strong: string[] = [];
      const query = runner.query.bind(runner);
      const spy = jest.spyOn(runner, 'query').mockImplementation(async (sql: string, params?: unknown[]) => {
        // Each statement is a transaction of its own, so the locks are read from within it.
        if (sql.startsWith('ALTER TABLE') || sql.includes('"batch"')) {
          await runner.startTransaction();
          const answer = await query(sql, params);
          const rows: { mode: string }[] = await query(
            `SELECT DISTINCT "mode" FROM pg_locks WHERE "pid" = pg_backend_pid() AND "locktype" = 'relation'`,
          );
          strong.push(
            ...rows.map(({ mode }) => mode).filter((mode) => /^(Share|Exclusive|AccessExcl|ShareRow)/.test(mode)),
          );
          await runner.commitTransaction();
          return answer;
        }
        if (/ INDEX /.test(sql)) {
          expect(sql).toContain('CONCURRENTLY');
        }
        return query(sql, params);
      });
      await new DeviceAccountIndexes1799578200000().up(runner);
      spy.mockRestore();
      // `SHARE UPDATE EXCLUSIVE` conflicts with no read and no write of a row.
      expect(new Set(strong)).toEqual(new Set(['ShareUpdateExclusiveLock']));
      expect(await present(source)).toEqual(PRESENT);
    });
  });

  describe('the table locks of the first one', () => {
    const LOCKS = [
      { table: 'btc_utxo', mode: 'ACCESS EXCLUSIVE' },
      { table: 'btc_watched_address', mode: 'SHARE ROW EXCLUSIVE' },
    ] as const;
    let runner: QueryRunner;
    let other: QueryRunner;

    beforeEach(() => {
      runner = source.createQueryRunner();
      other = source.createQueryRunner();
    });

    afterEach(async () => {
      for (const each of [other, runner]) {
        if (each.isTransactionActive) {
          await each.rollbackTransaction();
        }
        await each.release();
      }
    });

    const held = async (): Promise<string[]> =>
      (
        await runner.query(
          `SELECT "relation"::regclass::text AS "table" FROM pg_locks
           WHERE "pid" = pg_backend_pid() AND "mode" IN ('AccessExclusiveLock', 'ShareRowExclusiveLock') ORDER BY 1`,
        )
      ).map((row: { table: string }) => row.table);
    const timeout = async () =>
      (await runner.query(`SELECT current_setting('lock_timeout') AS "value"`))[0].value as string;

    it('are all taken at once, with the earlier lock timeout after them', async () => {
      await runner.startTransaction();
      await runner.query(`SET LOCAL lock_timeout = '7s'`);
      await lockTables(runner, LOCKS);
      expect([await held(), await timeout()]).toEqual([['btc_utxo', 'btc_watched_address'], '7s']);
    });

    it('are given back while another session holds one of the tables, and taken once it ended', async () => {
      await other.startTransaction();
      await other.query(`LOCK TABLE "btc_watched_address" IN ROW EXCLUSIVE MODE`);
      await runner.startTransaction();
      const locking = lockTables(runner, LOCKS);
      // The other session writes the table the migration had already: it waits for one attempt at most, in no circle.
      await pollUntil(
        async () =>
          (
            await source.query(
              `SELECT 1 FROM pg_locks WHERE "relation" = 'btc_watched_address'::regclass AND NOT "granted"`,
            )
          ).length > 0,
      );
      await other.query(`DELETE FROM "btc_utxo"`);
      await other.commitTransaction();
      await locking;
      expect(await held()).toEqual(['btc_utxo', 'btc_watched_address']);
    });

    it('fail the migration after the last attempt, and at once for another error', async () => {
      await other.startTransaction();
      await other.query(`LOCK TABLE "btc_watched_address" IN ROW EXCLUSIVE MODE`);
      await runner.startTransaction();
      await expect(lockTables(runner, LOCKS, 2)).rejects.toThrow('lock timeout');
      expect(await held()).toEqual([]);
      const spy = jest.spyOn(runner, 'query');
      await expect(lockTables(runner, [{ table: 'no_table', mode: 'ACCESS EXCLUSIVE' }])).rejects.toThrow('no_table');
      expect(spy.mock.calls.filter(([sql]) => sql.startsWith('LOCK TABLE'))).toHaveLength(1);
      spy.mockRestore();
    });

    it('are none without a transaction', async () => {
      await lockTables(runner, LOCKS);
      expect(await held()).toEqual([]);
      // Below the second after which Postgres looks for a deadlock, so none is ever found.
      const [{ ms }] = await source.query(
        `SELECT (extract(epoch FROM current_setting('deadlock_timeout')::interval) * 1000)::int AS "ms"`,
      );
      expect(TABLE_LOCK_TIMEOUT_MS).toBeLessThan(ms);
    });
  });
});
