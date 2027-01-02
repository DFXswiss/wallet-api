import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HDKey } from '@scure/bip32';
import { DataSource } from 'typeorm';
import {
  HOSTED_BITCOIN_BLOCKCHAINS,
  REGTEST_ENVIRONMENTS,
  bitcoinBlockchainsOf,
  chainNetwork,
} from '../../src/bitcoin/chain/chain-networks';
import {
  ChainService,
  FEE_STALE_AFTER_MS,
  MAX_DESCRIPTORS_PER_ACCOUNT,
  MAX_DESCRIPTOR_LENGTH,
} from '../../src/bitcoin/chain/chain.service';
import { HISTORY_TOO_LONG } from '../../src/bitcoin/chain/address-request';
import {
  ChainStore,
  WAITING_REQUESTS,
  WAITING_REQUESTS_OF_ALL,
  requestWatchedAddresses,
} from '../../src/bitcoin/chain/chain.store';
import {
  MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
  MAX_WAITING_REQUESTS,
  REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
  REQUESTED_ADDRESSES_WINDOW_DAYS,
  WAITING_REQUESTS_WINDOW_HOURS,
} from '../../src/bitcoin/bitcoin-limits';
import { descriptorChecksum } from '../../src/bitcoin/chain/wallet-descriptor';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { SyncDatabase } from '../../src/sync/database';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { TEST_VERSIONS, fundingTx, testAccount } from '../sync/support/chain-fixtures';

/** The base58 account key of a descriptor body. */
const descriptorAccountKeyText = (body: string): string =>
  (/\]([1-9A-HJ-NP-Za-km-z]+)\//.exec(body) as RegExpExecArray)[1];
import { allFamiliesOff, allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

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
        '"btc_wallet_descriptor", "btc_chain_tip", "btc_fee_estimate", "btc_outgoing_transaction", ' +
        '"btc_address_request"',
    );
    environment = 'loc';
    service = build();
  });

  /** The account asked for the address before its last sync (an hour ago). */
  const requested = (address: string, walletAccountId = ACCOUNT) =>
    source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
       VALUES ('BitcoinRegtest', $1, $2, now() - interval '1 hour')`,
      [walletAccountId, address],
    );
  /** What one pass of the sync service does to the rows that matter here: synced now. */
  const syncPass = () =>
    source.query(`UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now(), "scripthash" = 'x'`);

  const tip = (height: number, nodeHeight: number | null) =>
    source.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ('BitcoinRegtest', $1, $2, $3, now())`,
      [height, 'ab'.repeat(32), nodeHeight],
    );

  describe('networks', () => {
    it('answers mainnet and Mutinynet in every environment, testnet4 and regtest only on loc', () => {
      // The environments of the Waystone experiment are its own: they give no Bitcoin route another blockchain.
      expect(REGTEST_ENVIRONMENTS).toEqual(['prd', 'stg', 'dev', 'loc']);
      expect(HOSTED_BITCOIN_BLOCKCHAINS).toEqual(['Bitcoin', 'BitcoinMutinynet']);
      for (const environment of ['prd', 'stg', 'dev', undefined]) {
        expect(bitcoinBlockchainsOf(environment)).toEqual(['Bitcoin', 'BitcoinMutinynet']);
        expect(chainNetwork(environment, 'Bitcoin').blockchain).toBe('Bitcoin');
        expect(chainNetwork(environment, 'BitcoinMutinynet').blockchain).toBe('BitcoinMutinynet');
        expect(() => chainNetwork(environment, 'BitcoinRegtest')).toThrow(HttpException);
        expect(() => chainNetwork(environment, 'BitcoinTestnet4')).toThrow(HttpException);
      }
      expect(bitcoinBlockchainsOf('loc')).toEqual(['Bitcoin', 'BitcoinMutinynet', 'BitcoinTestnet4', 'BitcoinRegtest']);
      expect(chainNetwork('loc', 'BitcoinRegtest').blockchain).toBe('BitcoinRegtest');
      expect(chainNetwork('loc', 'BitcoinTestnet4').blockchain).toBe('BitcoinTestnet4');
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
      // Another account watches A; this account asks for it the first time: answered as if nobody watched it.
      const first = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A], historyLimit: 10 });
      expect(first).toMatchObject({
        balance: { confirmed: 0, unconfirmed: 0, total: 0 },
        addresses: [{ address: A, syncing: true, txCount: 0 }],
        utxos: [],
        history: [],
        complete: false,
        syncedAt: null,
      });
      // Asked again before the sync service synced A since: still the same answer.
      const again = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A], historyLimit: 10 });
      expect(again).toMatchObject({ balance: { total: 0 }, addresses: [{ syncing: true }], utxos: [], history: [] });
      await syncPass();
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
      await requested(A);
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
      // Rates below 1 sat/vB stay, rounded up to 0.1 sat/vB.
      await fees({ '1': 20.5, '6': 0.621, '144': 0.2 });
      const fresh = await service.fees('BitcoinRegtest');
      expect(fresh).toMatchObject({
        blockchain: 'BitcoinRegtest',
        source: 'sync',
        unit: 'sat/vB',
        rates: { fast: 20.5, normal: 0.7, slow: 0.2 },
        stale: false,
      });
      const later = new Date(Date.now() + FEE_STALE_AFTER_MS + 1000);
      expect(await service.fees('BitcoinRegtest', later)).toMatchObject({ stale: true, syncedAt: fresh.syncedAt });
    });

    it('answers the fallback rates of a test network in every environment when there is no estimate, else 503', async () => {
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
      expect(await service.fees('BitcoinMutinynet')).toMatchObject({ source: 'fallback', rates: { fast: 3 } });
      environment = undefined as unknown as string;
      expect(await service.fees('BitcoinMutinynet')).toMatchObject({ source: 'fallback', rates: { fast: 3 } });
      expect(await failure(service.fees('BitcoinTestnet4'))).toBe('404 EsploraNotConfigured');
    });

    it('answers nextBlock from the histogram the sync service stored (feature nextBlockFee), none without one', async () => {
      const url = new URL(testDatabaseUrl());
      url.searchParams.set('options', '-c role=wallet_sync');
      const syncDb = SyncDatabase.connect(url.toString(), new MemoryLogger());
      try {
        // Written as the fee job of the sync service writes it, read through ChainStore as GET fees reads it.
        const store = new BitcoinStore(syncDb, 'BitcoinRegtest');
        const withNextBlock = new ChainService(
          { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) } as unknown as ConfigService,
          new ChainStore(source),
          allFamiliesOn(),
          featuresWith({ nextBlockFee: true }),
        );
        // electrs' bands: 5,000 vB in [16, 32), then 20,000 vB in [8, 16): 10,000 vB are reached in the band labelled
        // 15, so nextBlock is 16, above `fast` (5).
        await store.saveFees({ '1': 5, '6': 2, '144': 1 }, [
          [31, 5_000],
          [15, 20_000],
          [7, 1_000_000],
        ]);
        expect(await withNextBlock.fees('BitcoinRegtest')).toMatchObject({
          source: 'sync',
          rates: { fast: 5, normal: 2, slow: 1 },
          nextBlock: 16,
        });
        // The switch off: no nextBlock from the same row.
        expect(await service.fees('BitcoinRegtest')).not.toHaveProperty('nextBlock');
        // No histogram stored (the server refused the method): no nextBlock.
        await store.saveFees({ '1': 5, '6': 2, '144': 1 }, null);
        const without = await withNextBlock.fees('BitcoinRegtest');
        expect(without).toMatchObject({ source: 'sync', rates: { fast: 5, normal: 2, slow: 1 } });
        expect(without).not.toHaveProperty('nextBlock');
      } finally {
        await syncDb.close();
      }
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
    const fill = (count: number, walletAccountId = ACCOUNT) =>
      source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id")
         SELECT 'BitcoinRegtest', 'placeholder-' || n, $1 FROM generate_series(1, $2::int) AS n`,
        [walletAccountId, count],
      );
    const requests = async (walletAccountId = ACCOUNT) =>
      (
        await source.query(`SELECT count(*)::int AS "n" FROM "btc_address_request" WHERE "wallet_account_id" = $1`, [
          walletAccountId,
        ])
      )[0].n;

    it(`caps the addresses an account may request at ${MAX_REQUESTED_ADDRESSES_PER_ACCOUNT}`, async () => {
      await tip(100, 100);
      await fill(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 1);
      // Two new addresses would pass the cap: nothing is written.
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A, B] }))).toBe(
        '409 TooManyAddresses',
      );
      expect(await requests()).toBe(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 1);
      expect(await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address"`)).toEqual([{ n: 0 }]);
      // One more fits, and an address the account asked for is always answered.
      await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      expect(await requests()).toBe(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      // Another account is not limited by it; its requests count for it alone.
      await service.account(OTHER_ACCOUNT, 'BitcoinRegtest', { addresses: [A, B] });
      expect(await requests(OTHER_ACCOUNT)).toBe(2);
      expect(await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address"`)).toEqual([{ n: 2 }]);
    });

    it(`refuses new addresses of an account with a waiting first sync beyond ${MAX_WAITING_REQUESTS} waiting requests`, async () => {
      await tip(100, 100);
      const [C, D] = [account.address(0, 2), account.address(0, 3)];
      // Requests of another account that wait for their first sync, one below the backlog cap.
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id")
         SELECT 'BitcoinRegtest', 'waiting-' || n, $1 FROM generate_series(1, $2::int) AS n`,
        [OTHER_ACCOUNT, MAX_WAITING_REQUESTS - 1],
      );
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id")
         SELECT 'BitcoinRegtest', 'waiting-' || n, $1 FROM generate_series(1, $2::int) AS n`,
        [OTHER_ACCOUNT, MAX_WAITING_REQUESTS - 1],
      );
      // B is watched and synced for the other account, C for nobody.
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "scripthash",
           "synced_at")
         VALUES ('BitcoinRegtest', $1, $2, 'synced', 'x', now())`,
        [B, OTHER_ACCOUNT],
      );
      // An account with nothing waiting is never refused for the backlog: A is added and waits, the cap is reached.
      const first = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      expect(first.addresses[0].syncing).toBe(true);
      // Now it waits itself: a new address is refused, alike for one someone else watches and one nobody watches.
      for (const address of [B, C]) {
        expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [address] }))).toBe(
          '409 TooManyAddresses',
        );
      }
      expect(await requests()).toBe(1);
      // The address it asked for is still answered.
      expect((await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] })).addresses[0].syncing).toBe(true);
      // Once A synced after its request, nothing of the account waits: it gets new addresses again.
      await source.query(
        `UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now(), "scripthash" = 'x'
         WHERE "address" = $1`,
        [A],
      );
      await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [B] });
      expect(await requests()).toBe(2);
      // B waits for its pass for this account. Addresses in error still count; requests older than the window do not.
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [C] }))).toBe(
        '409 TooManyAddresses',
      );
      await source.query(`UPDATE "btc_watched_address" SET "status" = 'error' WHERE "address" LIKE 'waiting-%'`);
      expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [C] }))).toBe(
        '409 TooManyAddresses',
      );
      await source.query(
        `UPDATE "btc_address_request" SET "first_requested_at" = now() - make_interval(hours => $1::int + 1)
         WHERE "address" LIKE 'waiting-%'`,
        [WAITING_REQUESTS_WINDOW_HOURS],
      );
      await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [C, D] });
      expect(await requests()).toBe(4);
    });

    it('refuses for the backlog exactly beyond the cap, and only an account with a waiting request', async () => {
      await tip(100, 100);
      const [C, D, E, F] = [2, 3, 4, 5].map((index) => account.address(0, index));
      /** Adds the waiting requests `from` to `to` of the other account. */
      const wait = async (from: number, to: number) => {
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id")
           SELECT 'BitcoinRegtest', 'waiting-' || n, $1 FROM generate_series($2::int, $3::int) AS n`,
          [OTHER_ACCOUNT, from, to],
        );
        await source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id")
           SELECT 'BitcoinRegtest', 'waiting-' || n, $1 FROM generate_series($2::int, $3::int) AS n`,
          [OTHER_ACCOUNT, from, to],
        );
      };
      const request = (addresses: string[]) => service.account(ACCOUNT, 'BitcoinRegtest', { addresses });
      await wait(1, MAX_WAITING_REQUESTS - 3);
      // One of its own waits (two below the cap in all): two new ones reach the cap and pass, three would pass it.
      await request([A]);
      expect(await failure(request([B, C, D]))).toBe('409 TooManyAddresses');
      expect(await requests()).toBe(1);
      await request([B, C]);
      expect(await requests()).toBe(3);
      // At the cap one more is refused, and beyond it as well.
      expect(await failure(request([D]))).toBe('409 TooManyAddresses');
      await wait(MAX_WAITING_REQUESTS - 2, MAX_WAITING_REQUESTS + 50);
      expect(await failure(request([D]))).toBe('409 TooManyAddresses');
      expect(await requests()).toBe(3);
      // Requests of another blockchain are no part of the backlog, neither the account's own nor the others'.
      await source.query(
        `UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now(), "scripthash" = 'x'
         WHERE "address" = ANY($1::text[])`,
        [[A, B, C]],
      );
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id") VALUES ('Bitcoin', $1, $2)`,
        [A, ACCOUNT],
      );
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id") VALUES ('Bitcoin', $1, $2)`,
        [A, ACCOUNT],
      );
      // Nothing of the account waits on this blockchain: it is not refused, however many requests of others wait.
      await request([D, E]);
      expect(await requests()).toBe(6);
      expect(await failure(request([F]))).toBe('409 TooManyAddresses');
    });

    describe('the count of the waiting requests, read from the addresses that wait', () => {
      const MORE = [3, 4, 5, 6, 7, 8].map((digit) => `00000000-0000-4000-8000-0000000000c${digit}`);
      const [THIRD] = MORE;

      beforeAll(async () => {
        await source.query(`INSERT INTO "wallet_account" ("id") SELECT unnest($1::uuid[])`, [MORE]);
      });

      afterAll(async () => {
        await source.query(`DELETE FROM "wallet_account" WHERE "id" = ANY($1::uuid[])`, [MORE]);
      });

      /**
       * The waiting requests of all accounts by their definition (every request of the window with its address) and as
       * the count reads them, both without the cap, and the addresses whose column is not the newest request they have.
       */
      const waiting = async (): Promise<{ defined: number; counted: number; stale: number }> => {
        const [row] = await source.query(
          `SELECT (SELECT count(*)::int FROM (${WAITING_REQUESTS}) d) AS "defined",
                  (SELECT count(*)::int FROM (${WAITING_REQUESTS_OF_ALL}) c) AS "counted",
                  (SELECT count(*)::int FROM "btc_watched_address" w
                   WHERE w."newest_request_at" IS DISTINCT FROM (
                     SELECT max(r."first_requested_at") FROM "btc_address_request" r
                     WHERE r."blockchain" = w."blockchain" AND r."address" = w."address")) AS "stale"
           WHERE $2::int = 0`,
          ['BitcoinRegtest', 0, WAITING_REQUESTS_WINDOW_HOURS],
        );
        return row;
      };
      const same = (count: number) => ({ defined: count, counted: count, stale: 0 });

      const watch = (address: string, synced: string, blockchain = 'BitcoinRegtest') =>
        source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "synced_at") VALUES ($1, $2, ${synced})`,
          [blockchain, address],
        );
      const ask = (address: string, walletAccountId: string, first: string, blockchain = 'BitcoinRegtest') =>
        source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
           VALUES ($1, $2, $3, ${first})`,
          [blockchain, walletAccountId, address],
        );
      const ago = (hours: number) => `now() - make_interval(hours => ${hours})`;
      const sync = (address: string) =>
        source.query(
          `UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now(), "scripthash" = 'x'
           WHERE "blockchain" = 'BitcoinRegtest' AND "address" = $1`,
          [address],
        );
      /** Requests `from` to `to` of the other account, each of an address of its own that `synced` says. */
      const others = async (from: number, to: number, synced: string) => {
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "synced_at")
           SELECT 'BitcoinRegtest', 'other-' || n, $1, ${synced} FROM generate_series($2::int, $3::int) AS n`,
          [OTHER_ACCOUNT, from, to],
        );
        await source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id", "first_requested_at")
           SELECT 'BitcoinRegtest', 'other-' || n, $1, ${ago(1)} FROM generate_series($2::int, $3::int) AS n`,
          [OTHER_ACCOUNT, from, to],
        );
      };
      const request = (addresses: string[], walletAccountId = ACCOUNT) =>
        service.account(walletAccountId, 'BitcoinRegtest', { addresses });

      it('gives the rows of the definition, whatever the addresses and their other requests are', async () => {
        expect(await waiting()).toEqual(same(0));
        // Never synced, one request: it waits.
        await watch('never', 'NULL');
        await ask('never', OTHER_ACCOUNT, 'now()');
        // Synced after its only request.
        await watch('synced', 'now()');
        await ask('synced', OTHER_ACCOUNT, ago(1));
        // Synced between the requests of three accounts: the two later ones wait.
        await watch('between', ago(2));
        await ask('between', ACCOUNT, ago(3));
        await ask('between', OTHER_ACCOUNT, ago(1));
        await ask('between', THIRD, 'now()');
        // Never synced: a request older than the window does not wait, one within it does.
        await watch('old', 'NULL');
        await ask('old', OTHER_ACCOUNT, ago(WAITING_REQUESTS_WINDOW_HOURS + 1));
        await ask('old', THIRD, ago(WAITING_REQUESTS_WINDOW_HOURS - 1));
        await watch('older', 'NULL');
        await ask('older', OTHER_ACCOUNT, ago(WAITING_REQUESTS_WINDOW_HOURS + 1));
        // A request whose watch row is gone, and one of another blockchain.
        await ask('unwatched', OTHER_ACCOUNT, 'now()');
        await watch('never', 'NULL', 'Bitcoin');
        await ask('never', OTHER_ACCOUNT, 'now()', 'Bitcoin');
        expect(await waiting()).toEqual(same(4));
        // A sync ends the wait of every request made before it.
        await sync('never');
        await sync('between');
        expect(await waiting()).toEqual(same(1));
        // The address without a row is watched again: its request waits.
        await watch('unwatched', 'NULL');
        expect(await waiting()).toEqual(same(2));
        // A synced address is asked for again, by another account and by a request that starts again.
        await ask('synced', THIRD, 'now()');
        expect(await waiting()).toEqual(same(3));
        await source.query(
          `UPDATE "btc_address_request" SET "first_requested_at" = now() WHERE "address" = 'synced'
             AND "wallet_account_id" = $1`,
          [OTHER_ACCOUNT],
        );
        expect(await waiting()).toEqual(same(4));
        await sync('synced');
        expect(await waiting()).toEqual(same(2));
      });

      it('counts no request of the window that is synced, however many there are', async () => {
        await tip(100, 100);
        await others(1, MAX_WAITING_REQUESTS + 500, 'now()');
        expect(await waiting()).toEqual(same(0));
        // One request of the account waits and nothing else: it is far from the cap.
        await request([A]);
        expect(await waiting()).toEqual(same(1));
        await request([B, ...[2, 3, 4].map((index) => account.address(0, index))]);
        expect(await waiting()).toEqual(same(5));
        expect(await requests()).toBe(5);
      });

      it('refuses the same when every request waits, far beyond the cap', async () => {
        await tip(100, 100);
        const all = 2 * MAX_WAITING_REQUESTS + 500;
        await others(1, all, 'NULL');
        expect(await waiting()).toEqual(same(all));
        // Nothing of the account waits: it passes once, and then it waits itself.
        await request([A]);
        expect(await failure(request([B]))).toBe('409 TooManyAddresses');
        expect(await waiting()).toEqual(same(all + 1));
        expect(await requests()).toBe(1);
        // Below the cap again, but for the new request: one passes, two do not.
        await source.query(
          `UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now(), "scripthash" = 'x'
           WHERE CASE WHEN "address" LIKE 'other-%' THEN substr("address", 7)::int > $1 ELSE false END`,
          [MAX_WAITING_REQUESTS - 2],
        );
        expect(await waiting()).toEqual(same(MAX_WAITING_REQUESTS - 1));
        expect(await failure(request([B, account.address(0, 2)]))).toBe('409 TooManyAddresses');
        await request([B]);
        expect(await waiting()).toEqual(same(MAX_WAITING_REQUESTS));
        expect(await failure(request([account.address(0, 2)]))).toBe('409 TooManyAddresses');
      });

      it('counts a synced address that an account asks for again', async () => {
        await tip(100, 100);
        await others(1, MAX_WAITING_REQUESTS - 1, 'NULL');
        // A is synced for the other account, which asked for it an hour ago.
        await watch(A, 'now()');
        await ask(A, OTHER_ACCOUNT, ago(1));
        expect(await waiting()).toEqual(same(MAX_WAITING_REQUESTS - 1));
        // The account asks for it: its request waits for the next sync and fills the backlog.
        expect((await request([A])).addresses[0].syncing).toBe(true);
        expect(await waiting()).toEqual(same(MAX_WAITING_REQUESTS));
        expect(await failure(request([B]))).toBe('409 TooManyAddresses');
        // After that sync nothing of the account waits.
        await sync(A);
        expect(await waiting()).toEqual(same(MAX_WAITING_REQUESTS - 1));
        await request([B]);
        // A request of the account that expired starts again and waits again.
        await sync(B);
        await source.query(
          `UPDATE "btc_address_request" SET "last_requested_at" = now() - make_interval(days => $2::int + 1)
           WHERE "wallet_account_id" = $1`,
          [ACCOUNT, REQUESTED_ADDRESSES_WINDOW_DAYS],
        );
        expect(await waiting()).toEqual(same(MAX_WAITING_REQUESTS - 1));
        expect((await request([A])).addresses[0].syncing).toBe(true);
        expect(await waiting()).toEqual(same(MAX_WAITING_REQUESTS));
        expect(await failure(request([account.address(0, 2)]))).toBe('409 TooManyAddresses');
      });

      it('keeps the newest request of an address when the requests of it overlap', async () => {
        await tip(100, 100);
        // The transaction that began first writes last: its request is older than the one committed before it.
        const runner = source.createQueryRunner();
        try {
          await runner.startTransaction();
          await runner.query('SELECT now()');
          await new Promise((resolve) => setTimeout(resolve, 20));
          await source.transaction((manager) =>
            requestWatchedAddresses(manager, 'BitcoinRegtest', OTHER_ACCOUNT, [A, B], MAX_WAITING_REQUESTS),
          );
          await requestWatchedAddresses(runner.manager, 'BitcoinRegtest', ACCOUNT, [A], MAX_WAITING_REQUESTS);
          await runner.commitTransaction();
        } finally {
          await runner.release();
        }
        expect(
          await source.query(
            `SELECT w."newest_request_at" = r."first_requested_at" AS "newest" FROM "btc_watched_address" w
             JOIN "btc_address_request" r ON r."blockchain" = w."blockchain" AND r."address" = w."address"
             WHERE w."address" = $1 ORDER BY r."first_requested_at"`,
            [A],
          ),
        ).toEqual([{ newest: false }, { newest: true }]);
        expect(await waiting()).toEqual(same(3));
        // Many accounts ask for the same and for other addresses at once, while a sync writes two of the addresses.
        const shared = [A, B, account.address(0, 2)];
        for (let round = 0; round < 5; round++) {
          await Promise.all([
            ...MORE.map((id, index) => request([...shared, account.address(1, round * MORE.length + index)], id)),
            sync(A),
            sync(account.address(1, round)),
          ]);
          const { defined, counted, stale } = await waiting();
          expect([counted, stale]).toEqual([defined, 0]);
        }
        // Every request made after the last sync of its address waits, and no other one.
        await syncPass();
        expect(await waiting()).toEqual(same(0));
        await request([account.address(1, 0)], THIRD);
        expect(await waiting()).toEqual(same(0));
        await request([account.address(1, 40)], THIRD);
        expect(await waiting()).toEqual(same(1));
      });
    });

    it('lets the backlog cap not tell whether someone else watches an address in error', async () => {
      await tip(100, 100);
      const [tooLong, quarantined, unwatched, Y] = [0, 1, 2, 3].map((index) => account.address(0, index));
      // A full backlog but one of another account's requests waiting for their first sync.
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id")
         SELECT 'BitcoinRegtest', 'waiting-' || n, $1 FROM generate_series(1, $2::int) AS n`,
        [OTHER_ACCOUNT, MAX_WAITING_REQUESTS - 1],
      );
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id")
         SELECT 'BitcoinRegtest', 'waiting-' || n, $1 FROM generate_series(1, $2::int) AS n`,
        [OTHER_ACCOUNT, MAX_WAITING_REQUESTS - 1],
      );
      // The other account watches two addresses in error: one refused for its long history, one in quarantine.
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "last_error",
           "scripthash", "synced_at", "failed_attempts", "next_retry_at")
         VALUES ('BitcoinRegtest', $1, $3, 'error', $4, 'x', NULL, 0, NULL),
                ('BitcoinRegtest', $2, $3, 'error', 'timeout', 'y', now() - interval '1 hour', 1,
                 now() + interval '1 hour')`,
        [tooLong, quarantined, OTHER_ACCOUNT, HISTORY_TOO_LONG],
      );
      // Asking for one of them or for an address nobody watches answers the same: it waits, and the next new address
      // is refused.
      for (const address of [tooLong, quarantined, unwatched]) {
        await source.query(`DELETE FROM "btc_address_request" WHERE "wallet_account_id" = $1`, [ACCOUNT]);
        const view = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [address] });
        expect(view.addresses[0].syncing).toBe(true);
        expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [Y] }))).toBe(
          '409 TooManyAddresses',
        );
      }
      expect(
        await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address" WHERE "address" = $1`, [Y]),
      ).toEqual([{ n: 0 }]);
    });

    it('lets the backlog cap not tell whether another account owns an address', async () => {
      await tip(100, 100);
      const [owned, unowned, Y] = [0, 1, 2].map((index) => account.address(0, index));
      // A full backlog but one of another account's requests waiting for their first sync.
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id")
         SELECT 'BitcoinRegtest', 'waiting-' || n, $1 FROM generate_series(1, $2::int) AS n`,
        [OTHER_ACCOUNT, MAX_WAITING_REQUESTS - 1],
      );
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id")
         SELECT 'BitcoinRegtest', 'waiting-' || n, $1 FROM generate_series(1, $2::int) AS n`,
        [OTHER_ACCOUNT, MAX_WAITING_REQUESTS - 1],
      );
      // The other account watches two synced addresses and owns one of them (its signed spend was submitted).
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "scripthash",
           "synced_at")
         VALUES ('BitcoinRegtest', $1, $3, 'synced', 'x', now()), ('BitcoinRegtest', $2, $3, 'synced', 'y', now())`,
        [owned, unowned, OTHER_ACCOUNT],
      );
      await source.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ('BitcoinRegtest', $1, $2)`,
        [owned, OTHER_ACCOUNT],
      );
      try {
        // Asking for the owned or the unowned address answers the same: it waits, and the next new address is refused.
        for (const address of [owned, unowned]) {
          await source.query(`DELETE FROM "btc_address_request" WHERE "wallet_account_id" = $1`, [ACCOUNT]);
          const view = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [address] });
          expect(view.addresses[0].syncing).toBe(true);
          expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [Y] }))).toBe(
            '409 TooManyAddresses',
          );
        }
        expect(
          await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address" WHERE "address" = $1`, [Y]),
        ).toEqual([{ n: 0 }]);
      } finally {
        // The owner table is not emptied between the tests of this file.
        await source.query(`DELETE FROM "btc_address_owner" WHERE "address" = $1`, [owned]);
      }
    });

    it('answers the same for an address someone else watches as for one nobody watches', async () => {
      await tip(100, 100);
      // A is watched for another account (synced), B for nobody.
      await service.account(OTHER_ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      await source.query(`UPDATE "btc_watched_address" SET "status" = 'synced', "scripthash" = 'x'`);
      // Below the cap: both are new to this account and answered alike, as syncing.
      const below = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A, B] });
      expect(below.addresses.map((entry) => entry.syncing)).toEqual([true, true]);
      // An immediate second request answers the same: both wait for a pass of the sync service.
      const again = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A, B] });
      expect(again.addresses).toEqual(below.addresses);
      expect(again).toMatchObject({ complete: false, syncedAt: null });
      // After it, both answer their rows.
      await syncPass();
      const synced = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A, B] });
      expect(synced.addresses.map((entry) => entry.syncing)).toEqual([false, false]);
      // At the cap: both are refused alike, every time, and nothing is written.
      await source.query(`TRUNCATE "btc_address_request"`);
      await fill(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      for (const address of [A, B, A]) {
        expect(await failure(service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [address] }))).toBe(
          '409 TooManyAddresses',
        );
      }
      expect(await requests()).toBe(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
    });

    it("does not count the addresses of the account's own descriptors", async () => {
      await tip(100, 100);
      const registered = await service.registerDescriptor(ACCOUNT, 'BitcoinRegtest', account.descriptor);
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
           "status", "scripthash")
         VALUES ('BitcoinRegtest', $1, $2, 0, 0, 'synced', 'x')`,
        [A, registered.descriptorId],
      );
      await fill(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      const view = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      expect(view.addresses).toEqual([expect.objectContaining({ address: A, syncing: false })]);
      expect(await requests()).toBe(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      // For another account it is an address like any other: counted, and new to it.
      const other = await service.account(OTHER_ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      expect(other.addresses[0].syncing).toBe(true);
      expect(await requests(OTHER_ACCOUNT)).toBe(1);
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
        `UPDATE "btc_address_request" SET "last_requested_at" = now() - make_interval(days => $1::int + 1)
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
      // An expired request of its own is new again: asking for it renews it once there is room.
      await source.query(
        `UPDATE "btc_address_request" SET "last_requested_at" = now() - make_interval(days => $1::int + 1)
         WHERE "address" IN ('placeholder-2', $2)`,
        [REQUESTED_ADDRESSES_WINDOW_DAYS, A],
      );
      const view = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A] });
      expect(view.addresses[0].syncing).toBe(true);
      expect(await requests()).toBe(MAX_REQUESTED_ADDRESSES_PER_ACCOUNT + 1);
    });

    it('starts an expired request again, also when someone else keeps the address watched', async () => {
      await tip(100, 100);
      const [C, D] = [account.address(0, 2), account.address(0, 3)];
      const ago = (days: number) => `now() - make_interval(days => ${days})`;
      // A, C, and D are watched and synced for another account, which keeps asking for them; C and D had a payment.
      for (const address of [A, C, D]) {
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "scripthash",
             "synced_at", "last_requested_at", "confirmed_balance")
           VALUES ('BitcoinRegtest', $1, $2, 'synced', 'x', ${ago(35)}, now(), 1000)`,
          [address, OTHER_ACCOUNT],
        );
        await requested(address, OTHER_ACCOUNT);
      }
      for (const address of [C, D]) {
        await source.query(
          `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
           VALUES ('BitcoinRegtest', $1, $2, 1000, 0, 90)`,
          [address, 'ab'.repeat(32)],
        );
      }
      // This account asked for A just past its window (no activity), for C within and D past the longer window of an
      // address with activity; all first 200 days ago. B is watched by nobody any more.
      const request = (address: string, lastDaysAgo: number) =>
        source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
             "last_requested_at")
           VALUES ('BitcoinRegtest', $1, $2, ${ago(200)}, ${ago(lastDaysAgo)})`,
          [ACCOUNT, address],
        );
      await request(A, REQUESTED_ADDRESSES_WINDOW_DAYS + 1);
      await request(C, REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS - 1);
      await request(D, REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS + 1);
      const answer = async (addresses: string[]) =>
        (await service.account(ACCOUNT, 'BitcoinRegtest', { addresses })).addresses.map((entry) => [
          entry.address,
          entry.syncing,
          entry.total,
        ]);
      // The returning account: A and D answer like B, a request of its own within its window answers at once.
      const expected = [
        [A, true, 0],
        [B, true, 0],
        [C, false, 1000],
        [D, true, 0],
      ];
      expect(await answer([A, B, C, D])).toEqual(expected);
      expect(await answer([A, B, C, D])).toEqual(expected);
    });

    it('counts an address refused for its long history as without activity, also with rows from before', async () => {
      await tip(100, 100);
      // A is watched for another account and was refused for its long history; rows from before the refusal remain.
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "last_error",
           "scripthash", "synced_at", "last_requested_at", "confirmed_balance")
         VALUES ('BitcoinRegtest', $1, $2, 'error', $3, 'x', now() - interval '35 days', now(), 1000)`,
        [A, OTHER_ACCOUNT, HISTORY_TOO_LONG],
      );
      await requested(A, OTHER_ACCOUNT);
      await source.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ('BitcoinRegtest', $1, $2, 1000, 0, 90)`,
        [A, 'ab'.repeat(32)],
      );
      // This account asked for A just past the window of an address without activity.
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
           "last_requested_at")
         VALUES ('BitcoinRegtest', $1, $2, now() - interval '200 days', now() - make_interval(days => $3::int + 1))`,
        [ACCOUNT, A, REQUESTED_ADDRESSES_WINDOW_DAYS],
      );
      // It answers like B, which nobody watches.
      const view = await service.account(ACCOUNT, 'BitcoinRegtest', { addresses: [A, B] });
      expect(view.addresses.map((entry) => [entry.address, entry.syncing, entry.total])).toEqual([
        [A, true, 0],
        [B, true, 0],
      ]);
    });

    it('lets a request and the expiry of the sync service run at the same time', async () => {
      const url = new URL(testDatabaseUrl());
      url.searchParams.set('options', '-c role=wallet_sync');
      const syncDb = SyncDatabase.connect(url.toString(), new MemoryLogger());
      try {
        // A and this account's request of it are due for the expiry.
        const old = `now() - make_interval(days => ${REQUESTED_ADDRESSES_WINDOW_DAYS + 1})`;
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "first_requested_at",
             "last_requested_at")
           VALUES ('BitcoinRegtest', $1, $2, ${old}, ${old})`,
          [A, ACCOUNT],
        );
        await source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
             "last_requested_at")
           VALUES ('BitcoinRegtest', $1, $2, ${old}, ${old})`,
          [ACCOUNT, A],
        );
        // The wallet comes back while the expiry runs: the expiry starts between the request's two writes and waits.
        let expiry: Promise<string[]> | undefined;
        // No deadline of its own; it ends with the test, and the transaction around it is rolled back
        // (test/support/poll.ts).
        const waiting = () =>
          pollUntil(async () => {
            const [row] = await source.query(
              `SELECT count(*)::int AS "n" FROM pg_stat_activity WHERE "wait_event_type" = 'Lock'`,
            );
            return row.n > 0;
          }, 10);
        const answer = await source.transaction((manager) =>
          requestWatchedAddresses(
            {
              query: async (sql: string, params?: unknown[]) => {
                if (!expiry && sql.includes('INSERT INTO "btc_address_request"')) {
                  expiry = new BitcoinStore(syncDb, 'BitcoinRegtest').expireRequested(
                    REQUESTED_ADDRESSES_WINDOW_DAYS,
                    REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
                  );
                  await waiting();
                }
                return manager.query(sql, params);
              },
            },
            'BitcoinRegtest',
            ACCOUNT,
            [A],
            MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
          ),
        );
        // Both finish; the renewed address and request stay, the request as a new first request.
        expect(await expiry).toEqual([]);
        expect(answer).toEqual([{ address: A, status: 'pending', fresh: true, visible: false }]);
        expect(
          await source.query(
            `SELECT "first_requested_at" > now() - interval '1 minute' AS "renewed" FROM "btc_address_request"
             WHERE "wallet_account_id" = $1 AND "address" = $2`,
            [ACCOUNT, A],
          ),
        ).toEqual([{ renewed: true }]);
        expect(
          await source.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address" WHERE "address" = $1`, [A]),
        ).toEqual([{ n: 1 }]);
      } finally {
        await syncDb.close();
      }
    });

    it('reads only the newest transactions up to the history limit', async () => {
      await tip(110, 110);
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "scripthash",
           "synced_at")
         VALUES ('BitcoinRegtest', $1, $2, 'synced', 'x', now())`,
        [A, ACCOUNT],
      );
      await requested(A);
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
      // It also learns which wallet the view answers.
      const wallets: unknown[] = [];
      const view = await service.account(
        ACCOUNT,
        'BitcoinRegtest',
        { historyLimit: 2, addresses: [A] },
        (db, wallet) => {
          wallets.push(wallet);
          return db.query(`SELECT count(*)::int AS "n" FROM "btc_transaction"`);
        },
      );
      expect(view.history.map((entry) => entry.txid)).toEqual([txids[2], txids[1]]);
      expect(view.historyComplete).toBe(false);
      expect(view.alongside).toEqual([{ n: 3 }]);
      expect(wallets).toEqual([{ importId: null }]);
    });
  });
});
