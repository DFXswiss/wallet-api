import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HDKey } from '@scure/bip32';
import { DataSource } from 'typeorm';
import { REGTEST_ENVIRONMENTS, chainNetwork } from '../../src/bitcoin/chain/chain-networks';
import {
  ChainService,
  FEE_STALE_AFTER_MS,
  MAX_DESCRIPTORS_PER_ACCOUNT,
  MAX_DESCRIPTOR_LENGTH,
} from '../../src/bitcoin/chain/chain.service';
import { ChainStore } from '../../src/bitcoin/chain/chain.store';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../../src/bitcoin/bitcoin-limits';
import { descriptorChecksum } from '../../src/bitcoin/chain/wallet-descriptor';
import { freshSchema } from '../sync/support/database';
import { TEST_VERSIONS, fundingTx, testAccount } from '../sync/support/chain-fixtures';

/** The base58 account key of a descriptor body. */
const descriptorAccountKeyText = (body: string): string =>
  (/\]([1-9A-HJ-NP-Za-km-z]+)\//.exec(body) as RegExpExecArray)[1];
import { allFamiliesOff, allFamiliesOn } from '../wallet-families.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000000c2';

/** The wallet error code of a rejected call, e.g. `404 EsploraNotConfigured`. */
async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code?: string };
      return `${error.getStatus()} ${body.code}`;
    }
    throw error;
  }
  throw new Error('expected a rejection');
}

describe('the Bitcoin read routes from the database (step 3)', () => {
  let source: DataSource;
  let environment: string;
  let service: ChainService;
  const account = testAccount(Buffer.alloc(32, 8));
  const A = account.address(0, 0);
  const B = account.address(0, 1);

  const build = (families = allFamiliesOn()) =>
    new ChainService(
      { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) } as unknown as ConfigService,
      new ChainStore(source),
      families,
    );

  beforeAll(async () => {
    source = await freshSchema();
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER_ACCOUNT]);
  });

  afterAll(() => source.destroy());

  beforeEach(async () => {
    await source.query(
      'TRUNCATE "btc_utxo", "btc_address_transaction", "btc_transaction", "btc_watched_address", ' +
        '"btc_wallet_descriptor", "btc_chain_tip", "btc_fee_estimate", "btc_outgoing_transaction"',
    );
    environment = 'loc';
    service = build();
  });

  const tip = (height: number, nodeHeight: number | null) =>
    source.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ('BitcoinRegtest', $1, $2, $3, now())`,
      [height, 'ab'.repeat(32), nodeHeight],
    );

  describe('networks', () => {
    it('answers known networks, regtest only outside prd', () => {
      expect(REGTEST_ENVIRONMENTS).toEqual(['stg', 'dev', 'loc']);
      expect(chainNetwork('prd', 'Bitcoin').blockchain).toBe('Bitcoin');
      expect(chainNetwork('stg', 'BitcoinRegtest').blockchain).toBe('BitcoinRegtest');
      expect(() => chainNetwork('prd', 'BitcoinRegtest')).toThrow(HttpException);
      expect(() => chainNetwork(undefined, 'BitcoinRegtest')).toThrow(HttpException);
      expect(() => chainNetwork('loc', 'Litecoin')).toThrow(HttpException);
    });
  });

  describe('POST account', () => {
    it('adds unknown addresses for the sync service and answers them as syncing', async () => {
      await tip(100, 100);
      const view = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A, A.toUpperCase(), B] });
      expect(view).toMatchObject({ tipHeight: 100, complete: false, syncedAt: null });
      expect(view.addresses.map((entry) => [entry.address, entry.syncing])).toEqual([
        [A, true],
        [B, true],
      ]);
      const rows = await source.query(
        `SELECT "address", "wallet_account_id", "status", "last_requested_at" IS NOT NULL AS "requested"
         FROM "btc_watched_address" ORDER BY "address"`,
      );
      expect(rows).toEqual(
        [A, B].sort().map((address) => ({ address, wallet_account_id: ACCOUNT, status: 'pending', requested: true })),
      );
    });

    it('answers the synced rows: balances, outputs, history, complete', async () => {
      await tip(101, 101);
      const funding = fundingTx([[A, 5_000n]]);
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "synced_at",
           "synced_tip_height", "confirmed_balance", "scripthash")
         VALUES ('BitcoinRegtest', $1, $2, 'synced', now(), 101, 5000, 'x')`,
        [A, OTHER_ACCOUNT],
      );
      await source.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_hash", "block_time",
           "fee", "vsize", "status", "synced_at")
         VALUES ('BitcoinRegtest', $1, $2, 101, $3, now(), 150, 100, 'confirmed', now())`,
        [funding.txid, funding.hex, 'cd'.repeat(32)],
      );
      await source.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ('BitcoinRegtest', $1, $2, 5000, 0, 101)`,
        [A, funding.txid],
      );
      // An unconfirmed payment whose fee is unknown (no input of it is in the history).
      const incoming = fundingTx([[A, 700n]]);
      await source.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "fee", "vsize", "status", "synced_at")
         VALUES ('BitcoinRegtest', $1, $2, NULL, 100, 'mempool', now())`,
        [incoming.txid, incoming.hex],
      );
      await source.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent")
         VALUES ('BitcoinRegtest', $1, $2, 700, 0)`,
        [A, incoming.txid],
      );
      await source.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
           "spent_by_txid", "synced_at")
         VALUES ('BitcoinRegtest', $1, 0, $2, 5000, '00', 101, NULL, now()),
                ('BitcoinRegtest', $3, 0, $2, 7, '00', 101, $1, now())`,
        [funding.txid, A, 'ef'.repeat(32)],
      );
      const view = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A], historyLimit: 10 });
      expect(view).toMatchObject({
        balance: { confirmed: 5_000, unconfirmed: 0, total: 5_000 },
        complete: true,
        historyLimit: 10,
        utxos: [{ txid: funding.txid, vout: 0, value: 5_000, confirmations: 1 }],
        history: [
          { txid: incoming.txid, netAmount: 700, direction: 'incoming', confirmations: 0, fee: 0, confirmed: false },
          { txid: funding.txid, netAmount: 5_000, direction: 'incoming', confirmations: 1, fee: 150 },
        ],
      });
      expect(view.syncedAt).toEqual(expect.any(String));
      // The address keeps the account it was first requested by.
      expect(await source.query(`SELECT "wallet_account_id" FROM "btc_watched_address"`)).toEqual([
        { wallet_account_id: OTHER_ACCOUNT },
      ]);
    });

    it('leaves the inputs of queued and broadcast outgoing transactions out of the outputs (step 6)', async () => {
      await tip(101, 101);
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "synced_at",
           "synced_tip_height", "confirmed_balance", "scripthash")
         VALUES ('BitcoinRegtest', $1, $2, 'synced', now(), 101, 6000, 'x')`,
        [A, ACCOUNT],
      );
      const [queued, broadcast, rejected, free] = ['a1', 'b2', 'c3', 'd4'].map((byte) => byte.repeat(32));
      await source.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
           "spent_by_txid", "synced_at")
         SELECT 'BitcoinRegtest', t, 0, $1, 1500, '00', 101, NULL, now() FROM unnest($2::text[]) AS t`,
        [A, [queued, broadcast, rejected, free]],
      );
      const outgoing = (txid: string, input: string, status: string) =>
        source.query(
          `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
             "amount", "fee", "destination", "status")
           VALUES ('BitcoinRegtest', $1, $2, '00', $3, 1, 1, 'x', $4)`,
          [txid, ACCOUNT, JSON.stringify([{ txid: input, vout: 0 }]), status],
        );
      await outgoing('e5'.repeat(32), queued, 'queued');
      await outgoing('f6'.repeat(32), broadcast, 'broadcast');
      await outgoing('a7'.repeat(32), rejected, 'rejected');
      const view = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      expect(view.utxos.map((utxo) => utxo.txid).sort()).toEqual([rejected, free].sort());
      // The balance is the chain's; the reservation only keeps the outputs from being offered again.
      expect(view.balance.confirmed).toBe(6000);
    });

    it('answers from the registered descriptors without addresses', async () => {
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', {}))).toBe('404 DescriptorNotRegistered');
      const registered = await service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', account.descriptor);
      // Registered, the sync service has not derived anything yet.
      expect(await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: null as never })).toMatchObject({
        addresses: [],
        complete: false,
      });
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
         VALUES ('BitcoinRegtest', $1, $3, 0, 1), ('BitcoinRegtest', $2, $3, 0, 0)`,
        [B, A, registered.descriptorId],
      );
      const view = await service.account(ACCOUNT, 'BitcoinRegtest', {});
      expect(view.addresses.map((entry) => entry.address)).toEqual([A, B]);
    });

    it('checks the blockchain, the addresses, and the history limit', async () => {
      expect(await failure(service.account(ACCOUNT, 'Litecoin', { addresses: [A] }))).toBe('404 EsploraNotConfigured');
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [] }))).toBe('400 AddressInvalid');
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A], historyLimit: 0 }))).toBe(
        '400 HistoryLimitInvalid',
      );
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A], historyLimit: 1.5 }))).toBe(
        '400 HistoryLimitInvalid',
      );
    });
  });

  describe('GET fees', () => {
    const fees = (estimates: Record<string, number>, age = 0) =>
      source.query(
        `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "synced_at") VALUES ('BitcoinRegtest', $1, $2)`,
        [JSON.stringify(estimates), new Date(Date.now() - age)],
      );

    it('answers the stored estimates, fresh or stale', async () => {
      await fees({ '1': 20.5, '6': 10, '144': 2 });
      const fresh = await service.fees('BitcoinRegtest');
      expect(fresh).toMatchObject({
        blockchain: 'BitcoinRegtest',
        source: 'sync',
        unit: 'sat/vB',
        rates: { fast: 21, normal: 10, slow: 2 },
        stale: false,
      });
      const later = new Date(Date.now() + FEE_STALE_AFTER_MS + 1000);
      expect(await service.fees('BitcoinRegtest', later)).toMatchObject({ stale: true, syncedAt: fresh.syncedAt });
    });

    it('answers the fallback rates outside prd when there is no estimate, else 503', async () => {
      expect(await service.fees('BitcoinRegtest')).toEqual({
        blockchain: 'BitcoinRegtest',
        source: 'fallback',
        unit: 'sat/vB',
        rates: { fast: 3, normal: 2, slow: 1 },
        syncedAt: null,
        stale: false,
      });
      await fees({});
      expect(await service.fees('BitcoinRegtest')).toMatchObject({ source: 'fallback', syncedAt: expect.any(String) });
      environment = 'prd';
      expect(await failure(service.fees('Bitcoin'))).toBe('503 FeeEstimatesUnavailable');
      environment = undefined as unknown as string;
      expect(await failure(service.fees('BitcoinTestnet4'))).toBe('503 FeeEstimatesUnavailable');
    });
  });

  describe('GET esplora/:blockchain/*', () => {
    it('answers tip height, tip hash, and fee estimates in Esplora format', async () => {
      expect(await failure(service.esplora('BitcoinRegtest', 'blocks/tip/height'))).toBe('503 ChainNotSynced');
      expect(await failure(service.esplora('BitcoinRegtest', 'fee-estimates'))).toBe('503 ChainNotSynced');
      await tip(123, 123);
      await source.query(
        `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "synced_at") VALUES ('BitcoinRegtest', $1, now())`,
        [JSON.stringify({ '1': 3.5 })],
      );
      // `syncedAt` (the time the sync service wrote the row) becomes `Last-Modified`.
      expect(await service.esplora('BitcoinRegtest', 'blocks/tip/height')).toEqual({
        contentType: 'text/plain',
        body: '123',
        syncedAt: expect.any(Date),
      });
      expect(await service.esplora('BitcoinRegtest', 'blocks/tip/hash')).toEqual({
        contentType: 'text/plain',
        body: 'ab'.repeat(32),
        syncedAt: expect.any(Date),
      });
      expect(await service.esplora('BitcoinRegtest', 'fee-estimates')).toEqual({
        contentType: 'application/json',
        body: '{"1":3.5}',
        syncedAt: expect.any(Date),
      });
    });

    it('keeps the order of the former checks', async () => {
      expect(await failure(build(allFamiliesOff()).esplora('BitcoinRegtest', 'blocks/tip/height'))).toBe(
        '403 WalletFamilyDisabled',
      );
      environment = 'prd';
      expect(await failure(service.esplora('BitcoinRegtest', 'blocks/tip/height'))).toBe('404 EsploraNotConfigured');
      environment = 'loc';
      expect(await failure(service.esplora('BitcoinRegtest', '../x'))).toBe('400 EsploraPathInvalid');
      expect(await failure(service.esplora('BitcoinRegtest', 'blocks/tip/height', 'nope'))).toBe(
        '400 EsploraPathInvalid',
      );
      expect(await failure(service.esplora('BitcoinRegtest', 'address/x'))).toBe('403 EsploraPathNotAllowed');
      expect(await failure(service.esplora('BitcoinRegtest', 'blocks/tip/height', '?a=1'))).toBe(
        '400 EsploraPathInvalid',
      );
    });
  });

  describe('POST descriptor', () => {
    it('registers a descriptor once in its normalized form and answers the registration again', async () => {
      const apostrophes = account.body.replace(/h(?=[/\]])/g, "'");
      const first = await service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', apostrophes);
      expect(first).toEqual({ descriptorId: expect.any(String), descriptor: account.descriptor, scannedAt: null });
      await source.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = '2026-12-01T10:00:00Z'`);
      expect(await service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', account.descriptor)).toEqual({
        descriptorId: first.descriptorId,
        descriptor: account.descriptor,
        scannedAt: '2026-12-01T10:00:00.000Z',
      });
      expect(await source.query(`SELECT count(*)::int AS "count" FROM "btc_wallet_descriptor"`)).toEqual([
        { count: 1 },
      ]);
      expect(await failure(service.registerDescriptor(OTHER_ACCOUNT, 'BitcoinRegtest', account.descriptor))).toBe(
        '409 DescriptorRegisteredElsewhere',
      );
    });

    it('identifies a descriptor by its account key, whatever the spelling of its origin', async () => {
      const first = await service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', account.descriptor);
      // The fingerprint in upper case, and another fingerprint before the same key: the same account key.
      const upper = account.body.replace(/^wpkh\(\[([0-9a-f]{8})/, (_m, fp: string) => `wpkh([${fp.toUpperCase()}`);
      const otherOrigin = account.body.replace(/^wpkh\(\[[0-9a-f]{8}/, 'wpkh([deadbeef');
      for (const spelling of [upper, otherOrigin]) {
        expect(await service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', spelling)).toEqual(first);
        expect(await failure(service.registerDescriptor(OTHER_ACCOUNT, 'BitcoinRegtest', spelling))).toBe(
          '409 DescriptorRegisteredElsewhere',
        );
      }
      expect(await source.query(`SELECT count(*)::int AS "count" FROM "btc_wallet_descriptor"`)).toEqual([
        { count: 1 },
      ]);
      // A new upper-case fingerprint is stored in lower case.
      const other = testAccount(Buffer.alloc(32, 77));
      const stored = await service.registerDescriptor(
        OTHER_ACCOUNT,
        'BitcoinRegtest',
        other.body.replace(/^wpkh\(\[([0-9a-f]{8})/, (_m, fp: string) => `wpkh([${fp.toUpperCase()}`),
      );
      expect(stored.descriptor).toBe(other.descriptor);
    });

    it('identifies a descriptor by its key material, not by the encoding of its account key', async () => {
      // The victim's account key re-encoded with another parent fingerprint and child number: the same chain code and
      // public key, so the same addresses, but another base58 text (and checksum).
      const victim = HDKey.fromExtendedKey(descriptorAccountKeyText(account.body), TEST_VERSIONS);
      const reencoded = new HDKey({
        versions: TEST_VERSIONS,
        depth: 3,
        parentFingerprint: 0x01020304,
        index: 0x80000005,
        chainCode: victim.chainCode as Uint8Array,
        publicKey: victim.publicKey as Uint8Array,
      }).publicExtendedKey;
      expect(reencoded).not.toBe(victim.publicExtendedKey);
      const body = account.body.replace(victim.publicExtendedKey, reencoded);
      const attacker = await service.registerDescriptor(
        OTHER_ACCOUNT,
        'BitcoinRegtest',
        `${body}#${descriptorChecksum(body)}`,
      );
      expect(await failure(service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', account.descriptor))).toBe(
        '409 DescriptorRegisteredElsewhere',
      );
      expect(await service.registerDescriptor(OTHER_ACCOUNT, 'BitcoinRegtest', account.descriptor)).toEqual(attacker);
      expect(await source.query(`SELECT count(*)::int AS "count" FROM "btc_wallet_descriptor"`)).toEqual([
        { count: 1 },
      ]);
    });

    it('refuses what is no public BIP-84 descriptor of the network', async () => {
      const bare = account.body.replace(/\[[^\]]*\]/, '');
      const legacyPath = account.body.replace('/84h/', '/44h/');
      for (const raw of [
        42,
        '',
        'x'.repeat(MAX_DESCRIPTOR_LENGTH + 1),
        'wpkh(x)',
        `${account.body}#aaaaaaaa`,
        bare,
        legacyPath,
      ]) {
        expect(await failure(service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', raw))).toBe('400 DescriptorInvalid');
      }
      expect(await failure(service.registerDescriptor(ACCOUNT, 'Bitcoin', account.descriptor))).toBe(
        '400 DescriptorInvalid',
      );
    });

    it(`allows ${MAX_DESCRIPTORS_PER_ACCOUNT} descriptors per account and blockchain`, async () => {
      const descriptors = Array.from(
        { length: MAX_DESCRIPTORS_PER_ACCOUNT + 1 },
        (_, index) => testAccount(Buffer.alloc(32, 20 + index)).descriptor,
      );
      for (const descriptor of descriptors.slice(0, MAX_DESCRIPTORS_PER_ACCOUNT)) {
        await service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', descriptor);
      }
      expect(
        await failure(service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', descriptors[MAX_DESCRIPTORS_PER_ACCOUNT])),
      ).toBe('409 TooManyDescriptors');
      // One of its own again is still answered.
      expect((await service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', descriptors[0])).descriptor).toBe(
        descriptors[0],
      );
      // Another account's descriptor does not count as its own.
      await service.registerDescriptor(OTHER_ACCOUNT, 'BitcoinRegtest', account.descriptor);
      expect(await failure(service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', account.descriptor))).toBe(
        '409 DescriptorRegisteredElsewhere',
      );
    });

    it('does not let parallel registrations pass the limit together', async () => {
      const descriptors = Array.from(
        { length: MAX_DESCRIPTORS_PER_ACCOUNT + 3 },
        (_, index) => testAccount(Buffer.alloc(32, 40 + index)).descriptor,
      );
      const results = await Promise.allSettled(
        descriptors.map((descriptor) => service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', descriptor)),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(MAX_DESCRIPTORS_PER_ACCOUNT);
      expect(
        await source.query(
          `SELECT count(*)::int AS "count" FROM "btc_wallet_descriptor" WHERE "wallet_account_id" = $1`,
          [ACCOUNT],
        ),
      ).toEqual([{ count: MAX_DESCRIPTORS_PER_ACCOUNT }]);
    });
  });

  describe('requested addresses', () => {
    /** Fills the account up to `count` requested addresses of BitcoinRegtest (placeholders, never synced). */
    const fill = (count: number) =>
      source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id")
         SELECT 'BitcoinRegtest', 'placeholder-' || n, $1 FROM generate_series(1, $2::int) AS n`,
        [ACCOUNT, count],
      );

    it(`caps the addresses an account may request at ${MAX_REQUESTED_ADDRESSES_PER_ACCOUNT}`, async () => {
      await tip(100, 100);
      await fill(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 1);
      // Two new addresses would pass the cap: nothing is written.
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A, B] }))).toBe(
        '409 TooManyAddresses',
      );
      expect(await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address"`)).toEqual([
        { n: MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 1 },
      ]);
      // One more fits, and a known address is always answered.
      await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      // Another account is not limited by it; an address another account requested counts for that one only.
      await service.account(OTHER_ACCOUNT, 'BitcoinRegtest', { addresses: [A, B] });
      expect(await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address"`)).toEqual([
        { n: MAX_REQUESTED_ADDRESSES_PER_ACCOUNT + 1 },
      ]);
    });

    it(`counts an address for ${REQUESTED_ADDRESSES_WINDOW_DAYS} days from its last request`, async () => {
      await tip(100, 100);
      await fill(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] }))).toBe(
        '409 TooManyAddresses',
      );
      // One address the wallet stopped asking for leaves the count after the window (its last request decides, also
      // when it was first requested recently): the account is not locked out.
      await source.query(
        `UPDATE "btc_watched_address" SET "last_requested_at" = now() - make_interval(days => $1::int + 1)
         WHERE "address" = 'placeholder-1'`,
        [REQUESTED_ADDRESSES_WINDOW_DAYS],
      );
      await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      expect(
        await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address" WHERE "address" = $1`, [A]),
      ).toEqual([{ n: 1 }]);
      // A took the free place: the next new address is refused again.
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [B] }))).toBe(
        '409 TooManyAddresses',
      );
      // Without a last request, the first request counts.
      await source.query(
        `UPDATE "btc_watched_address" SET "first_requested_at" = now() - make_interval(days => $1::int + 1)
         WHERE "address" = 'placeholder-2'`,
        [REQUESTED_ADDRESSES_WINDOW_DAYS],
      );
      await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [B] });
    });

    it('reads only the newest transactions up to the history limit', async () => {
      await tip(110, 110);
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "scripthash")
         VALUES ('BitcoinRegtest', $1, $2, 'synced', 'x')`,
        [A, ACCOUNT],
      );
      const txids = ['a1', 'b2', 'c3'].map((byte) => byte.repeat(32));
      for (const [index, txid] of txids.entries()) {
        await source.query(
          `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
             "synced_at")
           VALUES ('BitcoinRegtest', $1, $2, $3, 1, 100, 'confirmed', now())`,
          [txid, fundingTx([[A, 1_000n]]).hex, 100 + index],
        );
        await source.query(
          `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
           VALUES ('BitcoinRegtest', $1, $2, 1000, 0, $3)`,
          [A, txid, 100 + index],
        );
      }
      const store = new ChainStore(source);
      expect((await store.history('BitcoinRegtest', [A], 2)).map((row) => row.txid)).toEqual([txids[2], txids[1]]);
      // `alongside` reads on the same snapshot (the outbox of step 6 in the route).
      const view = await service.account(ACCOUNT, 'BitcoinRegtest', { historyLimit: 2, addresses: [A] }, (db) =>
        db.query(`SELECT count(*)::int AS "n" FROM "btc_transaction"`),
      );
      expect(view.history.map((entry) => entry.txid)).toEqual([txids[2], txids[1]]);
      expect(view.historyComplete).toBe(false);
      expect(view.alongside).toEqual([{ n: 3 }]);
    });
  });
});
