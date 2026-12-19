import { Pool } from 'pg';
import { DataSource } from 'typeorm';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { SyncDatabase } from '../../../src/sync/database';
import { SparkAddressStore } from '../../../src/sync/spark/spark-address-store';
import { KEY_2G, KEY_G } from '../../spark-address.fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000b2';
const DOMAIN = 'dfx.swiss';
const NAME_G = 'f37ee27f7d3264c7';
const NAME_2G = 'd5df6289b690fa02';

/**
 * The statements of the job spark.address on `spark_lightning_address` (migration 1799240000000-SparkLightningAddress),
 * run as `wallet_sync`: its grants (read, insert, update) are enough, and the states and next attempts are the ones of
 * docs/lightning-address.md, sections 6 and 7.
 */
describe('SparkAddressStore as wallet_sync', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let store: SparkAddressStore;

  /** Seconds from now to the row's next attempt, rounded; null without one. */
  async function nextAttemptIn(id: string): Promise<number | null> {
    const [row] = await owner.query(
      `SELECT round(extract(epoch FROM "next_attempt_at" - now()))::int AS "seconds" FROM spark_lightning_address WHERE id = $1`,
      [id],
    );
    return row.seconds;
  }

  async function columns(id: string) {
    const [row] = await owner.query(
      `SELECT "wallet_account_id", "status", "error_code", "attempts", "registered_at" IS NOT NULL AS "registered"
       FROM spark_lightning_address WHERE id = $1`,
      [id],
    );
    return row;
  }

  async function makeDue(id: string) {
    await owner.query(
      `UPDATE spark_lightning_address SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
  }

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1), ($2)', [ACCOUNT, OTHER]);
    db = new SyncDatabase(new Pool({ connectionString: testDatabaseUrl(), max: 1 }));
    await db.query(`SET ROLE "${SYNC_ROLE}"`);
    store = new SparkAddressStore(db);
  });

  afterAll(async () => {
    await db?.close();
    await owner?.destroy();
  });

  afterEach(async () => {
    await owner.query('DELETE FROM spark_lightning_address');
  });

  it('inserts the row of an identity once, as requested and due, and reads it by domain and identity', async () => {
    expect(await store.row(DOMAIN, KEY_G)).toBeUndefined();
    await store.insert(ACCOUNT, KEY_G, DOMAIN, NAME_G);
    // A second insert (another run) changes nothing.
    await store.insert(OTHER, KEY_G, DOMAIN, NAME_2G);
    const row = await store.row(DOMAIN, KEY_G);
    expect(row).toEqual({
      id: expect.any(String),
      accountId: ACCOUNT,
      name: NAME_G,
      status: 'requested',
      errorCode: null,
      due: true,
    });
    expect(await store.row('example.com', KEY_G)).toBeUndefined();
  });

  it('moves the row to another account', async () => {
    await store.insert(ACCOUNT, KEY_G, DOMAIN, NAME_G);
    const { id } = (await store.row(DOMAIN, KEY_G))!;
    await store.moveTo(id, OTHER);
    expect((await store.row(DOMAIN, KEY_G))?.accountId).toBe(OTHER);
  });

  it('claims a due attempt once, with the backoff of section 6 as its next attempt', async () => {
    await store.insert(ACCOUNT, KEY_G, DOMAIN, NAME_G);
    const { id } = (await store.row(DOMAIN, KEY_G))!;
    expect(await store.claim(id)).toBe(true);
    expect(await nextAttemptIn(id)).toBe(60);
    expect((await store.row(DOMAIN, KEY_G))?.due).toBe(false);
    // Not due: a second run claims nothing.
    expect(await store.claim(id)).toBe(false);
    const delays: number[] = [];
    for (let attempt = 2; attempt <= 7; attempt++) {
      await makeDue(id);
      expect(await store.claim(id)).toBe(true);
      delays.push((await nextAttemptIn(id)) as number);
    }
    expect(delays).toEqual([120, 240, 480, 960, 1800, 1800]);
    expect(await columns(id)).toMatchObject({ attempts: 7, status: 'requested' });
    // A row that has failed for weeks: 2 to the power of its attempts would leave the double precision range.
    await owner.query(`UPDATE spark_lightning_address SET attempts = 2000 WHERE id = $1`, [id]);
    await makeDue(id);
    expect(await store.claim(id)).toBe(true);
    expect(await nextAttemptIn(id)).toBe(1800);
  });

  it('registers a claimed row and never claims it again', async () => {
    await store.insert(ACCOUNT, KEY_G, DOMAIN, NAME_G);
    const { id } = (await store.row(DOMAIN, KEY_G))!;
    await store.claim(id);
    await store.registered(id);
    expect(await columns(id)).toMatchObject({ status: 'registered', error_code: null, registered: true });
    expect(await nextAttemptIn(id)).toBeNull();
    expect((await store.row(DOMAIN, KEY_G))?.due).toBe(true);
    expect(await store.claim(id)).toBe(false);
    // A registered row is not failed afterwards.
    await store.failed(id, 'server-error', 'backoff');
    expect((await columns(id)).status).toBe('registered');
  });

  it('fails a claimed row with its code: after the backoff, after a day, or never', async () => {
    await store.insert(ACCOUNT, KEY_G, DOMAIN, NAME_G);
    const { id } = (await store.row(DOMAIN, KEY_G))!;

    await store.claim(id);
    await store.failed(id, 'unreachable', 'backoff');
    expect(await columns(id)).toMatchObject({ status: 'failed', error_code: 'unreachable' });
    expect(await nextAttemptIn(id)).toBe(60);
    expect(await store.claim(id)).toBe(false);

    // Due again: the failed row is claimed as requested, its code cleared.
    await makeDue(id);
    expect(await store.claim(id)).toBe(true);
    expect(await columns(id)).toMatchObject({ status: 'requested', error_code: null, attempts: 2 });
    await store.failed(id, 'rate-limited', 'day');
    expect(await nextAttemptIn(id)).toBe(24 * 3600);

    await makeDue(id);
    expect(await store.claim(id)).toBe(true);
    await store.failed(id, 'name-taken', 'never');
    expect(await columns(id)).toMatchObject({ status: 'failed', error_code: 'name-taken' });
    expect(await nextAttemptIn(id)).toBeNull();
    // `name-taken` is never claimed again, also when due.
    expect((await store.row(DOMAIN, KEY_G))?.due).toBe(true);
    expect(await store.claim(id)).toBe(false);
  });

  it('keeps a second identity with a colliding name requested until it fails, never by a failed insert', async () => {
    await store.insert(ACCOUNT, KEY_G, DOMAIN, NAME_G);
    await store.insert(OTHER, KEY_2G, DOMAIN, NAME_G);
    const first = (await store.row(DOMAIN, KEY_G))!;
    const second = (await store.row(DOMAIN, KEY_2G))!;
    await store.claim(first.id);
    await store.registered(first.id);
    await store.claim(second.id);
    await store.failed(second.id, 'name-taken', 'never');
    expect(await columns(second.id)).toMatchObject({ status: 'failed', error_code: 'name-taken' });
    // The partial unique index keeps two registered rows of one name apart.
    await owner.query(`UPDATE spark_lightning_address SET status = 'requested', next_attempt_at = NULL WHERE id = $1`, [
      second.id,
    ]);
    await expect(store.registered(second.id)).rejects.toThrow(/UQ_spark_lightning_address_registered_name/);
  });
});
