import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { JobStateStore } from '../../src/sync/job-state.store';
import { fixtureAccountKeySql } from './support/chain-fixtures';
import { freshSchema, syncDatabase } from './support/database';

/** Runs `sql` as `role` in a transaction that is rolled back; answers the error message or 'ok'. */
async function asRole(source: DataSource, role: string, sql: string): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    await runner.query(`SET LOCAL ROLE "${role}"`);
    await runner.query(sql);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

describe('sync schema and database roles', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(() => source.destroy());

  it('creates the two roles without login', async () => {
    const roles = await source.query(
      `SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ($1, $2) ORDER BY rolname`,
      [API_ROLE, SYNC_ROLE],
    );
    expect(roles).toEqual([
      { rolname: 'wallet_api', rolcanlogin: false },
      { rolname: 'wallet_sync', rolcanlogin: false },
    ]);
  });

  it('lets only the sync service write sync_job_state', async () => {
    const insert = `INSERT INTO "sync_job_state" ("job") VALUES ('x')`;
    expect(await asRole(source, SYNC_ROLE, insert)).toBe('ok');
    expect(await asRole(source, API_ROLE, insert)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "sync_job_state"')).toBe('ok');
  });

  it('keeps the sync service out of the tables of the endpoints', async () => {
    for (const table of ['wallet_account', 'passkey_credential', 'bitcoin_prepared_payment']) {
      expect(await asRole(source, SYNC_ROLE, `SELECT * FROM "${table}"`)).toContain('permission denied');
      expect(await asRole(source, API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
    }
    expect(await asRole(source, API_ROLE, `DELETE FROM "passkey_challenge"`)).toBe('ok');
  });

  it('lets only wallet-api record and count the passkey begins of its clients', async () => {
    const record = `INSERT INTO "passkey_ceremony_begin" ("client_key", "expires_at") VALUES ('k', now())`;
    expect(await asRole(source, API_ROLE, record)).toBe('ok');
    expect(await asRole(source, API_ROLE, `SELECT count(*) FROM "passkey_ceremony_begin"`)).toBe('ok');
    expect(await asRole(source, API_ROLE, `DELETE FROM "passkey_ceremony_begin"`)).toBe('ok');
    expect(await asRole(source, API_ROLE, `UPDATE "passkey_ceremony_begin" SET "expires_at" = now()`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, SYNC_ROLE, record)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, `SELECT * FROM "passkey_ceremony_begin"`)).toContain('permission denied');
  });

  it('lets the sync service write the synced Bitcoin rows and wallet-api only read them', async () => {
    for (const table of ['btc_chain_tip', 'btc_fee_estimate', 'btc_block', 'btc_transaction', 'btc_utxo']) {
      expect(await asRole(source, SYNC_ROLE, `DELETE FROM "${table}"`)).toBe('ok');
      expect(await asRole(source, API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      expect(await asRole(source, API_ROLE, `DELETE FROM "${table}"`)).toContain('permission denied');
    }
    expect(
      await asRole(
        source,
        API_ROLE,
        `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "synced_at") VALUES ('Bitcoin', 1, 'x', now())`,
      ),
    ).toContain('permission denied');
  });

  it('lets wallet-api request addresses and descriptors, and the sync service work them off', async () => {
    const insertAddress = `INSERT INTO "btc_watched_address" ("blockchain", "address", "last_requested_at")
      VALUES ('BitcoinRegtest', 'bcrt1qexample', now())`;
    expect(await asRole(source, API_ROLE, insertAddress)).toBe('ok');
    expect(
      await asRole(
        source,
        API_ROLE,
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "status") VALUES ('BitcoinRegtest', 'x', 'synced')`,
      ),
    ).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `UPDATE "btc_watched_address" SET "last_requested_at" = now()`)).toBe('ok');
    expect(await asRole(source, API_ROLE, `UPDATE "btc_watched_address" SET "status" = 'synced'`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, SYNC_ROLE, insertAddress)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_watched_address" SET "status" = 'synced'`)).toBe('ok');
    // The sync service stops watching expired requested addresses; wallet-api never deletes one.
    expect(await asRole(source, SYNC_ROLE, `DELETE FROM "btc_watched_address"`)).toBe('ok');
    expect(await asRole(source, API_ROLE, `DELETE FROM "btc_watched_address"`)).toContain('permission denied');
    // The quarantine of an address is the sync service's; wallet-api only reads it.
    const quarantine = `UPDATE "btc_watched_address" SET "failed_attempts" = 1, "next_retry_at" = now()`;
    expect(await asRole(source, SYNC_ROLE, quarantine)).toBe('ok');
    expect(await asRole(source, API_ROLE, quarantine)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, `SELECT "failed_attempts", "next_retry_at" FROM "btc_watched_address"`)).toBe(
      'ok',
    );
    expect(
      await asRole(
        source,
        API_ROLE,
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "next_retry_at") VALUES ('BitcoinRegtest', 'y', now())`,
      ),
    ).toContain('permission denied');

    // The requests of the accounts: wallet-api adds and renews them, the sync service deletes the expired ones.
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ('00000000-0000-4000-8000-0000000000e1')`);
    const insertRequest = `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
      VALUES ('BitcoinRegtest', '00000000-0000-4000-8000-0000000000e1', 'bcrt1qexample')`;
    expect(await asRole(source, API_ROLE, insertRequest)).toBe('ok');
    expect(await asRole(source, API_ROLE, `UPDATE "btc_address_request" SET "last_requested_at" = now()`)).toBe('ok');
    expect(await asRole(source, API_ROLE, `UPDATE "btc_address_request" SET "first_requested_at" = now()`)).toBe('ok');
    expect(await asRole(source, API_ROLE, `UPDATE "btc_address_request" SET "address" = 'x'`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, API_ROLE, `DELETE FROM "btc_address_request"`)).toContain('permission denied');
    // It also asks for the addresses it adds to an `xpub` wallet whose scan goes on (job `.gaps`).
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_address_request" SET "last_requested_at" = now()`)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_address_request" SET "address" = 'x'`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, SYNC_ROLE, `DELETE FROM "btc_address_request"`)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, insertRequest)).toBe('ok');

    // The owner of an address: wallet-api records the account of the first signed spend submit verified, once; nobody
    // changes or deletes it.
    const insertOwner = `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id")
      VALUES ('BitcoinRegtest', 'bcrt1qowned', '00000000-0000-4000-8000-0000000000e1')`;
    expect(await asRole(source, API_ROLE, insertOwner)).toBe('ok');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "btc_address_owner"')).toBe('ok');
    for (const role of [API_ROLE, SYNC_ROLE]) {
      expect(await asRole(source, role, `UPDATE "btc_address_owner" SET "wallet_account_id" = NULL`)).toContain(
        'permission denied',
      );
      expect(await asRole(source, role, `DELETE FROM "btc_address_owner"`)).toContain('permission denied');
    }
    expect(await asRole(source, SYNC_ROLE, insertOwner)).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, 'SELECT * FROM "btc_address_owner"')).toBe('ok');

    // The last turn of each account on probation is the sync service's alone.
    const insertTurn = `INSERT INTO "btc_probe_turn" ("blockchain", "wallet_account_id")
      VALUES ('BitcoinRegtest', '00000000-0000-4000-8000-0000000000e1')`;
    expect(await asRole(source, SYNC_ROLE, insertTurn)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_probe_turn" SET "taken_at" = now()`)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, 'SELECT * FROM "btc_probe_turn"')).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `DELETE FROM "btc_probe_turn"`)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, insertTurn)).toContain('permission denied');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "btc_probe_turn"')).toContain('permission denied');

    const insertDescriptor = `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key")
      VALUES ('Bitcoin', 'd', repeat('a', 130))`;
    expect(await asRole(source, API_ROLE, insertDescriptor)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, insertDescriptor)).toContain('permission denied');
    // The account key is required, hex of chain code and public key, and one row per blockchain and account key.
    expect(
      await asRole(
        source,
        API_ROLE,
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor") VALUES ('Bitcoin', 'd')`,
      ),
    ).toContain('null value in column "account_key"');
    expect(
      await asRole(
        source,
        API_ROLE,
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key") VALUES ('Bitcoin', 'd', 'tpub')`,
      ),
    ).toContain('CHK_btc_wallet_descriptor_account_key');
    expect(
      await asRole(
        source,
        API_ROLE,
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key")
         VALUES ('Bitcoin', 'd', repeat('a', 130)), ('Bitcoin', 'e', repeat('a', 130))`,
      ),
    ).toContain('UQ_btc_wallet_descriptor_account_key');
    for (const role of [API_ROLE, SYNC_ROLE]) {
      expect(
        await asRole(source, role, `UPDATE "btc_wallet_descriptor" SET "account_key" = repeat('b', 130)`),
      ).toContain('permission denied');
    }
    // wallet-api inserts only the request columns; the gap limit and the scan state are the sync service's.
    for (const column of ['gap_limit', 'next_receive_index', 'next_change_index', 'scanned_at', 'last_error']) {
      const value = column === 'scanned_at' ? 'now()' : column === 'last_error' ? `'x'` : '1000';
      expect(
        await asRole(
          source,
          API_ROLE,
          `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "${column}") VALUES ('Bitcoin', 'e', ${value})`,
        ),
      ).toContain('permission denied');
    }
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_wallet_descriptor" SET "next_receive_index" = 5`)).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_wallet_descriptor" SET "descriptor" = 'x'`)).toContain(
      'permission denied',
    );
    expect(await asRole(source, API_ROLE, `UPDATE "btc_wallet_descriptor" SET "scanned_at" = now()`)).toContain(
      'permission denied',
    );
  });

  it('records job state through the sync service', async () => {
    const db = syncDatabase();
    try {
      const store = new JobStateStore(db);
      await store.recordRun('database');
      await store.recordFailure('database', new Error('down'));
      let [row] = await db.query(`SELECT * FROM "sync_job_state" WHERE "job" = 'database'`);
      expect(row).toMatchObject({ last_error: 'Error: down', last_success_at: null });
      await store.recordSuccess('database', 1.5);
      [row] = await db.query(`SELECT * FROM "sync_job_state" WHERE "job" = 'database'`);
      expect(row).toMatchObject({ last_error: null, last_error_at: null, lag_seconds: 1.5 });
      expect(row.last_success_at).toBeInstanceOf(Date);
      await store.recordSuccess('fresh', null);
      await store.recordFailure('failed-first', 'x');
      expect(await db.query(`SELECT "job" FROM "sync_job_state" ORDER BY "job"`)).toEqual([
        { job: 'database' },
        { job: 'failed-first' },
        { job: 'fresh' },
      ]);
    } finally {
      await db.close();
    }
  });

  it('keeps only the owners that spent from their address, and unlinks their addresses from other descriptors', async () => {
    // BtcProbeTurn and every later migration are undone by name, then ProvenAddressOwner.
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'BtcProbeTurn%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await source.query(`SELECT to_regclass('passkey_ceremony_begin') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('btc_probe_turn') AS t`)).toEqual([{ t: null }]);
    await source.undoLastMigration();
    expect(await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'ProvenAddressOwner%'`)).toEqual([]);
    const [first, second] = ['00000000-0000-4000-8000-0000000000e4', '00000000-0000-4000-8000-0000000000e5'];
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [first, second]);
    const descriptor = async (account: string, key: string) =>
      (
        await source.query(
          `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
           VALUES ('BitcoinRegtest', $1, $2, ${fixtureAccountKeySql('$2')}) RETURNING "id"`,
          [account, `wpkh([00000000/84h/1h/0h]${key}/<0;1>/*)`],
        )
      )[0].id as string;
    const theirs = await descriptor(second, 'tpubtheirs');
    const own = await descriptor(first, 'tpubown');
    // Address, descriptor it is linked to, owner (the first account that asked for it, under the rule before).
    const rows: Array<[string, string | null, string]> = [
      // `first` spent from it; `second` registered a descriptor that derives it: unlinked, stays `first`'s.
      ['spent', theirs, first],
      // `first` spent from it, and it is derived from `first`'s own descriptor: untouched.
      ['agreed', own, first],
      // `second` only asked for an address of `first`'s descriptor: its owner row goes, the descriptor keeps it.
      ['asked', own, second],
      // `first` only asked for it: the owner row goes, the address is nobody's until a submit proves its key.
      ['requested', null, first],
      // `second` spent from an address `first` asked for first: `first`'s owner row goes as well.
      ['spent-by-other', null, first],
      // `first` spent from it and the network took the transaction (`broadcast`): stays `first`'s.
      ['broadcast', null, first],
      // `first`'s transactions from these were never accepted by the network (`rejected`, `queued`): rows from before
      // submit verified signatures may carry a junk signature, so they prove nothing and the owner rows go.
      ['rejected', null, first],
      ['queued', null, first],
    ];
    for (const [index, [address, descriptorId, ownerAccount]] of rows.entries()) {
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
         VALUES ('BitcoinRegtest', $1, $2::uuid, CASE WHEN $2::uuid IS NULL THEN NULL ELSE 0 END,
           CASE WHEN $2::uuid IS NULL THEN NULL ELSE $3::int END)`,
        [address, descriptorId, index],
      );
      await source.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ('BitcoinRegtest', $1, $2)`,
        [address, ownerAccount],
      );
    }
    // The transactions submit queued, with what became of them since.
    const outgoing = (byte: string, account: string, inputs: string[], status: string) =>
      source.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
           "amount", "fee", "destination", "status")
         VALUES ('BitcoinRegtest', $1, $2, '00', $3, 1, 1, 'x', $4)`,
        [
          byte.repeat(64),
          account,
          JSON.stringify(inputs.map((address) => ({ txid: 'cd'.repeat(32), vout: 0, value: 2, address }))),
          status,
        ],
      );
    await outgoing('a', first, ['spent', 'agreed'], 'confirmed');
    await outgoing('b', second, ['spent-by-other'], 'confirmed');
    await outgoing('c', first, ['broadcast'], 'broadcast');
    await outgoing('d', first, ['rejected'], 'rejected');
    await outgoing('e', first, ['queued'], 'queued');
    await source.runMigrations();
    expect(
      await source.query(
        `SELECT w."address", w."descriptor_id", w."chain", w."derivation_index", o."wallet_account_id" AS "owner"
         FROM "btc_watched_address" w
         LEFT JOIN "btc_address_owner" o ON o."blockchain" = w."blockchain" AND o."address" = w."address"
         ORDER BY w."address"`,
      ),
    ).toEqual([
      { address: 'agreed', descriptor_id: own, chain: 0, derivation_index: 1, owner: first },
      { address: 'asked', descriptor_id: own, chain: 0, derivation_index: 2, owner: null },
      { address: 'broadcast', descriptor_id: null, chain: null, derivation_index: null, owner: first },
      { address: 'queued', descriptor_id: null, chain: null, derivation_index: null, owner: null },
      { address: 'rejected', descriptor_id: null, chain: null, derivation_index: null, owner: null },
      { address: 'requested', descriptor_id: null, chain: null, derivation_index: null, owner: null },
      { address: 'spent', descriptor_id: null, chain: null, derivation_index: null, owner: first },
      { address: 'spent-by-other', descriptor_id: null, chain: null, derivation_index: null, owner: null },
    ]);
    await source.query(`DELETE FROM "btc_outgoing_transaction"`);
    await source.query(`DELETE FROM "btc_watched_address"`);
    await source.query(`DELETE FROM "btc_wallet_descriptor"`);
    await source.query(`DELETE FROM "wallet_account" WHERE "id" = ANY($1::uuid[])`, [[first, second]]);
  });

  it('carries the requests of the addresses watched before over to btc_address_request', async () => {
    // Back to the state before that migration: it and every later one are undone, the later ones by name.
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'BtcProbeTurn%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await source.query(`SELECT to_regclass('"IDX_bitcoin_prepared_payment_unsubmitted_expires"') AS t`)).toEqual(
      [{ t: null }],
    );
    expect(await source.query(`SELECT to_regclass('passkey_ceremony_begin') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('btc_probe_turn') AS t`)).toEqual([{ t: null }]);
    await source.undoLastMigration();
    expect(await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'ProvenAddressOwner%'`)).toEqual([]);
    await source.undoLastMigration();
    expect(await source.query(`SELECT to_regclass('btc_address_request') AS t`)).toEqual([{ t: null }]);
    const account = '00000000-0000-4000-8000-0000000000e2';
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [account]);
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "first_requested_at",
         "last_requested_at")
       VALUES ('BitcoinRegtest', 'requested', $1, '2026-11-01T00:00:00Z', '2026-11-20T00:00:00Z'),
              ('BitcoinRegtest', 'first-only', $1, '2026-11-02T00:00:00Z', NULL),
              ('BitcoinRegtest', 'no-account', NULL, '2026-11-03T00:00:00Z', NULL)`,
      [account],
    );
    // Another account prepared a payment from `requested` with change to `first-only` (and a destination nobody
    // watches).
    const other = '00000000-0000-4000-8000-0000000000e3';
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [other]);
    await source.query(
      `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
         "amount", "fee", "fee_rate", "expires_at", "created_at")
       VALUES ($1, 'BitcoinRegtest', $2, 'x', $3, $4, 1, 1, 1, now(), '2026-11-25T00:00:00Z')`,
      [
        other,
        'ab'.repeat(32),
        JSON.stringify([{ txid: 'cd'.repeat(32), vout: 0, value: 2, address: 'requested' }]),
        JSON.stringify([
          { address: 'destination', value: 1, kind: 'destination' },
          { address: 'first-only', value: 1, kind: 'change' },
        ]),
      ],
    );
    // The network took a transaction of `account` from both, so the owners carried over stay (ProvenAddressOwner).
    await source.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "status")
       VALUES ('BitcoinRegtest', $1, $2, '00', $3, 1, 1, 'x', 'broadcast')`,
      [
        'ef'.repeat(32),
        account,
        JSON.stringify(
          ['requested', 'first-only'].map((address) => ({ txid: 'cd'.repeat(32), vout: 0, value: 2, address })),
        ),
      ],
    );
    await source.runMigrations();
    expect(
      await source.query(
        `SELECT "address", "wallet_account_id", "first_requested_at", "last_requested_at" FROM "btc_address_request"
         WHERE "wallet_account_id" = $1 ORDER BY "address"`,
        [other],
      ),
    ).toEqual(
      ['first-only', 'requested'].map((address) => ({
        address,
        wallet_account_id: other,
        first_requested_at: new Date('2026-11-25T00:00:00Z'),
        last_requested_at: new Date('2026-11-25T00:00:00Z'),
      })),
    );
    expect(
      await source.query(
        `SELECT "address", "wallet_account_id", "first_requested_at", "last_requested_at" FROM "btc_address_request"
         WHERE "wallet_account_id" = $1 ORDER BY "address"`,
        [account],
      ),
    ).toEqual([
      {
        address: 'first-only',
        wallet_account_id: account,
        first_requested_at: new Date('2026-11-02T00:00:00Z'),
        last_requested_at: new Date('2026-11-02T00:00:00Z'),
      },
      {
        address: 'requested',
        wallet_account_id: account,
        first_requested_at: new Date('2026-11-01T00:00:00Z'),
        last_requested_at: new Date('2026-11-20T00:00:00Z'),
      },
    ]);
    // The owners are the accounts the watch rows name; an address no account asked for has none.
    expect(
      await source.query(
        `SELECT "address", "wallet_account_id", "created_at" FROM "btc_address_owner" ORDER BY "address"`,
      ),
    ).toEqual([
      { address: 'first-only', wallet_account_id: account, created_at: new Date('2026-11-02T00:00:00Z') },
      { address: 'requested', wallet_account_id: account, created_at: new Date('2026-11-01T00:00:00Z') },
    ]);
    await source.query(`DELETE FROM "btc_outgoing_transaction"`);
    await source.query(`DELETE FROM "btc_watched_address"`);
    await source.query(`DELETE FROM "wallet_account" WHERE "id" = ANY($1::uuid[])`, [[account, other]]);
  });

  it('looks watched addresses up through a hash index, which its migration drops and creates again', async () => {
    const index = () =>
      source.query(`SELECT "indexdef" FROM pg_indexes WHERE "indexname" = 'IDX_btc_watched_address_address'`);
    const created = [
      {
        indexdef: 'CREATE INDEX "IDX_btc_watched_address_address" ON public.btc_watched_address USING hash (address)',
      },
    ];
    expect(await index()).toEqual(created);
    // It and every later migration are undone.
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'WatchedAddressLookup%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await index()).toEqual([]);
    await source.runMigrations();
    expect(await index()).toEqual(created);
  });

  it('migrates down and up again', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SyncJobState%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await source.query(`SELECT to_regclass('sync_job_state') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('btc_utxo') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('price_point') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('btc_address_request') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('btc_address_owner') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('btc_probe_turn') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT to_regclass('passkey_ceremony_begin') AS t`)).toEqual([{ t: null }]);
    expect(await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'WatchedAddressQuarantine%'`)).toEqual([]);
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "wallet_account"')).toContain('permission denied');
    await source.runMigrations();
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "wallet_account"')).toBe('ok');
  });
});
