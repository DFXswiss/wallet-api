import { Controller, HttpCode, INestApplication, Param, Post, Req, UseGuards } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { QueryFailedError } from 'typeorm';
import { AuthenticatedRequest, SessionGuard } from '../../src/auth/session.guard';
import { MAINNET_PARAMS, TESTNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { walletError } from '../../src/common/wallet-error';
import { WALLET_ERROR_CATALOG } from '../../src/common/wallet-error-catalog';
import { ContactsController } from '../../src/contacts/contacts.controller';
import {
  CONTACTS_WINDOW_MS,
  CONTACT_READS_PER_HOUR,
  CONTACT_WRITES_PER_HOUR,
  ContactsLimiter,
} from '../../src/contacts/contacts.limiter';
import { ContactsModule } from '../../src/contacts/contacts.module';
import { ContactsService } from '../../src/contacts/contacts.service';
import { contactVersion, type StoredContact } from '../../src/contacts/contacts.store';
import { PlaintextSecretGuard } from '../../src/wallets/plaintext-secret.guard';
import { p2wpkh } from '../bitcoin-fixtures';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { bolt11Invoice } from '../spark/bolt11.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { MNEMONIC, WIF_MAIN } from '../wallets/fixtures';
import { ContactsAppOptions, contactsApp, request } from './contacts.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e5';
const ID = '00000000-0000-4000-8000-0000000000c1';
const ADDRESS_ID = '00000000-0000-4000-8000-0000000000c2';
const MAIN = p2wpkh(1, MAINNET_PARAMS);
const TEST = p2wpkh(1, TESTNET_PARAMS);
const CREATED = new Date('2026-12-30T10:00:00.000Z');
const ADDRESS_CREATED = new Date('2026-12-30T10:30:00.000Z');
const UPDATED = new Date('2026-12-30T11:00:00.000Z');

function stored(over: Partial<StoredContact> = {}): StoredContact {
  return {
    id: ID,
    name: 'Alice',
    created: CREATED,
    updated: UPDATED,
    addresses: [
      {
        id: ADDRESS_ID,
        address: MAIN,
        kind: 'bitcoinAddress',
        family: 'bitcoin',
        network: 'Bitcoin',
        created: ADDRESS_CREATED,
      },
    ],
    ...over,
  };
}

const VERSION = contactVersion(stored());

/**
 * The deletion as the version of this service before the conditional one had it: one path, which takes no body and
 * reads none.
 */
@UseGuards(SessionGuard, PlaintextSecretGuard)
@Controller('wallet/contacts')
class ControllerBefore {
  constructor(private readonly contacts: ContactsService) {}

  @Post(':id/delete')
  @HttpCode(204)
  delete(@Req() request: AuthenticatedRequest, @Param('id') id: string): Promise<void> {
    return this.contacts.delete(request.walletAccountId as string, id);
  }
}

const ALICE = {
  id: ID,
  name: 'Alice',
  version: VERSION,
  addresses: [
    {
      id: ADDRESS_ID,
      address: MAIN,
      kind: 'bitcoinAddress',
      family: 'bitcoin',
      network: 'Bitcoin',
      usable: true,
      created: ADDRESS_CREATED.toISOString(),
    },
  ],
  created: CREATED.toISOString(),
  updated: UPDATED.toISOString(),
};

describe('/v1/wallet/contacts', () => {
  let app: INestApplication | undefined;
  const store = { list: jest.fn(), create: jest.fn(), change: jest.fn(), delete: jest.fn() };
  /** The settings row of the account. */
  const query = jest.fn();

  async function start(options: Partial<ContactsAppOptions> = {}): Promise<string> {
    const started = await contactsApp({ sessions: { one: ACCOUNT }, dataSource: { query }, store, ...options });
    app = started.app;
    return started.baseUrl;
  }

  function mode(networkMode: 'mainnet' | 'testnet'): void {
    query.mockResolvedValue([{ currency: 'CHF', expert_mode: true, network_mode: networkMode }]);
  }

  function untouched(): void {
    for (const method of Object.values(store)) {
      expect(method).not.toHaveBeenCalled();
    }
  }

  beforeEach(() => {
    query.mockResolvedValue([]);
    store.list.mockResolvedValue([stored()]);
    store.create.mockResolvedValue(stored());
    store.change.mockResolvedValue(stored());
    store.delete.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('is a module of the service, behind the session and the secret check and no switch', () => {
    expect(Reflect.getMetadata('controllers', ContactsModule)).toEqual([ContactsController]);
    expect(Reflect.getMetadata(GUARDS_METADATA, ContactsController)).toEqual([SessionGuard, PlaintextSecretGuard]);
  });

  it('lists the contacts of the session with the limits, never cached', async () => {
    const baseUrl = await start();
    const answer = await request(baseUrl, 'GET');
    expect(answer).toMatchObject({ status: 200, cache: 'no-store' });
    expect(answer.body).toEqual({
      contacts: [ALICE],
      limits: { contacts: 500, addressesPerContact: 10, nameLength: 64 },
    });
    expect(store.list.mock.calls).toEqual([[ACCOUNT]]);
  });

  it('orders the list by name without regard to case, then by id', async () => {
    const contact = (name: string, digit: string) =>
      stored({ name, id: `00000000-0000-4000-8000-00000000000${digit}`, addresses: [] });
    store.list.mockResolvedValue([
      contact('bob', '1'),
      contact('Zoe', '2'),
      contact('alice', '4'),
      contact('Émile', '5'),
      contact('Alice', '3'),
      contact('Frank', '6'),
      contact('ALICE', '7'),
    ]);
    const baseUrl = await start();
    const { body } = await request(baseUrl, 'GET');
    expect(body.contacts.map((entry: { name: string }) => entry.name)).toEqual([
      'Alice',
      'alice',
      'ALICE',
      'bob',
      'Émile',
      'Frank',
      'Zoe',
    ]);
  });

  it('says of each address whether the network mode of the account can pay it', async () => {
    const entry = (digit: string) => ({ id: `00000000-0000-4000-8000-0000000000d${digit}`, created: ADDRESS_CREATED });
    store.list.mockResolvedValue([
      stored({
        addresses: [
          { ...entry('1'), address: MAIN, kind: 'bitcoinAddress', family: 'bitcoin', network: 'Bitcoin' },
          { ...entry('2'), address: TEST, kind: 'bitcoinAddress', family: 'bitcoin', network: 'BitcoinMutinynet' },
          { ...entry('3'), address: VALID_SPARK_ADDRESS, kind: 'sparkAddress', family: 'spark', network: 'Spark' },
          {
            ...entry('4'),
            address: 'alice@example.com',
            kind: 'lightningAddress',
            family: 'spark',
            network: 'Lightning',
          },
        ],
      }),
    ]);
    const baseUrl = await start({ lnurl: false });
    const usability = async () => {
      const { body } = await request(baseUrl, 'GET');
      return body.contacts[0].addresses.map(({ family, usable, reason }: Record<string, unknown>) => [
        family,
        usable,
        reason,
      ]);
    };
    mode('mainnet');
    expect(await usability()).toEqual([
      ['bitcoin', true, undefined],
      ['bitcoin', false, 'otherNetwork'],
      ['spark', true, undefined],
      ['spark', false, 'unsupported'],
    ]);
    mode('testnet');
    expect(await usability()).toEqual([
      ['bitcoin', false, 'otherNetwork'],
      ['bitcoin', true, undefined],
      ['spark', false, 'otherNetwork'],
      ['spark', false, 'unsupported'],
    ]);
  });

  it('works while every switch of a feature is off, and counts the mode as mainnet while the settings are off', async () => {
    mode('testnet');
    const baseUrl = await start({ features: featuresWith({ walletSettings: false, walletManagement: false }) });
    expect((await request(baseUrl, 'GET')).body.contacts).toEqual([ALICE]);
    expect((await request(baseUrl, 'POST', '', { name: 'Alice', addresses: [{ address: MAIN }] })).body).toEqual(ALICE);
    expect(query).not.toHaveBeenCalled();
  });

  it('creates a contact with the trimmed name and the canonical addresses', async () => {
    const baseUrl = await start();
    const answer = await request(baseUrl, 'POST', '', {
      name: '  Alice ',
      addresses: [{ address: ` ${MAIN.toUpperCase()} ` }, { address: 'Alice@Example.com' }],
    });
    expect(answer).toMatchObject({ status: 201, cache: 'no-store' });
    expect(answer.body).toEqual(ALICE);
    expect(store.create.mock.calls).toEqual([
      [
        ACCOUNT,
        'Alice',
        [
          { address: MAIN, kind: 'bitcoinAddress', family: 'bitcoin', network: 'Bitcoin' },
          { address: 'alice@example.com', kind: 'lightningAddress', family: 'spark', network: 'Lightning' },
        ],
      ],
    ]);
  });

  it('changes only what the body names', async () => {
    const baseUrl = await start();
    const recognised = [{ address: MAIN, kind: 'bitcoinAddress', family: 'bitcoin', network: 'Bitcoin' }];
    for (const body of [
      { name: ' Bob ' },
      { addresses: [{ address: MAIN }] },
      { name: 'Bob', addresses: [{ address: MAIN }] },
    ]) {
      const answer = await request(baseUrl, 'POST', `/${ID}`, body);
      expect(answer).toMatchObject({ status: 200, cache: 'no-store', body: ALICE });
    }
    expect(store.change.mock.calls).toEqual([
      [ACCOUNT, ID, 'Bob', undefined, undefined],
      [ACCOUNT, ID, undefined, recognised, undefined],
      [ACCOUNT, ID, 'Bob', recognised, undefined],
    ]);
  });

  it('answers the version of each contact, which says what its name and its addresses are', async () => {
    expect(VERSION).toMatch(/^[0-9a-f]{32}$/);
    const [address] = stored().addresses;
    // Another name, another address, one more address and another order are each another version.
    const others = [
      stored({ name: 'Bob' }),
      stored({ addresses: [{ ...address, address: TEST }] }),
      stored({ addresses: [address, { ...address, address: TEST }] }),
      stored({ addresses: [{ ...address, address: TEST }, address] }),
    ].map(contactVersion);
    expect(new Set([VERSION, ...others]).size).toBe(5);
    // What is not the name or an address changes nothing of it.
    expect(contactVersion(stored({ updated: CREATED, addresses: [{ ...address, id: ID, created: CREATED }] }))).toBe(
      VERSION,
    );
    store.list.mockResolvedValue([stored({ name: 'Bob' })]);
    const baseUrl = await start();
    expect((await request(baseUrl, 'GET')).body.contacts[0].version).toBe(others[0]);
  });

  it('hands the version of a change to the store, and takes none on create', async () => {
    const baseUrl = await start();
    const answer = await request(baseUrl, 'POST', `/${ID}`, { name: 'Bob', version: VERSION });
    expect(answer).toMatchObject({ status: 200, body: ALICE });
    expect(store.change.mock.calls).toEqual([[ACCOUNT, ID, 'Bob', undefined, VERSION]]);
    const created = await request(baseUrl, 'POST', '', { name: 'Alice', addresses: good, version: VERSION });
    expect([created.status, created.body.code]).toEqual([400, 'BadRequest']);
    expect(store.create).not.toHaveBeenCalled();
  });

  it('refuses a version that is no text of 1 to 64 characters, and a change of the version alone', async () => {
    const baseUrl = await start();
    // Not `a` or another hex digit: 64 of them read as a private key, which the guard before the service refuses.
    for (const version of ['', 'v'.repeat(65), 7, null, true, [VERSION], { version: VERSION }]) {
      const answer = await request(baseUrl, 'POST', `/${ID}`, { name: 'Bob', version });
      expect([answer.status, answer.body.code]).toEqual([400, 'BadRequest']);
    }
    const alone = await request(baseUrl, 'POST', `/${ID}`, { version: VERSION });
    expect([alone.status, alone.body.code]).toEqual([400, 'BadRequest']);
    untouched();
    expect((await request(baseUrl, 'POST', `/${ID}`, { name: 'Bob', version: 'v'.repeat(64) })).status).toBe(200);
  });

  it('passes on the refusal of a contact that was changed meanwhile, with its sentence and nothing of the contact', async () => {
    const baseUrl = await start();
    store.change.mockRejectedValueOnce(walletError(409, 'ContactChanged'));
    const answer = await request(baseUrl, 'POST', `/${ID}`, { name: 'Bob', version: VERSION });
    expect(answer).toMatchObject({ status: 409, cache: 'no-store' });
    expect(answer.body).toEqual({
      statusCode: 409,
      code: 'ContactChanged',
      message: 'ContactChanged',
      ...WALLET_ERROR_CATALOG.ContactChanged,
    });
  });

  it('deletes a contact with 204 and no body', async () => {
    const baseUrl = await start();
    const answer = await request(baseUrl, 'POST', `/${ID}/delete`);
    expect(answer).toMatchObject({ status: 204, cache: 'no-store', body: undefined });
    // No version: the contact is deleted whatever it is now.
    expect(store.delete.mock.calls).toEqual([[ACCOUNT, ID]]);
    // An empty body is none.
    expect((await request(baseUrl, 'POST', `/${ID}/delete`, {})).status).toBe(204);
    expect(store.delete.mock.calls[1]).toEqual([ACCOUNT, ID]);
  });

  it('refuses a body with a field on the deletion that takes none, so no version is dropped without a word', async () => {
    const baseUrl = await start();
    for (const body of [{ version: VERSION }, { name: 'Alice' }, { version: VERSION, name: 'Alice' }, [VERSION]]) {
      const answer = await request(baseUrl, 'POST', `/${ID}/delete`, body);
      expect(answer).toMatchObject({ status: 400, cache: 'no-store', body: { code: 'BadRequest' } });
    }
    untouched();
  });

  it('hands the version of a conditional deletion to the store', async () => {
    const baseUrl = await start();
    const answer = await request(baseUrl, 'POST', `/${ID}/delete-unchanged`, { version: VERSION });
    expect(answer).toMatchObject({ status: 204, cache: 'no-store', body: undefined });
    expect(store.delete.mock.calls).toEqual([[ACCOUNT, ID, VERSION]]);
  });

  it('refuses a conditional deletion without its version, with one that is no text of 1 to 64 characters, and with another field', async () => {
    const baseUrl = await start();
    for (const body of [
      undefined,
      {},
      ...['', 'v'.repeat(65), 7, null, true, [VERSION], { version: VERSION }].map((version) => ({ version })),
      { version: VERSION, name: 'Alice' },
      { name: 'Alice' },
    ]) {
      const answer = await request(baseUrl, 'POST', `/${ID}/delete-unchanged`, body);
      expect([answer.status, answer.body.code]).toEqual([400, 'BadRequest']);
    }
    untouched();
    expect((await request(baseUrl, 'POST', `/${ID}/delete-unchanged`, { version: 'v'.repeat(64) })).status).toBe(204);
  });

  // A rolling deployment or a rollback: the client read `version` from this version of the service, and its deletion
  // reaches an instance of the version before.
  it('is not made by a version of the service before the condition: it has no route for the path', async () => {
    const baseUrl = await start({ controller: ControllerBefore });
    const answer = await request(baseUrl, 'POST', `/${ID}/delete-unchanged`, { version: VERSION });
    expect(answer).toMatchObject({ status: 404, cache: 'no-store' });
    // Not the answer of a contact that is gone: the client must not take the contact for deleted.
    expect(answer.body.code).toBe('HttpError');
    untouched();
    // What the path of its own prevents: that version reads no body on `/delete` and deletes whatever the contact is.
    expect((await request(baseUrl, 'POST', `/${ID}/delete`, { version: VERSION })).status).toBe(204);
    expect(store.delete.mock.calls).toEqual([[ACCOUNT, ID]]);
  });

  it('passes on the refusal of a deletion of a contact that was changed meanwhile, with nothing of the contact', async () => {
    const baseUrl = await start();
    store.delete.mockRejectedValueOnce(walletError(409, 'ContactChanged'));
    const answer = await request(baseUrl, 'POST', `/${ID}/delete-unchanged`, { version: VERSION });
    expect(answer).toMatchObject({ status: 409, cache: 'no-store' });
    expect(answer.body).toEqual({
      statusCode: 409,
      code: 'ContactChanged',
      message: 'ContactChanged',
      ...WALLET_ERROR_CATALOG.ContactChanged,
    });
  });

  const good = [{ address: MAIN }];
  const REFUSED: [string, Record<string, unknown>, number, string, number?][] = [
    ['an empty name', { name: '', addresses: good }, 400, 'ContactNameInvalid'],
    ['a name of white space', { name: '  \t ', addresses: good }, 400, 'ContactNameInvalid'],
    ['a name of 65 characters', { name: 'a'.repeat(65), addresses: good }, 400, 'ContactNameInvalid'],
    ['a name with a line break', { name: 'Al\nice', addresses: good }, 400, 'ContactNameInvalid'],
    ['a name with a NUL', { name: 'Al\u0000ice', addresses: good }, 400, 'ContactNameInvalid'],
    ['a number as name', { name: 7, addresses: good }, 400, 'ContactNameInvalid'],
    ['null as name', { name: null, addresses: good }, 400, 'ContactNameInvalid'],
    ['a bad name before bad addresses', { name: '', addresses: [] }, 400, 'ContactNameInvalid'],
    ['null as addresses', { name: 'Alice', addresses: null }, 400, 'ContactAddressesInvalid'],
    ['a text as addresses', { name: 'Alice', addresses: MAIN }, 400, 'ContactAddressesInvalid'],
    ['an object as addresses', { name: 'Alice', addresses: { address: MAIN } }, 400, 'ContactAddressesInvalid'],
    ['no address', { name: 'Alice', addresses: [] }, 400, 'ContactAddressesInvalid'],
    ['a text as entry', { name: 'Alice', addresses: [{ address: MAIN }, MAIN] }, 400, 'ContactAddressesInvalid', 1],
    ['null as entry', { name: 'Alice', addresses: [null] }, 400, 'ContactAddressesInvalid', 0],
    ['an entry without its address', { name: 'Alice', addresses: [{}] }, 400, 'ContactAddressesInvalid', 0],
    ['a number as address', { name: 'Alice', addresses: [{ address: 7 }] }, 400, 'ContactAddressesInvalid', 0],
    [
      'an entry with a field more',
      { name: 'Alice', addresses: [{ address: MAIN, kind: 'bitcoinAddress' }] },
      400,
      'ContactAddressesInvalid',
      0,
    ],
    ['eleven addresses', { name: 'Alice', addresses: Array(11).fill(good[0]) }, 400, 'ContactAddressLimit'],
    [
      'a text that is no address',
      { name: 'Alice', addresses: [...good, { address: 'Bobs wallet' }] },
      400,
      'ContactAddressUnrecognized',
      1,
    ],
    ['an invoice', { name: 'Alice', addresses: [{ address: bolt11Invoice() }] }, 400, 'ContactAddressNotReusable', 0],
    [
      'an address nothing here pays',
      { name: 'Alice', addresses: [...good, { address: 'alice@printer.local' }] },
      400,
      'ContactAddressUnsupported',
      1,
    ],
    [
      'the same address twice',
      { name: 'Alice', addresses: [...good, { address: `bitcoin:${MAIN.toUpperCase()}` }] },
      409,
      'ContactAddressDuplicate',
      1,
    ],
  ];

  // As objects: jest hands a row shorter than the parameters its `done` callback in place of the missing index.
  const refused = REFUSED.map(([what, body, status, code, index]) => ({ what, body, status, code, index }));

  it.each(refused)('refuses $what on create and change, and stores nothing', async ({ body, status, code, index }) => {
    const baseUrl = await start();
    for (const path of ['', `/${ID}`]) {
      const answer = await request(baseUrl, 'POST', path, body);
      expect(answer).toMatchObject({ status, cache: 'no-store' });
      // The whole answer: its sentence, and never the name or an address.
      expect(answer.body).toEqual({
        statusCode: status,
        code,
        message: code,
        ...WALLET_ERROR_CATALOG[code as keyof typeof WALLET_ERROR_CATALOG],
        ...(index === undefined ? {} : { index }),
      });
    }
    untouched();
  });

  it('counts a name in characters, as the database does', async () => {
    const baseUrl = await start();
    const name = '🦊'.repeat(64);
    expect((await request(baseUrl, 'POST', '', { name, addresses: good })).status).toBe(201);
    expect((await request(baseUrl, 'POST', '', { name: `${name}a`, addresses: good })).status).toBe(400);
    expect(store.create.mock.calls.map(([, given]) => given)).toEqual([name]);
  });

  it('refuses a create without its name or its addresses, and a change without either', async () => {
    const baseUrl = await start();
    const codeOf = async (path: string, body?: unknown) => {
      const answer = await request(baseUrl, 'POST', path, body);
      return [answer.status, answer.body.code];
    };
    expect(await codeOf('', {})).toEqual([400, 'ContactNameInvalid']);
    expect(await codeOf('')).toEqual([400, 'ContactNameInvalid']);
    expect(await codeOf('', { name: 'Alice' })).toEqual([400, 'ContactAddressesInvalid']);
    expect(await codeOf(`/${ID}`, {})).toEqual([400, 'BadRequest']);
    expect(await codeOf(`/${ID}`)).toEqual([400, 'BadRequest']);
    untouched();
  });

  it('refuses an unknown field with 400 BadRequest and does not echo its value', async () => {
    const baseUrl = await start();
    for (const path of ['', `/${ID}`]) {
      for (const body of [{ name: 'Alice', addresses: good, note: 'do-not-echo' }, [{ name: 'Alice' }]]) {
        const answer = await request(baseUrl, 'POST', path, body);
        expect([answer.status, answer.body.code]).toEqual([400, 'BadRequest']);
        expect(JSON.stringify(answer.body)).not.toMatch(/do-not-echo|Alice|bc1/);
      }
    }
    untouched();
  });

  it('answers 404 ContactNotFound for an id that is none, before the values of the body', async () => {
    const baseUrl = await start();
    for (const id of ['1', ID.toUpperCase().replace('C1', 'CF'), `${ID}0`, 'all']) {
      for (const [path, body] of [
        [`/${id}`, { name: '' }],
        [`/${id}`, { name: 'Bob' }],
        [`/${id}/delete`, undefined],
        [`/${id}/delete-unchanged`, { version: VERSION }],
        [`/${id}/delete-unchanged`, { version: '' }],
      ] as const) {
        const answer = await request(baseUrl, 'POST', path, body);
        expect(answer.status).toBe(404);
        expect(answer.body).toEqual({
          statusCode: 404,
          code: 'ContactNotFound',
          message: 'ContactNotFound',
          ...WALLET_ERROR_CATALOG.ContactNotFound,
        });
      }
    }
    untouched();
  });

  it('refuses a recovery phrase or a private key in any field, before every other check', async () => {
    const baseUrl = await start();
    for (const secret of [MNEMONIC, WIF_MAIN]) {
      for (const body of [
        { name: secret, addresses: good },
        { name: 'Alice', addresses: [{ address: secret }] },
        { name: 'Alice', addresses: good, note: secret },
      ]) {
        for (const path of ['', `/${ID}`, '/1']) {
          const answer = await request(baseUrl, 'POST', path, body);
          expect([answer.status, answer.body.code]).toEqual([400, 'PlaintextSecretRefused']);
          expect(JSON.stringify(answer.body)).not.toContain(secret);
        }
      }
    }
    untouched();
  });

  it('needs a live session on every route, before every other check', async () => {
    const baseUrl = await start();
    for (const [method, path, body] of [
      ['GET', '', undefined],
      ['POST', '', { name: MNEMONIC }],
      ['POST', `/${ID}`, { note: 1 }],
      ['POST', `/${ID}/delete`, undefined],
      ['POST', `/${ID}/delete-unchanged`, { version: VERSION }],
    ] as const) {
      const none = await request(baseUrl, method, path, body, '');
      expect(none).toMatchObject({ status: 401, cache: 'no-store', body: { code: 'SessionRequired' } });
      const dead = await request(baseUrl, method, path, body, 'ended');
      expect(dead).toMatchObject({ status: 401, cache: 'no-store', body: { code: 'SessionInvalid' } });
    }
    untouched();
  });

  it('passes on the refusals of the store, the duplicate with its contact', async () => {
    const baseUrl = await start();
    const contact = { id: ADDRESS_ID, name: 'Bob' };
    store.create.mockRejectedValueOnce(walletError(409, 'ContactLimit'));
    store.change.mockRejectedValueOnce(walletError(409, 'ContactAddressDuplicate', { index: 0, contact }));
    expect(await request(baseUrl, 'POST', '', { name: 'Alice', addresses: good })).toMatchObject({
      status: 409,
      body: { code: 'ContactLimit', ...WALLET_ERROR_CATALOG.ContactLimit },
    });
    const duplicate = await request(baseUrl, 'POST', `/${ID}`, { addresses: good });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toEqual({
      statusCode: 409,
      code: 'ContactAddressDuplicate',
      message: 'ContactAddressDuplicate',
      ...WALLET_ERROR_CATALOG.ContactAddressDuplicate,
      index: 0,
      contact,
    });
  });

  it('answers 429 ContactsRateLimited with Retry-After once the account used its budget', async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    try {
      const baseUrl = await start();
      const limiter = (app as INestApplication).get(ContactsLimiter);
      for (let n = 0; n < CONTACT_WRITES_PER_HOUR; n++) {
        expect(limiter.take('write', ACCOUNT)).toBeUndefined();
      }
      jest.setSystemTime(1_000_000 + 60_000);
      const retryAfter = String((CONTACTS_WINDOW_MS - 60_000) / 1000);
      for (const [path, body] of [
        ['', { name: '' }],
        [`/${ID}`, { name: 'Bob' }],
        ['/1/delete', undefined],
        ['/1/delete-unchanged', { version: VERSION }],
      ] as const) {
        expect(await request(baseUrl, 'POST', path, body)).toMatchObject({
          status: 429,
          retryAfter,
          body: { code: 'ContactsRateLimited', ...WALLET_ERROR_CATALOG.ContactsRateLimited },
        });
      }
      untouched();
      // Reads have a budget of their own.
      expect((await request(baseUrl, 'GET')).status).toBe(200);
      for (let n = 1; n < CONTACT_READS_PER_HOUR; n++) {
        limiter.take('read', ACCOUNT);
      }
      expect(await request(baseUrl, 'GET')).toMatchObject({ status: 429, body: { code: 'ContactsRateLimited' } });
      // Another account is not affected.
      expect(limiter.take('write', 'other')).toBeUndefined();
      expect(limiter.take('read', 'other')).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('writes no name and no address into a log or an error, also when the database fails', async () => {
    const lines: unknown[] = [];
    const write = (...parts: unknown[]) => void lines.push(...parts);
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      jest.spyOn(console, method).mockImplementation(write),
    );
    try {
      const baseUrl = await start({ logger: { log: write, warn: write, error: write, debug: write, verbose: write } });
      const body = { name: 'Private Person', addresses: good };
      const failure = new QueryFailedError('INSERT', ['Private Person', MAIN], new Error(`Private Person ${MAIN}`));
      const answers = [
        await request(baseUrl, 'POST', '', body),
        await request(baseUrl, 'POST', `/${ID}`, body),
        await request(baseUrl, 'POST', '', { ...body, addresses: [{ address: `${MAIN}q` }] }),
      ];
      store.create.mockRejectedValueOnce(failure);
      store.change.mockRejectedValueOnce(failure);
      const failed = [await request(baseUrl, 'POST', '', body), await request(baseUrl, 'POST', `/${ID}`, body)];
      expect([...answers, ...failed].map(({ status }) => status)).toEqual([201, 200, 400, 500, 500]);
      for (const answer of [answers[2], ...failed]) {
        expect(JSON.stringify(answer.body)).not.toMatch(/Private|bc1/);
      }
      const text = () =>
        lines.map((line) => (line instanceof Error ? `${line.stack}` : JSON.stringify(line))).join('\n');
      // The line of a request follows its answer: wait for the five of this test, however long they take.
      while ((text().match(/response-time /g) ?? []).length < 5) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(text()).toContain('POST /v1/wallet/contacts/{id}');
      expect(text()).not.toMatch(/Private|bc1/);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});
