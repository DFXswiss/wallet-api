import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  BitcoinNetwork,
  MAINNET_PARAMS,
  TESTNET_PARAMS,
  bitcoinNetwork,
  decodeDestination,
} from '../../src/bitcoin/bitcoin-network';
import { ContactsLimiter } from '../../src/contacts/contacts.limiter';
import { MAX_CONTACTS } from '../../src/contacts/contacts.store';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { WalletContacts1799492160000 } from '../../src/migrations/1799492160000-WalletContacts';
import { classifySparkDestination } from '../../src/spark/spark-destination';
import { WalletSettingsService } from '../../src/wallet-settings/wallet-settings.service';
import { p2pkh, p2tr, p2wpkh } from '../bitcoin-fixtures';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { Answer, contactsApp, request } from './contacts.fixtures';

// CONTRIBUTING.md "Password accounts are equal to PRF accounts": the contact book needs no key, so the session `one` is
// of a PRF account and `two` of a password account, and the tests run the routes for both.
const PRF = '00000000-0000-4000-8000-0000000000e6';
const PASSWORD = '00000000-0000-4000-8000-0000000000e7';
const SESSIONS = { one: PRF, two: PASSWORD };
const UNKNOWN = '00000000-0000-4000-8000-0000000000ff';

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

describe('the contact book in the database (README, "Contacts")', () => {
  let owner: DataSource;
  let api: DataSource;
  let app: INestApplication;
  let baseUrl: string;

  const get = (token = 'one') => request(baseUrl, 'GET', '', undefined, token);
  const post = (path: string, body?: unknown, token = 'one') => request(baseUrl, 'POST', path, body, token);
  const outcome = ({ status, body }: Answer) => (status < 400 ? status : `${status} ${body.code}`);
  const names = async (token = 'one') => (await get(token)).body.contacts.map((entry: { name: string }) => entry.name);

  /** Stores `count` contacts of one address each, past the routes. */
  const fill = async (account: string, count: number) => {
    await owner.query(
      `INSERT INTO "wallet_contact" ("wallet_account_id", "id", "name")
       SELECT $1, md5('contact' || n)::uuid, 'Contact ' || n FROM generate_series(1, $2::int) n`,
      [account, count],
    );
    await owner.query(
      `INSERT INTO "wallet_contact_address"
         ("wallet_account_id", "contact_id", "position", "id", "kind", "family", "network", "address")
       SELECT $1, md5('contact' || n)::uuid, 0, gen_random_uuid(), 'bitcoinAddress', 'bitcoin', 'Bitcoin', 'filled-' || n
       FROM generate_series(1, $2::int) n`,
      [account, count],
    );
  };

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    ({ app, baseUrl } = await contactsApp({ sessions: SESSIONS, dataSource: api }));
  });

  afterAll(async () => {
    await app?.close();
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    const limiter = app.get(ContactsLimiter);
    // Every test has the whole budget.
    jest.spyOn(limiter, 'take').mockReturnValue(undefined);
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password')`, [
      PRF,
      PASSWORD,
    ]);
  });

  it.each(['one', 'two'])('creates, lists, changes and deletes the contacts of the session %s', async (token) => {
    expect((await get(token)).body.contacts).toEqual([]);
    const created = await post(
      '',
      {
        name: ' bob ',
        addresses: [
          { address: address(1).toUpperCase() },
          { address: VALID_SPARK_ADDRESS },
          { address: 'Bob@Example.com' },
        ],
      },
      token,
    );
    expect(created.status).toBe(201);
    const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/);
    // Stored with the contact, in one transaction.
    const usable = { id: uuid, usable: true, created: created.body.created };
    expect(created.body).toEqual({
      id: uuid,
      name: 'bob',
      version: expect.stringMatching(/^[0-9a-f]{32}$/),
      addresses: [
        { ...usable, address: address(1), kind: 'bitcoinAddress', family: 'bitcoin', network: 'Bitcoin' },
        { ...usable, address: VALID_SPARK_ADDRESS, kind: 'sparkAddress', family: 'spark', network: 'Spark' },
        { ...usable, address: 'bob@example.com', kind: 'lightningAddress', family: 'spark', network: 'Lightning' },
      ],
      created: expect.any(String),
      updated: created.body.created,
    });
    const alice = (await post('', contact('Alice', 2), token)).body;
    const list = (await get(token)).body;
    expect(list).toEqual({
      contacts: [alice, created.body],
      limits: { contacts: 500, addressesPerContact: 10, nameLength: 64 },
    });

    // The name alone: the addresses, their ids and their times stay.
    const renamed = await post(`/${created.body.id}`, { name: 'Zoe' }, token);
    expect(renamed.status).toBe(200);
    expect(renamed.body).toEqual({
      ...created.body,
      name: 'Zoe',
      version: expect.any(String),
      updated: expect.any(String),
    });
    expect(renamed.body.version).not.toBe(created.body.version);
    // At the earliest in the same millisecond.
    expect(Date.parse(renamed.body.updated)).toBeGreaterThanOrEqual(Date.parse(created.body.updated));

    // The addresses alone: a new order, one new, one gone; an address that stays keeps its id and time.
    // The times moved back, so a new one differs whatever the clock says; the microseconds must survive as well.
    const past = `'2026-01-02 03:04:05.123456+00'`;
    await owner.query(`UPDATE "wallet_contact_address" SET "created_at" = ${past} WHERE "contact_id" = $1`, [
      created.body.id,
    ]);
    const [bitcoin, , lightning] = created.body.addresses.map((entry: Record<string, unknown>) => ({
      ...entry,
      created: '2026-01-02T03:04:05.123Z',
    }));
    const changed = await post(
      `/${created.body.id}`,
      { addresses: [{ address: 'bob@example.com' }, { address: address(3) }, { address: address(1) }] },
      token,
    );
    expect(changed.body.name).toBe('Zoe');
    expect(changed.body.addresses).toEqual([lightning, expect.objectContaining({ address: address(3) }), bitcoin]);
    expect(created.body.addresses.map((entry: { id: string }) => entry.id)).not.toContain(changed.body.addresses[1].id);
    expect(changed.body.addresses[1].created).toBe(changed.body.updated);
    expect(
      await owner.query(
        `SELECT count(*)::int AS "kept" FROM "wallet_contact_address" WHERE "contact_id" = $1 AND "created_at" = ${past}`,
        [created.body.id],
      ),
    ).toEqual([{ kept: 2 }]);
    expect((await get(token)).body.contacts).toEqual([alice, changed.body]);

    // The address that went is free again.
    expect(outcome(await post('', { name: 'S', addresses: [{ address: VALID_SPARK_ADDRESS }] }, token))).toBe(201);

    expect(outcome(await post(`/${created.body.id}/delete`, undefined, token))).toBe(204);
    expect(outcome(await post(`/${created.body.id}/delete`, undefined, token))).toBe('404 ContactNotFound');
    expect(outcome(await post(`/${created.body.id}`, { name: 'Zoe' }, token))).toBe('404 ContactNotFound');
    expect(await names(token)).toEqual(['Alice', 'S']);
  });

  it('answers the network mode of the account for each address', async () => {
    const addresses = [{ address: address(1) }, { address: p2tr(1, TESTNET_PARAMS) }];
    await post('', { name: 'Alice', addresses });
    const usable = async () =>
      (await get()).body.contacts[0].addresses.map((entry: Record<string, unknown>) => entry.reason ?? entry.usable);
    expect(await usable()).toEqual([true, 'otherNetwork']);
    await app.get(WalletSettingsService).update(PRF, { expertMode: true, networkMode: 'testnet' });
    expect(await usable()).toEqual(['otherNetwork', true]);
  });

  it('finds the contact of a stored payment by account and address alone', async () => {
    const legacy = p2pkh(1, MAINNET_PARAMS);
    const [inCapitals, prefixed] = [address(1).toUpperCase(), ` lightning:${VALID_SPARK_ADDRESS} `];
    await post('', { name: 'Alice', addresses: [inCapitals, prefixed, legacy].map((raw) => ({ address: raw })) });
    // What the send routes store as the destination of a payment to the same texts.
    const bitcoin = bitcoinNetwork('Bitcoin') as BitcoinNetwork;
    const destinations = [
      decodeDestination(bitcoin, inCapitals).address,
      classifySparkDestination(prefixed)?.destination,
      decodeDestination(bitcoin, legacy).address,
    ];
    const found = (account: string) =>
      owner.query(
        `SELECT c."name" FROM unnest($2::text[]) d
         JOIN "wallet_contact_address" a ON a."wallet_account_id" = $1 AND a."address" = d
         JOIN "wallet_contact" c ON c."wallet_account_id" = a."wallet_account_id" AND c."id" = a."contact_id"`,
        [account, destinations],
      );
    expect(await found(PRF)).toEqual(Array(3).fill({ name: 'Alice' }));
    expect(await found(PASSWORD)).toEqual([]);
    const [{ indexed }] = await owner.query(
      `SELECT count(*)::int AS "indexed" FROM pg_indexes
       WHERE "tablename" = 'wallet_contact_address' AND "indexdef" LIKE '%(wallet_account_id, address)'`,
    );
    expect(indexed).toBe(1);
  });

  it.each([
    ['one', 'two'],
    ['two', 'one'],
  ])('shows and gives the contacts of session %s to no session of another account (%s)', async (mine, other) => {
    const { body: own } = await post('', contact('Mine', 1, 2), mine);
    const before = (await get(mine)).body;
    // The answers for a contact of another account and for none at all are the same.
    for (const [path, body] of [
      ['', { name: 'Taken' }],
      ['', { addresses: [{ address: address(3) }] }],
      ['/delete', undefined],
    ] as const) {
      const foreign = await post(`/${own.id}${path}`, body, other);
      const unknown = await post(`/${UNKNOWN}${path}`, body, other);
      expect(outcome(foreign)).toBe('404 ContactNotFound');
      expect(foreign).toEqual(unknown);
    }
    expect((await get(other)).body.contacts).toEqual([]);
    expect((await get(mine)).body).toEqual(before);
    // Another account saves the same address on its own and learns nothing of the first one.
    const theirs = await post('', contact('Theirs', 1, 2), other);
    expect(theirs.status).toBe(201);
    expect(await names(other)).toEqual(['Theirs']);
    expect(await names(mine)).toEqual(['Mine']);
    expect(outcome(await post(`/${theirs.body.id}/delete`, undefined, other))).toBe(204);
    expect((await get(mine)).body).toEqual(before);
  });

  it('refuses an address another contact of the account holds, names that contact, and changes nothing', async () => {
    const alice = (await post('', contact('Alice', 1, 2))).body;
    const bob = (await post('', contact('Bob', 3))).body;
    const before = (await get()).body;
    const duplicate = {
      status: 409,
      body: { code: 'ContactAddressDuplicate', index: 1, contact: { id: alice.id, name: 'Alice' } },
    };
    expect(await post('', contact('Carol', 4, 2, 1))).toMatchObject(duplicate);
    expect(await post(`/${bob.id}`, { ...contact('Robert', 3, 1), name: 'Robert' })).toMatchObject(duplicate);
    expect((await get()).body).toEqual(before);
    // Its own addresses are no duplicate, in any order.
    expect(outcome(await post(`/${alice.id}`, contact('Alice', 2, 1)))).toBe(200);
  });

  it('stores one contact of concurrent ones with the same address', async () => {
    const answers = await Promise.all([1, 2, 3, 4, 5].map((n) => post('', contact(`Contact ${n}`, 9))));
    const winner = answers.find(({ status }) => status === 201) as Answer;
    expect(answers.map(outcome).sort()).toEqual([201, ...Array(4).fill('409 ContactAddressDuplicate')]);
    for (const { body } of answers.filter(({ status }) => status === 409)) {
      expect(body.contact).toEqual({ id: winner.body.id, name: winner.body.name });
    }
    expect(await names()).toEqual([winner.body.name]);
  });

  it('holds the cap of contacts, also against concurrent requests, each account on its own', async () => {
    await fill(PRF, MAX_CONTACTS - 1);
    const answers = await Promise.all([1, 2, 3, 4, 5].map((n) => post('', contact(`New ${n}`, n))));
    expect(answers.map(outcome).sort()).toEqual([201, ...Array(4).fill('409 ContactLimit')]);
    expect(await names()).toHaveLength(MAX_CONTACTS);
    expect(outcome(await post('', contact('Bob', 1), 'two'))).toBe(201);
    // A full book is still changed, and takes a new contact once one is gone.
    const created = answers.find(({ status }) => status === 201) as Answer;
    expect(outcome(await post(`/${created.body.id}`, contact('Changed', 20)))).toBe(200);
    expect(outcome(await post(`/${created.body.id}/delete`))).toBe(204);
    expect(outcome(await post('', contact('Next', 21)))).toBe(201);
  });

  it('keeps ten addresses at most, also when two changes of a contact meet', async () => {
    const seeds = (from: number) => Array.from({ length: 10 }, (_, n) => from + n);
    const { body } = await post('', contact('Alice', 1));
    const [first, second] = [contact('A', ...seeds(10)), contact('B', ...seeds(30))];
    const answers = await Promise.all([post(`/${body.id}`, first), post(`/${body.id}`, second)]);
    expect(answers.map(outcome)).toEqual([200, 200]);
    // The one that came last, whole.
    const [after] = (await get()).body.contacts;
    const last = after.name === 'A' ? first : second;
    expect(after.addresses.map(({ address: value }: { address: string }) => ({ address: value }))).toEqual(
      last.addresses,
    );
    expect(outcome(await post(`/${body.id}`, contact('Alice', ...seeds(50), 60)))).toBe('400 ContactAddressLimit');
  });

  describe('a change that names the version it was made from', () => {
    const addresses = (...seeds: number[]) => contact('', ...seeds).addresses;
    const listed = async (token = 'one') =>
      (await get(token)).body.contacts.map((entry: { name: string; addresses: { address: string }[] }) => [
        entry.name,
        ...entry.addresses.map((item) => item.address),
      ]);

    it.each(['one', 'two'])('refuses the later of two changes of session %s from one state', async (token) => {
      // Two devices read the contact with the address 1.
      const { body: start } = await post('', contact('Alice', 1), token);
      // The first adds the address 2; before the second learns of it, it adds the address 3.
      const first = await post(`/${start.id}`, { addresses: addresses(1, 2), version: start.version }, token);
      expect(first.status).toBe(200);
      expect(first.body.version).not.toBe(start.version);
      const second = await post(`/${start.id}`, { addresses: addresses(1, 3), version: start.version }, token);
      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({ code: 'ContactChanged', retryable: false });
      // The refusal names neither the contact nor an address, and the address 2 is still there.
      expect(JSON.stringify(second.body)).not.toMatch(/Alice|bc1/);
      expect(await listed(token)).toEqual([['Alice', address(1), address(2)]]);
      // The second device reads the contact again and decides: its change from the new state is made.
      const [now] = (await get(token)).body.contacts;
      expect(now).toEqual(first.body);
      const resolved = await post(`/${start.id}`, { addresses: addresses(1, 2, 3), version: now.version }, token);
      expect(resolved.status).toBe(200);
      expect(await listed(token)).toEqual([['Alice', address(1), address(2), address(3)]]);
    });

    it('lets one of two such changes through when they arrive at the same time', async () => {
      const { body: start } = await post('', contact('Alice', 1));
      const lists = [addresses(1, 2), addresses(1, 3), addresses(1, 4), addresses(1, 5)];
      const answers = await Promise.all(
        lists.map((list) => post(`/${start.id}`, { addresses: list, version: start.version })),
      );
      expect(answers.map(outcome).sort()).toEqual([200, ...Array(3).fill('409 ContactChanged')]);
      const winner = answers.find(({ status }) => status === 200) as Answer;
      expect((await get()).body.contacts).toEqual([winner.body]);
    });

    it('answers a request that is repeated after a lost answer with the contact, and writes nothing', async () => {
      const { body: start } = await post('', contact('Alice', 1));
      const change = { name: 'Alice B.', addresses: addresses(2, 1), version: start.version };
      const first = await post(`/${start.id}`, change);
      expect(first.status).toBe(200);
      // The same request once more, still with the version of before.
      const again = await post(`/${start.id}`, change);
      expect(again.status).toBe(200);
      expect(again.body).toEqual(first.body);
      // Each field alone as well.
      for (const part of [{ name: 'Alice B.' }, { addresses: addresses(2, 1) }]) {
        expect((await post(`/${start.id}`, { ...part, version: start.version })).body).toEqual(first.body);
      }
      // Another order of the addresses is another list, and so are fewer addresses and another name.
      for (const part of [{ addresses: addresses(1, 2) }, { addresses: addresses(2) }, { name: 'Alice C.' }]) {
        expect(outcome(await post(`/${start.id}`, { ...part, version: start.version }))).toBe('409 ContactChanged');
      }
      expect((await get()).body.contacts).toEqual([first.body]);
    });

    it('compares the whole contact: a rename does not pass over addresses that were changed meanwhile', async () => {
      const { body: start } = await post('', contact('Alice', 1));
      await post(`/${start.id}`, { addresses: addresses(1, 2) });
      expect(outcome(await post(`/${start.id}`, { name: 'Bob', version: start.version }))).toBe('409 ContactChanged');
      expect(await listed()).toEqual([['Alice', address(1), address(2)]]);
    });

    it('has the version of before again for a contact that is changed back', async () => {
      const { body: start } = await post('', contact('Alice', 1));
      const away = await post(`/${start.id}`, { name: 'Bob', version: start.version });
      const back = await post(`/${start.id}`, { name: 'Alice', version: away.body.version });
      expect(back.body.version).toBe(start.version);
      expect(outcome(await post(`/${start.id}`, { name: 'Carol', version: start.version }))).toBe(200);
    });

    it('keeps the answers for a contact that is gone or of another account, and a change without a version', async () => {
      const { body: start } = await post('', contact('Alice', 1));
      const versioned = { name: 'Bob', version: start.version };
      expect(outcome(await post(`/${UNKNOWN}`, versioned))).toBe('404 ContactNotFound');
      expect(outcome(await post(`/${start.id}`, versioned, 'two'))).toBe('404 ContactNotFound');
      // A client that names no version changes the contact whatever it is now, as before.
      await post(`/${start.id}`, { addresses: addresses(1, 2) });
      expect(outcome(await post(`/${start.id}`, { addresses: addresses(1, 3) }))).toBe(200);
      expect(await listed()).toEqual([['Alice', address(1), address(3)]]);
      expect(outcome(await post(`/${start.id}/delete`))).toBe(204);
      expect(outcome(await post(`/${start.id}`, versioned))).toBe('404 ContactNotFound');
    });
  });

  describe('a deletion that names the version it was made from', () => {
    const addresses = (...seeds: number[]) => contact('', ...seeds).addresses;
    const listed = async (token = 'one') =>
      (await get(token)).body.contacts.map((entry: { name: string; addresses: { address: string }[] }) => [
        entry.name,
        ...entry.addresses.map((item) => item.address),
      ]);

    it.each(['one', 'two'])('refuses to delete a contact of session %s that was changed meanwhile', async (token) => {
      // Two devices read the contact with the address 1. One adds the address 2; the other, which has not learnt of
      // it, deletes the contact it sees.
      const { body: start } = await post('', contact('Alice', 1), token);
      const added = await post(`/${start.id}`, { addresses: addresses(1, 2), version: start.version }, token);
      const refused = await post(`/${start.id}/delete-unchanged`, { version: start.version }, token);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'ContactChanged', retryable: false });
      expect(JSON.stringify(refused.body)).not.toMatch(/Alice|bc1/);
      expect(await listed(token)).toEqual([['Alice', address(1), address(2)]]);
      // A rename alone is a change as well.
      const renamed = await post(`/${start.id}`, { name: 'Alice B.', version: added.body.version }, token);
      expect(outcome(await post(`/${start.id}/delete-unchanged`, { version: added.body.version }, token))).toBe(
        '409 ContactChanged',
      );
      // The device reads the contact again and asks its user again: the deletion from the new state is made.
      const [now] = (await get(token)).body.contacts;
      expect(now).toEqual(renamed.body);
      expect(outcome(await post(`/${start.id}/delete-unchanged`, { version: now.version }, token))).toBe(204);
      expect(await listed(token)).toEqual([]);
    });

    it('lets a change and a deletion from one state through only one of them when they meet', async () => {
      for (let round = 0; round < 5; round += 1) {
        const { body: start } = await post('', contact('Alice', 1));
        const [changed, deleted] = await Promise.all([
          post(`/${start.id}`, { addresses: addresses(1, 2), version: start.version }),
          post(`/${start.id}/delete-unchanged`, { version: start.version }),
        ]);
        // Either the deletion came first and the change finds no contact, or the change did and the deletion is refused.
        expect([
          [200, '409 ContactChanged'],
          ['404 ContactNotFound', 204],
        ]).toContainEqual([outcome(changed), outcome(deleted)]);
        expect(await listed()).toEqual(changed.status === 200 ? [['Alice', address(1), address(2)]] : []);
        await owner.query(`DELETE FROM "wallet_contact"`);
      }
    });

    it('answers a deletion that is repeated after a lost answer as one of a contact that is gone', async () => {
      const { body: start } = await post('', contact('Alice', 1));
      expect(outcome(await post(`/${start.id}/delete-unchanged`, { version: start.version }))).toBe(204);
      expect(outcome(await post(`/${start.id}/delete-unchanged`, { version: start.version }))).toBe(
        '404 ContactNotFound',
      );
    });

    it('keeps the answers for a contact of another account or none, and a deletion without a version', async () => {
      const { body: start } = await post('', contact('Alice', 1));
      const versioned = { version: start.version };
      expect(outcome(await post(`/${UNKNOWN}/delete-unchanged`, versioned))).toBe('404 ContactNotFound');
      expect(outcome(await post(`/${start.id}/delete-unchanged`, versioned, 'two'))).toBe('404 ContactNotFound');
      expect(await listed()).toEqual([['Alice', address(1)]]);
      // A client that names no version deletes the contact whatever it is now, as before: without a body and with
      // an empty one.
      await post(`/${start.id}`, { addresses: addresses(1, 2) });
      expect(outcome(await post(`/${start.id}/delete`))).toBe(204);
      const { body: next } = await post('', contact('Bob', 3));
      await post(`/${next.id}`, { name: 'Robert' });
      expect(outcome(await post(`/${next.id}/delete`, {}))).toBe(204);
      expect(await listed()).toEqual([]);
    });

    it('deletes nothing for a version sent to the path that takes no condition', async () => {
      const { body: start } = await post('', contact('Alice', 1));
      const changed = await post(`/${start.id}`, { addresses: addresses(1, 2), version: start.version });
      // The version of before and the current one alike: the path knows no condition and refuses the body.
      for (const version of [start.version, changed.body.version]) {
        expect(outcome(await post(`/${start.id}/delete`, { version }))).toBe('400 BadRequest');
      }
      expect(await listed()).toEqual([['Alice', address(1), address(2)]]);
      // The conditional path needs its version.
      expect(outcome(await post(`/${start.id}/delete-unchanged`))).toBe('400 BadRequest');
      expect(outcome(await post(`/${start.id}/delete-unchanged`, {}))).toBe('400 BadRequest');
      expect(await listed()).toEqual([['Alice', address(1), address(2)]]);
    });
  });

  it('goes with its account', async () => {
    await post('', contact('Alice', 1, 2));
    await post('', contact('Bob', 1), 'two');
    await owner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [PRF]);
    for (const table of ['wallet_contact', 'wallet_contact_address']) {
      expect(await owner.query(`SELECT "wallet_account_id" AS "account" FROM "${table}"`)).toEqual([
        { account: PASSWORD },
      ]);
    }
  });

  it('holds its rules in the tables themselves', async () => {
    const { body } = await post('', contact('Alice', 1));
    const insertContact = (account: string, id: string, name: string) =>
      owner.query(`INSERT INTO "wallet_contact" ("wallet_account_id", "id", "name") VALUES ($1, $2, $3)`, [
        account,
        id,
        name,
      ]);
    await expect(insertContact(PRF, UNKNOWN, '')).rejects.toThrow('CHK_wallet_contact_name');
    await expect(insertContact(PRF, UNKNOWN, 'a'.repeat(65))).rejects.toThrow('CHK_wallet_contact_name');
    await expect(insertContact(PRF, body.id, 'Twice')).rejects.toThrow('PK_wallet_contact');
    await expect(insertContact(UNKNOWN, UNKNOWN, 'Nobody')).rejects.toThrow('violates foreign key constraint');
    await insertContact(PRF, UNKNOWN, 'Second');

    const insertAddress = (over: Record<string, unknown>) => {
      const row = { account: PRF, contact: UNKNOWN, position: 0, kind: 'bitcoinAddress', address: 'free', ...over };
      return owner.query(
        `INSERT INTO "wallet_contact_address"
           ("wallet_account_id", "contact_id", "position", "id", "kind", "family", "network", "address")
         VALUES ($1, $2, $3, gen_random_uuid(), $4, 'bitcoin', 'Bitcoin', $5)`,
        [row.account, row.contact, row.position, row.kind, row.address],
      );
    };
    await expect(insertAddress({ address: address(1) })).rejects.toThrow('UQ_wallet_contact_address_address');
    await expect(insertAddress({ position: 10 })).rejects.toThrow('CHK_wallet_contact_address_position');
    await expect(insertAddress({ position: -1 })).rejects.toThrow('CHK_wallet_contact_address_position');
    await expect(insertAddress({ kind: 'iban' })).rejects.toThrow('CHK_wallet_contact_address_kind');
    await expect(insertAddress({ address: '' })).rejects.toThrow('CHK_wallet_contact_address_address');
    await expect(insertAddress({ address: 'a'.repeat(321) })).rejects.toThrow('CHK_wallet_contact_address_address');
    // An address belongs to a contact of its own account.
    await expect(insertAddress({ account: PASSWORD })).rejects.toThrow('FK_wallet_contact_address_contact');
    await insertAddress({});
    await expect(insertAddress({ address: 'other' })).rejects.toThrow('PK_wallet_contact_address');
  });

  it('gives the endpoints what the routes do, and the sync service nothing', async () => {
    const { body } = await post('', contact('Alice', 1));
    const asRole = async (role: string, sql: string) => {
      const runner = owner.createQueryRunner();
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
    };
    const insert = `INSERT INTO "wallet_contact" ("wallet_account_id", "id", "name") VALUES ('${PRF}', '${UNKNOWN}', 'B')`;
    const insertAddress = `INSERT INTO "wallet_contact_address"
      ("wallet_account_id", "contact_id", "position", "id", "kind", "family", "network", "address")
      VALUES ('${PRF}', '${body.id}', 1, '${UNKNOWN}', 'bitcoinAddress', 'bitcoin', 'Bitcoin', 'b')`;
    const allowed = [
      insert,
      insertAddress,
      `SELECT * FROM "wallet_contact"`,
      `SELECT * FROM "wallet_contact_address"`,
      `UPDATE "wallet_contact" SET "name" = 'B', "updated_at" = now()`,
      `DELETE FROM "wallet_contact_address"`,
      `DELETE FROM "wallet_contact"`,
    ];
    for (const sql of allowed) {
      expect(await asRole(API_ROLE, sql)).toBe('ok');
      expect(await asRole(SYNC_ROLE, sql)).toContain('permission denied');
    }
    for (const sql of [
      `UPDATE "wallet_contact" SET "wallet_account_id" = '${PASSWORD}'`,
      `UPDATE "wallet_contact" SET "created_at" = now()`,
      `UPDATE "wallet_contact_address" SET "address" = 'other'`,
      `TRUNCATE "wallet_contact" CASCADE`,
    ]) {
      expect(await asRole(API_ROLE, sql)).toContain('permission denied');
    }
  });

  it('goes down and up again', async () => {
    await post('', contact('Alice', 1));
    const migration = new WalletContacts1799492160000();
    const runner = owner.createQueryRunner();
    const tables = async () =>
      (
        await owner.query(
          `SELECT to_regclass('wallet_contact') AS "contact", to_regclass('wallet_contact_address') AS "address"`,
        )
      )[0];
    try {
      await migration.down(runner);
      expect(await tables()).toEqual({ contact: null, address: null });
      // A second rollback finds nothing to remove.
      await migration.down(runner);
      await migration.up(runner);
      expect(await tables()).toEqual({ contact: 'wallet_contact', address: 'wallet_contact_address' });
    } finally {
      await runner.release();
    }
    expect((await get()).body.contacts).toEqual([]);
    expect(outcome(await post('', contact('Alice', 1)))).toBe(201);
  });
});
