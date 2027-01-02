import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { MAINNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { ContactsLimiter } from '../../src/contacts/contacts.limiter';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../../src/live-events/live-events.channel';
import { LiveEventAccounts } from '../../src/live-events/live-event-accounts';
import { LiveEventsHub } from '../../src/live-events/live-events.hub';
import { poolConnectionSource } from '../../src/live-events/live-events.listener';
import { LiveSink } from '../../src/live-events/live-events.stream';
import {
  CONTACT_CHANGED_FUNCTION,
  CONTACT_LIVE_TRIGGERS,
  ContactLiveEvents1799561300000,
} from '../../src/migrations/1799561300000-ContactLiveEvents';
import { AssetStateStore } from '../../src/prices/asset-states';
import { p2wpkh } from '../bitcoin-fixtures';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import { Answer, contactsApp, request } from './contacts.fixtures';

// CONTRIBUTING.md "Password accounts are equal to PRF accounts": the session `one` is of a PRF account and `two` of a
// password account, and both get the event alike.
const PRF = '00000000-0000-4000-8000-0000000000e6';
const PASSWORD = '00000000-0000-4000-8000-0000000000e7';
const SESSIONS = { one: PRF, two: PASSWORD };
const ACCOUNTS = { one: PRF, two: PASSWORD };
const UNKNOWN = '00000000-0000-4000-8000-0000000000ff';
/** The channel of the test's own markers (`settle`). */
const MARKERS = 'contact_live_events_test_marker';

const address = (seed: number) => p2wpkh(seed, MAINNET_PARAMS);
const contact = (name: string, ...seeds: number[]) => ({
  name,
  addresses: seeds.map((seed) => ({ address: address(seed) })),
});

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

/**
 * The live event of the contact book on Postgres (migration `1799561300000-ContactLiveEvents`; README, "Live events"
 * and "Contacts"): every write of the routes that changes a contact sends `NOTIFY wallet_account_changed,
 * '<account>:contacts'` once, in its transaction and as the role that writes in production; a refused write and a read
 * send nothing. Needs SYNC_TEST_DATABASE_URL (`npm run test:sync`), a database the test wipes.
 */
describe('the live event of the contact book on Postgres', () => {
  let owner: DataSource;
  let api: DataSource;
  let sync: DataSource;
  let app: INestApplication;
  let baseUrl: string;
  let listen: Client;
  let received: string[] = [];
  let markersSent = 0;
  let lastMarker = 0;

  const get = (token = 'one') => request(baseUrl, 'GET', '', undefined, token);
  const post = (path: string, body?: unknown, token = 'one') => request(baseUrl, 'POST', path, body, token);
  const outcome = ({ status, body }: Answer) => (status < 400 ? status : `${status} ${body.code}`);

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    sync = new DataSource({ type: 'postgres', url: roleUrl(SYNC_ROLE) });
    await sync.initialize();
    ({ app, baseUrl } = await contactsApp({ sessions: SESSIONS, dataSource: api }));
    listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ channel, payload }) => {
      if (channel === MARKERS) {
        lastMarker = Number(payload);
      } else {
        received.push(payload ?? '');
      }
    });
    await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    await listen.query(`LISTEN "${MARKERS}"`);
  }, 60_000);

  afterAll(async () => {
    await listen?.end();
    await app?.close();
    await sync?.destroy();
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    // Every test has the whole budget.
    jest.spyOn(app.get(ContactsLimiter), 'take').mockReturnValue(undefined);
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password')`, [
      PRF,
      PASSWORD,
    ]);
  });

  /**
   * Waits until the notifications of committed writes arrived on the listening connection: Postgres delivers
   * notifications in the order of the commits, so they are all there once a marker sent after them is. It has no
   * deadline of its own and ends with the test (test/support/poll.ts); call it only inside a test body.
   */
  async function settle(): Promise<void> {
    const marker = ++markersSent;
    await listen.query('SELECT pg_notify($1, $2)', [MARKERS, String(marker)]);
    await pollUntil(() => lastMarker >= marker);
  }

  /** The notifications `write` caused, in order, and what `write` answered. */
  async function notified<T>(write: () => Promise<T>): Promise<{ sent: string[]; answer: T }> {
    // The notifications of the test's own setup writes come first.
    await settle();
    received = [];
    const answer = await write();
    await settle();
    return { sent: [...received], answer };
  }

  it.each(['one', 'two'] as const)(
    'tells the account of the session %s once of a contact created, changed and deleted',
    async (token) => {
      const event = [`${ACCOUNTS[token]}:contacts`];

      // A contact with several addresses is several rows and one event.
      const created = await notified(() => post('', contact('Alice', 1, 2, 3), token));
      expect(created.answer.status).toBe(201);
      expect(created.sent).toEqual(event);
      const id = created.answer.body.id as string;

      const renamed = await notified(() => post(`/${id}`, { name: 'Alice B.' }, token));
      expect(renamed.answer.status).toBe(200);
      expect(renamed.sent).toEqual(event);

      const moved = await notified(() => post(`/${id}`, { addresses: contact('', 2, 4).addresses }, token));
      expect(moved.answer.status).toBe(200);
      expect(moved.sent).toEqual(event);

      const both = await notified(() => post(`/${id}`, contact('Alice C.', 5), token));
      expect(both.answer.status).toBe(200);
      expect(both.sent).toEqual(event);

      const deleted = await notified(() => post(`/${id}/delete`, undefined, token));
      expect(deleted.answer.status).toBe(204);
      expect(deleted.sent).toEqual(event);
    },
  );

  it('names the account and the kind only, never a name, an address or an id of a contact', async () => {
    const { sent, answer } = await notified(() => post('', contact('Alice', 1)));
    expect(sent).toEqual([`${PRF}:contacts`]);
    expect(sent.join()).not.toContain('Alice');
    expect(sent.join()).not.toContain(address(1));
    expect(sent.join()).not.toContain(answer.body.id);
  });

  it('sends nothing for a read and for a write that is refused', async () => {
    const created = await post('', contact('Alice', 1));
    const id = created.body.id as string;
    const refused: [() => Promise<Answer>, number | string][] = [
      [() => get(), 200],
      [() => post('', { name: ' ', addresses: contact('', 2).addresses }), '400 ContactNameInvalid'],
      [() => post('', contact('Bob', 2, 2)), '409 ContactAddressDuplicate'],
      // The contact is written first and rolled back when its address belongs to another one.
      [() => post('', contact('Bob', 2, 1)), '409 ContactAddressDuplicate'],
      [() => post(`/${id}`, { addresses: [] }), '400 ContactAddressesInvalid'],
      [() => post(`/${UNKNOWN}`, { name: 'Nobody' }), '404 ContactNotFound'],
      [() => post(`/${UNKNOWN}/delete`), '404 ContactNotFound'],
      // The contact of another account is none of this one.
      [() => post(`/${id}`, { name: 'Mine' }, 'two'), '404 ContactNotFound'],
      [() => post(`/${id}/delete`, undefined, 'two'), '404 ContactNotFound'],
    ];
    for (const [write, expected] of refused) {
      const { sent, answer } = await notified(write);
      expect(outcome(answer)).toBe(expected);
      expect(sent).toEqual([]);
    }
  });

  // A change and a deletion that name the version of the contact they were made from (README, "Contacts").
  it.each(['one', 'two'] as const)(
    'tells the account of the session %s of a change and a deletion with a version exactly when they write',
    async (token) => {
      const event = [`${ACCOUNTS[token]}:contacts`];
      const list = (...seeds: number[]) => contact('', ...seeds).addresses;
      const start = (await post('', contact('Alice', 1), token)).body;
      await post('', contact('Bob', 9), token);
      const quiet = async (write: () => Promise<Answer>, expected: number | string) => {
        const { sent, answer } = await notified(write);
        expect(outcome(answer)).toBe(expected);
        expect(sent).toEqual([]);
      };

      // The change from the version the contact has is written: one event.
      const change = { name: 'Alice B.', addresses: list(1, 2), version: start.version };
      const changed = await notified(() => post(`/${start.id}`, change, token));
      expect(changed.answer.status).toBe(200);
      expect(changed.sent).toEqual(event);
      const now = changed.answer.body;

      // The same request once more finds the contact as asked and writes nothing: the answer, and no event.
      await quiet(() => post(`/${start.id}`, change, token), 200);
      // A change and a deletion from the version of before are refused.
      await quiet(() => post(`/${start.id}`, { name: 'Carol', version: start.version }, token), '409 ContactChanged');
      await quiet(() => post(`/${start.id}/delete-unchanged`, { version: start.version }, token), '409 ContactChanged');
      // A change from the current version that fails after its first row was written is rolled back whole.
      await quiet(
        () => post(`/${start.id}`, { name: 'Carol', addresses: list(1, 9), version: now.version }, token),
        '409 ContactAddressDuplicate',
      );
      // No version, a version on the path that takes none, and a contact that is none of the account.
      await quiet(() => post(`/${start.id}/delete-unchanged`, {}, token), '400 BadRequest');
      await quiet(() => post(`/${start.id}/delete`, { version: now.version }, token), '400 BadRequest');
      await quiet(() => post(`/${UNKNOWN}/delete-unchanged`, { version: now.version }, token), '404 ContactNotFound');
      const other = token === 'one' ? 'two' : 'one';
      await quiet(() => post(`/${start.id}/delete-unchanged`, { version: now.version }, other), '404 ContactNotFound');
      expect((await get(token)).body.contacts).toContainEqual(now);

      // The deletion from the version the contact has is made: one event; its repetition finds nothing.
      const deleted = await notified(() => post(`/${start.id}/delete-unchanged`, { version: now.version }, token));
      expect(deleted.answer.status).toBe(204);
      expect(deleted.sent).toEqual(event);
      await quiet(() => post(`/${start.id}/delete-unchanged`, { version: now.version }, token), '404 ContactNotFound');
    },
  );

  it('tells the account once when it is deleted with its contacts', async () => {
    await post('', contact('Alice', 1, 2));
    await post('', contact('Bob', 3));
    await post('', contact('Carol', 4), 'two');
    const { sent } = await notified(() => owner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [PRF]));
    expect(sent).toEqual([`${PRF}:contacts`]);
  });

  it('may not be called directly by either role', async () => {
    for (const db of [api, sync]) {
      await expect(db.query(`SELECT "${CONTACT_CHANGED_FUNCTION}"()`)).rejects.toThrow(/permission denied/);
    }
  });

  it('reaches the streams of the account, and no other, through the process listener', async () => {
    const source = new DataSource({ type: 'postgres', url: testDatabaseUrl() });
    await source.initialize();
    const hub = new LiveEventsHub(
      featuresWith({}),
      networksWith(),
      poolConnectionSource(source),
      new LiveEventAccounts(source),
      new AssetStateStore(source),
    );
    try {
      hub.onModuleInit();
      // No deadline of its own, and it ends with the test (test/support/poll.ts).
      await pollUntil(() => hub.listening, 10);
      let delivered: (value: readonly string[]) => void;
      const arrived = new Promise<readonly string[]>((resolve) => (delivered = resolve));
      const sink: LiveSink = {
        ready: jest.fn(),
        changed: (kinds) => delivered(kinds),
        assets: jest.fn(),
        close: jest.fn(),
      };
      const other: LiveSink = { ready: jest.fn(), changed: jest.fn(), assets: jest.fn(), close: jest.fn() };
      hub.add(PRF, sink);
      hub.add(PASSWORD, other);
      expect((await post('', contact('Alice', 1))).status).toBe(201);
      expect(await arrived).toEqual(['contacts']);
      expect(other.changed).not.toHaveBeenCalled();
    } finally {
      hub.onModuleDestroy();
      await source.destroy();
    }
  });

  it('migrates down and up again', async () => {
    const runner = owner.createQueryRunner();
    const names = CONTACT_LIVE_TRIGGERS.map((trigger) => trigger.name);
    const triggers = async () =>
      (
        (await runner.query(`SELECT "tgname" FROM pg_trigger WHERE "tgname" = ANY($1) ORDER BY "tgname"`, [names])) as {
          tgname: string;
        }[]
      ).map((row) => row.tgname);
    const fn = async () =>
      (
        (await runner.query(`SELECT to_regproc($1) IS NOT NULL AS "there"`, [CONTACT_CHANGED_FUNCTION])) as {
          there: boolean;
        }[]
      )[0].there;
    try {
      const migration = new ContactLiveEvents1799561300000();
      expect(await triggers()).toEqual([...names].sort());
      expect(await fn()).toBe(true);
      await migration.down(runner);
      expect(await triggers()).toEqual([]);
      expect(await fn()).toBe(false);
      const silent = await notified(() => post('', contact('Alice', 1)));
      expect(silent.answer.status).toBe(201);
      expect(silent.sent).toEqual([]);
      // A second rollback finds nothing to remove.
      await migration.down(runner);
      await migration.up(runner);
      expect(await triggers()).toEqual([...names].sort());
      expect(await fn()).toBe(true);
      const again = await notified(() => post('', contact('Bob', 2)));
      expect(again.answer.status).toBe(201);
      expect(again.sent).toEqual([`${PRF}:contacts`]);
    } finally {
      await runner.release();
    }
  });
});
