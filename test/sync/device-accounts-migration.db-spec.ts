import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../src/bitcoin/bitcoin-network';
import { accountKeyId, descriptorAccountKey, parseWalletDescriptor } from '../../src/bitcoin/chain/wallet-descriptor';
import { XPUB_GAP_LIMIT } from '../../src/bitcoin/chain/xpub-wallet';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { DeviceAccounts1799470000000 } from '../../src/migrations/1799470000000-DeviceAccounts';
import { syncAddressKeys } from '../../src/sync/bitcoin/address-keys';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { extendWalletGaps } from '../../src/sync/bitcoin/wallet-gaps';
import { SyncDatabase } from '../../src/sync/database';
import { testAccount } from './support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from './support/database';
import { MemoryLogger } from './support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const WALLET = '00000000-0000-4000-8000-0000000000e2';

const present = async (source: DataSource) => {
  const [row] = await source.query(
    `SELECT to_regclass('account_wallet_binding') IS NOT NULL AS "binding",
            to_regclass('key_proof_challenge') IS NOT NULL AS "challenge",
            to_regclass('account_gap_work') IS NOT NULL AS "gapWork",
            to_regclass('address_request_work') IS NOT NULL AS "requestWork",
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
             WHERE "tgname" IN ('wallet_address_synced', 'account_key_address_wallet', 'account_key_address_watched')
               OR "tgname" LIKE 'wallet_view_%' OR "tgname" LIKE 'address_requested%') AS "triggers",
            (SELECT count(*)::int FROM pg_proc
             WHERE "proname" LIKE 'wallet_address_%' OR "proname" LIKE 'account_key_%'
               OR "proname" LIKE 'wallet_view_%' OR "proname" LIKE 'address_requested%'
               OR "proname" = 'bitcoin_payment_addresses') AS "functions"`,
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

describe('migration DeviceAccounts1799470000000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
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

  it('takes only a nonce of 32 lower-case hex characters', async () => {
    const insert = (nonce: string) =>
      source.query(
        `INSERT INTO "key_proof_challenge" ("wallet_account_id", "blockchain", "descriptor", "nonce", "expires_at")
         VALUES ($1, 'BitcoinRegtest', 'wpkh(key)', $2, now())`,
        [ACCOUNT, nonce],
      );
    await insert('0a'.repeat(16));
    await expect(insert('0A'.repeat(16))).rejects.toThrow('CHK_key_proof_challenge_nonce');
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
      await new DeviceAccounts1799470000000().down(runner);
      expect(await present(source)).toEqual({
        binding: false,
        challenge: false,
        gapWork: false,
        requestWork: false,
        columns: 0,
        indexes: 0,
        earlierIndex: true,
        keyAddresses: false,
        triggers: 0,
        functions: 0,
      });
      const key = '3'.repeat(130);
      await wallet('k4', 'wpkh', ['w4', 'w5']);
      await descriptor('wpkh(three)', key, 'd4');
      await descriptor('tr(four)', '4'.repeat(130), 'd5');
      await new DeviceAccounts1799470000000().up(runner);
      expect(await present(source)).toEqual({
        binding: true,
        challenge: true,
        gapWork: true,
        requestWork: true,
        columns: 16,
        indexes: 11,
        earlierIndex: false,
        keyAddresses: true,
        triggers: 20,
        functions: 22,
      });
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
      await new DeviceAccounts1799470000000().down(runner);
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
      await new DeviceAccounts1799470000000().up(runner);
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
    } finally {
      await runner.release();
      await syncDb.close();
    }
  });
});
