import { ConfigService } from '@nestjs/config';
import * as btc from '@scure/btc-signer';
import { DataSource, EntityManager } from 'typeorm';
import { WAITING_REQUESTS_WINDOW_HOURS } from '../../src/bitcoin/bitcoin-limits';
import { REGTEST_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { BitcoinSendStore, NewPrepared } from '../../src/bitcoin/bitcoin-send.store';
import { ChainBalanceHistoryService } from '../../src/bitcoin/chain/chain-balance-history.service';
import { ChainService } from '../../src/bitcoin/chain/chain.service';
import { ChainStore, WAITING_REQUESTS, WAITING_REQUESTS_OF_ALL } from '../../src/bitcoin/chain/chain.store';
import { descriptorAccountKey } from '../../src/bitcoin/chain/wallet-descriptor';
import { XPUB_GAP_LIMIT, lockWallets, topUpXpubWallet } from '../../src/bitcoin/chain/xpub-wallet';
import { HISTORY_TOO_LONG, LOCK_DESCRIPTOR_LINKS_SHARED } from '../../src/bitcoin/chain/address-request';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { EncryptedSecretStore } from '../../src/encrypted-secret/encrypted-secret.store';
import {
  ALL_SLOT_KINDS,
  parsePayload,
  parseSlot,
  parseSlots,
} from '../../src/encrypted-secret/encrypted-secret.format';
import { WalletManagement1799010000000 } from '../../src/migrations/1799010000000-WalletManagement';
import { WalletSettingsNames1799170000000 } from '../../src/migrations/1799170000000-WalletSettingsNames';
import { DeviceAccounts1799470000000 } from '../../src/migrations/1799470000000-DeviceAccounts';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { SyncDatabase } from '../../src/sync/database';
import { parseExtendedKey, publicKeyAddresses } from '../../src/wallets/wallet-keys';
import {
  CANDIDATE_ADDRESSES_PER_CHAIN,
  MAX_PRIVATE_KEY_WALLETS_PER_ACCOUNT,
  MAX_WATCH_WALLETS_PER_ACCOUNT,
  PASSKEY_WALLET_ID,
  WalletsService,
} from '../../src/wallets/wallets.service';
import { WalletsStore } from '../../src/wallets/wallets.store';
import { b64, failure, kdf, passphraseSlot, payload, slot, uuid } from '../encrypted-secret/fixtures';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { ultraAccountKey, ultraAddress, ultraDescriptor } from '../ultra.fixtures';
import { allFamiliesOff, allFamiliesOn } from '../wallet-families.fixtures';
import { allFeaturesOn, featuresWith } from '../wallet-features.fixtures';
import { COMPRESSED_G, UNCOMPRESSED_G, accountKey, fingerprint, master } from './fixtures';
import { lifetimesWith } from '../wallet-lifetimes.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const REGTEST = 'BitcoinRegtest';
const NETWORK = { blockchain: REGTEST, params: REGTEST_PARAMS };
const CREDENTIAL = 'Y3JlZGVudGlhbA';
const SECOND_CREDENTIAL = 'c2Vjb25k';

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;

/** The compressed public key of the child `n` of a fixed master key, hex. */
const childKey = (n: number) => Buffer.from(master('t').deriveChild(n).publicKey as Uint8Array).toString('hex');

/** A P2WPKH and a P2PKH regtest address of the child key `n`. */
const wpkhOf = (n: number) => btc.p2wpkh(Buffer.from(childKey(n), 'hex'), REGTEST_PARAMS).address as string;
const pkhOf = (n: number) => btc.p2pkh(Buffer.from(childKey(n), 'hex'), REGTEST_PARAMS).address as string;

/** A BIP-84 regtest account key of the test seed, as a vpub-free tpub with origin. */
const tpub84 = (account = 0) =>
  `[${fingerprint()}/84h/1h/${account}h]${accountKey('t', `m/84'/1'/${account}'`).publicExtendedKey}`;

describe('wallets of an account in the database (README, "Wallets")', () => {
  let owner: DataSource;
  let api: DataSource;
  let syncDb: SyncDatabase;
  let store: WalletsStore;
  let secrets: EncryptedSecretStore;
  let service: WalletsService;
  let chain: ChainService;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    syncDb = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    store = new WalletsStore(api);
    secrets = new EncryptedSecretStore(api);
    // `walletNames` off: the answers without `name`, as before the feature (its own tests: "the names of watch-only
    // wallets" below).
    service = new WalletsService(
      config,
      allFamiliesOn(),
      store,
      secrets,
      featuresWith({ passwordWallet: false, walletNames: false }),
      allNetworksOn(),
      lifetimesWith(),
    );
    chain = new ChainService(config, new ChainStore(api), allFamiliesOn());
  });

  afterAll(async () => {
    await syncDb?.close();
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'btc_utxo',
      'btc_address_transaction',
      'btc_transaction',
      'btc_address_request',
      'btc_address_owner',
      'btc_watched_address',
      'btc_wallet_descriptor',
      'btc_chain_tip',
      'price_point',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
    for (const [account, id] of [
      [ACCOUNT, CREDENTIAL],
      [ACCOUNT, SECOND_CREDENTIAL],
      [OTHER, 'b3RoZXI'],
    ]) {
      await owner.query(
        `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
         VALUES ($1, $2, 'pk', 'handle')`,
        [account, id],
      );
    }
    await owner.query(`INSERT INTO "btc_chain_tip" VALUES ($1, 105, 'h', 105, now())`, [REGTEST]);
  });

  /** One pass of the sync service: every watched address is synced now. */
  const syncPass = () => owner.query(`UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now()`);

  /**
   * Makes OTHER a password account, whose passkey has no PRF; ACCOUNT stays a PRF account (CONTRIBUTING.md, "Password
   * accounts are equal to PRF accounts"). Gives the service with `passwordWallet` on, without which none exists.
   */
  const withPasswordAccount = async () => {
    await owner.query(`UPDATE "wallet_account" SET "seed_protection" = 'password' WHERE "id" = $1`, [OTHER]);
    expect(await owner.query(`SELECT "id", "seed_protection" FROM "wallet_account" ORDER BY "id"`)).toEqual([
      { id: ACCOUNT, seed_protection: 'prf' },
      { id: OTHER, seed_protection: 'password' },
    ]);
    return new WalletsService(
      config,
      allFamiliesOn(),
      store,
      secrets,
      allFeaturesOn(),
      allNetworksOn(),
      lifetimesWith(),
    );
  };

  const privateKeyBody = (n: number, publicKey: string, overrides: Record<string, unknown> = {}) => ({
    id: uuid('d', n),
    payload: payload({ ciphertext: b64(40, n % 250) }),
    slots: [slot({ id: uuid('e', n) })],
    blockchain: REGTEST,
    publicKey,
    ...overrides,
  });

  const passkeyOnly = {
    id: PASSKEY_WALLET_ID,
    kind: 'passkey',
    blockchains: [],
    watchOnly: false,
    spendableScriptTypes: ['wpkh'],
    readOnlyReason: null,
    syncState: 'none',
    descriptor: null,
    descriptors: [],
    addresses: [],
    secret: null,
  };

  it('lists the passkey wallet alone for a new account', async () => {
    const { items } = await service.list(ACCOUNT);
    expect(items).toEqual([{ ...passkeyOnly, createdAt: expect.any(String) }]);
  });

  describe('the filter of the wallet list (kind, blockchain)', () => {
    const MAINNET_ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
    const ids = async (query: { kind?: unknown; blockchain?: unknown }) =>
      (await service.list(ACCOUNT, query)).items.map((item) => item.id);

    it('keeps the wallets of the kind and of the blockchain, and only the own account', async () => {
      const onRegtest = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(40)] });
      const onBitcoin = await service.createAddressWallet(ACCOUNT, {
        blockchain: 'Bitcoin',
        addresses: [MAINNET_ADDRESS],
      });
      const xpub = (
        await service.createXpubWallet(ACCOUNT, {
          blockchain: REGTEST,
          extendedKey: `[${fingerprint()}/84h/1h/5h]${accountKey('t', "m/84'/1'/5'").publicExtendedKey}`,
        })
      ).wallet;
      await service.createAddressWallet(OTHER, { blockchain: REGTEST, addresses: [wpkhOf(41)] });

      expect(await ids({})).toEqual([PASSKEY_WALLET_ID, onRegtest.id, onBitcoin.id, xpub.id]);
      expect(await ids({ kind: '', blockchain: '' })).toEqual(await ids({}));
      expect(await ids({ kind: 'address' })).toEqual([onRegtest.id, onBitcoin.id]);
      expect(await ids({ kind: 'xpub' })).toEqual([xpub.id]);
      expect(await ids({ kind: 'passkey' })).toEqual([PASSKEY_WALLET_ID]);
      expect(await ids({ kind: 'seed' })).toEqual([]);
      // A passkey wallet without a descriptor holds no blockchain yet.
      expect(await ids({ blockchain: REGTEST })).toEqual([onRegtest.id, xpub.id]);
      expect(await ids({ blockchain: 'Bitcoin' })).toEqual([onBitcoin.id]);
      expect(await ids({ kind: 'xpub', blockchain: REGTEST })).toEqual([xpub.id]);
      expect(await ids({ kind: 'xpub', blockchain: 'Bitcoin' })).toEqual([]);
      // The filtered entry is the same as in the whole list.
      const [filtered] = (await service.list(ACCOUNT, { kind: 'xpub' })).items;
      expect(filtered).toEqual((await service.list(ACCOUNT)).items.find((item) => item.id === xpub.id));
      // Once its descriptor is registered, the passkey wallet holds the blockchain.
      await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(6)}/<0;1>/*)`);
      expect(await ids({ blockchain: REGTEST })).toEqual([PASSKEY_WALLET_ID, onRegtest.id, xpub.id]);
    });

    it.each([
      ['an unknown kind', { kind: 'ledger' }, '400 WalletFilterInvalid'],
      ['a kind in other case', { kind: 'XPUB' }, '400 WalletFilterInvalid'],
      ['a repeated kind', { kind: ['xpub', 'address'] }, '400 WalletFilterInvalid'],
      ['a kind object', { kind: { a: 'xpub' } }, '400 WalletFilterInvalid'],
      ['a repeated blockchain', { blockchain: [REGTEST, REGTEST] }, '400 WalletFilterInvalid'],
      ['an unknown blockchain', { blockchain: 'Nope' }, '404 EsploraNotConfigured'],
    ])('refuses %s, before the xpub wallets are topped up', async (_case, query, answer) => {
      await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
      await owner.query(`DELETE FROM "account_wallet_address"`);
      expect(await failure(service.list(ACCOUNT, query))).toBe(answer);
      expect(await owner.query(`SELECT 1 FROM "account_wallet_address"`)).toEqual([]);
    });

    it('refuses a blockchain filter while the bitcoin family is off, and lists without one', async () => {
      const off = new WalletsService(
        config,
        allFamiliesOff(),
        store,
        secrets,
        featuresWith({ passwordWallet: false }),
        allNetworksOn(),
        lifetimesWith(),
      );
      expect(await failure(off.list(ACCOUNT, { blockchain: REGTEST }))).toBe('403 WalletFamilyDisabled');
      expect((await off.list(ACCOUNT, { kind: 'passkey' })).items.map((item) => item.id)).toEqual([PASSKEY_WALLET_ID]);
    });
  });

  describe('address wallets', () => {
    it('watches the addresses for the account and answers them syncing until the sync service synced them', async () => {
      const upper = wpkhOf(1).toUpperCase();
      const wallet = await service.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [pkhOf(2), upper, wpkhOf(1)],
      });
      const sorted = [pkhOf(2), wpkhOf(1)].sort();
      expect(wallet).toMatchObject({
        kind: 'address',
        blockchains: [REGTEST],
        watchOnly: true,
        spendableScriptTypes: [],
        readOnlyReason: 'WatchOnly',
        syncState: 'syncing',
        descriptors: [],
        secret: null,
        addresses: sorted.map((address) => ({
          blockchain: REGTEST,
          address,
          scriptType: address === wpkhOf(1) ? 'wpkh' : 'pkh',
          descriptor: null,
          chain: null,
          index: null,
          syncing: true,
        })),
        descriptor: null,
      });
      expect(
        (
          await owner.query(`SELECT "address" FROM "btc_address_request" WHERE "wallet_account_id" = $1 ORDER BY 1`, [
            ACCOUNT,
          ])
        ).map((row: { address: string }) => row.address),
      ).toEqual(sorted);
      // The account view answers the wallet's addresses as not synced yet: never a confirmed zero before the sync.
      const before = await chain.account(ACCOUNT, REGTEST, { importId: wallet.id });
      expect(before.addresses.map((row) => [row.address, row.syncing])).toEqual(sorted.map((a) => [a, true]));
      expect(before.syncedAt).toBeNull();

      await syncPass();
      const synced = (await service.list(ACCOUNT)).items[1];
      expect(synced).toMatchObject({ syncState: 'synced', addresses: [{ syncing: false }, { syncing: false }] });
      const after = await chain.account(ACCOUNT, REGTEST, { importId: wallet.id });
      expect(after.addresses.every((row) => !row.syncing)).toBe(true);
      // `scriptType` narrows the wallet to its addresses of that type; none of a type answers 404.
      expect(
        (await chain.account(ACCOUNT, REGTEST, { importId: wallet.id, scriptType: 'pkh' })).addresses,
      ).toHaveLength(1);
      expect(await failure(chain.account(ACCOUNT, REGTEST, { importId: wallet.id, scriptType: 'tr' }))).toBe(
        '404 DescriptorNotRegistered',
      );
      // Another account sees nothing of it.
      expect(await failure(chain.account(OTHER, REGTEST, { importId: wallet.id }))).toBe('404 DescriptorNotRegistered');

      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'error' WHERE "address" = $1`, [wpkhOf(1)]);
      expect((await service.list(ACCOUNT)).items[1].syncState).toBe('error');
    });

    it('answers error, not syncing for good, for an address the sync service refused before it ever synced it', async () => {
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(31)] });
      const state = async () => (await service.list(ACCOUNT)).items[1];
      expect(await state()).toMatchObject({ syncState: 'syncing', addresses: [{ syncing: true }] });
      // as `markHistoryTooLong` refuses it: `error`, and no sync time
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'history too long' WHERE "address" = $1`,
        [wpkhOf(31)],
      );
      // never visible, so never a balance, but the wallet tells why
      expect(await state()).toMatchObject({ syncState: 'error', addresses: [{ syncing: true }] });
    });

    it('answers error for a long history refused after an earlier sync, and syncing for any other failure', async () => {
      // another account had the address synced a day ago; then the sync service failed on it once (not a refusal)
      await chain.requestAddresses(REGTEST, OTHER, [wpkhOf(32)]);
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'timeout',
           "synced_at" = now() - interval '1 day', "first_requested_at" = now() - interval '2 days'
         WHERE "address" = $1`,
        [wpkhOf(32)],
      );
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(32)] });
      const state = async () => (await service.list(ACCOUNT)).items[1];
      // not synced since this account asked, and no refusal: syncing, never a confirmed zero
      expect(await state()).toMatchObject({ syncState: 'syncing', addresses: [{ syncing: true }] });
      // refused for its long history, which keeps the older sync time: it is never read again, so the wallet says so
      await owner.query(`UPDATE "btc_watched_address" SET "last_error" = 'history too long' WHERE "address" = $1`, [
        wpkhOf(32),
      ]);
      expect(await state()).toMatchObject({ syncState: 'error', addresses: [{ syncing: true }] });
    });

    it('keeps the request of a wallet address: visible after a long pause, never fresh again', async () => {
      const wallet = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(30)] });
      await syncPass();
      await owner.query(`UPDATE "btc_address_request" SET "last_requested_at" = now() - interval '400 days'`);
      const view = await chain.account(ACCOUNT, REGTEST, { importId: wallet.id });
      expect(view.addresses.map((row) => row.syncing)).toEqual([false]);
      // It counts as a current request of the account, so it is no new one against the cap.
      expect(await chain.requestAddresses(REGTEST, ACCOUNT, [wpkhOf(30)])).toEqual(new Set());
      expect(await new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, [wpkhOf(30)], 0)).toEqual(new Set());
    });

    it('answers the balance history of the wallet from its addresses', async () => {
      await owner.query(
        `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
         VALUES ('btc', 'chf', '1w', now() - interval '1 day', 72000, now())`,
      );
      const history = new ChainBalanceHistoryService(config, new ChainStore(api));
      const wallet = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(3)] });
      const answer = await history.balanceHistory(ACCOUNT, REGTEST, {
        importId: wallet.id,
        currency: 'chf',
        period: '1w',
      });
      expect(answer).toMatchObject({ blockchain: REGTEST, complete: false });
      expect(
        await failure(
          history.balanceHistory(ACCOUNT, REGTEST, {
            importId: wallet.id,
            scriptType: 'tr',
            currency: 'chf',
            period: '1w',
          }),
        ),
      ).toBe('404 DescriptorNotRegistered');
    });

    it.each([
      ['no list', 'x'],
      ['an empty list', []],
      ['more than 50', Array.from({ length: 51 }, (_v, n) => wpkhOf(n))],
      ['an address of another network', ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4']],
      ['a text that is no address', ['nope']],
    ])('refuses %s with 400 AddressInvalid and stores nothing', async (_case, addresses) => {
      expect(await failure(service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses }))).toBe(
        '400 AddressInvalid',
      );
      expect(await owner.query(`SELECT * FROM "account_wallet"`)).toEqual([]);
    });

    it('refuses while the bitcoin family is off and for an unknown blockchain', async () => {
      const off = new WalletsService(
        config,
        allFamiliesOff(),
        store,
        secrets,
        featuresWith({ passwordWallet: false }),
        allNetworksOn(),
        lifetimesWith(),
      );
      expect(await failure(off.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(1)] }))).toBe(
        '403 WalletFamilyDisabled',
      );
      expect(await failure(service.createAddressWallet(ACCOUNT, { blockchain: 'Nope', addresses: [wpkhOf(1)] }))).toBe(
        '404 EsploraNotConfigured',
      );
    });

    it('keeps an address in one wallet of the account, while another account may watch it too', async () => {
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(1)] });
      expect(
        await failure(service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(2), wpkhOf(1)] })),
      ).toBe('409 AddressInOtherWallet');
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "account_wallet"`)).toEqual([{ n: 1 }]);
      await service.createAddressWallet(OTHER, { blockchain: REGTEST, addresses: [wpkhOf(1)] });
    });

    it('answers a parallel wallet that took the same address in the meantime as taken', async () => {
      // A store whose check of taken addresses sees nothing, as when a parallel request commits right after it.
      const blind = new WalletsStore({
        transaction: (run: (manager: EntityManager) => Promise<unknown>) =>
          api.transaction((manager) =>
            run(
              new Proxy(manager, {
                get: (target, property) =>
                  property === 'query'
                    ? (sql: string, params?: unknown[]) =>
                        sql.includes('SELECT 1 FROM "account_wallet_address"') ? [] : target.query(sql, params)
                    : (target as never)[property],
              }),
            ),
          ),
      } as unknown as DataSource);
      const entry = { address: wpkhOf(1), scriptType: 'wpkh' as const, descriptor: null };
      await store.createAddressWallet(ACCOUNT, REGTEST, [entry], 20, 1000);
      expect(await blind.createAddressWallet(ACCOUNT, REGTEST, [entry], 20, 1000)).toBe('address-in-wallet');
      // Any other failure is no refusal.
      const broken = new WalletsStore({
        transaction: () => Promise.reject(new Error('connection lost')),
      } as unknown as DataSource);
      await expect(broken.createAddressWallet(ACCOUNT, REGTEST, [entry], 20, 1000)).rejects.toThrow('connection lost');
    });

    it('refuses the wallet beyond the limits of wallets and of requested addresses', async () => {
      for (let n = 0; n < MAX_WATCH_WALLETS_PER_ACCOUNT; n++) {
        await owner.query(
          `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2)`,
          [ACCOUNT, REGTEST],
        );
      }
      expect(await failure(service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(1)] }))).toBe(
        '409 TooManyWallets',
      );
      const entries = [1, 2].map((n) => ({ address: wpkhOf(n), scriptType: 'wpkh' as const, descriptor: null }));
      expect(await store.createAddressWallet(OTHER, REGTEST, entries, 20, 1)).toBe('too-many-addresses');
      expect(await owner.query(`SELECT * FROM "account_wallet" WHERE "wallet_account_id" = $1`, [OTHER])).toEqual([]);
      expect(await owner.query(`SELECT * FROM "btc_address_request"`)).toEqual([]);
    });
  });

  describe('xpub wallets', () => {
    /** The P2WPKH address of `chain/index` below the BIP-84 regtest account key `account` of the test seed. */
    const derived = (chainIndex: 0 | 1, index: number, account = 0) =>
      btc.p2wpkh(
        accountKey('t', `m/84'/1'/${account}'`).deriveChild(chainIndex).deriveChild(index).publicKey as Uint8Array,
        REGTEST_PARAMS,
      ).address as string;

    /** A confirmed transaction of `address` in the database, as the sync service writes it. */
    const used = async (address: string, txid: string) => {
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 1000, 0, 100)`,
        [REGTEST, address, txid],
      );
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now() WHERE "address" = $1`,
        [address],
      );
    };

    it('derives and watches the first addresses of each chain, apart from the passkey wallet', async () => {
      const wallet = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).wallet;
      expect(wallet).toMatchObject({
        kind: 'xpub',
        blockchains: [REGTEST],
        watchOnly: true,
        spendableScriptTypes: [],
        readOnlyReason: 'WatchOnly',
        syncState: 'syncing',
        descriptor: expect.stringMatching(/^wpkh\(\[[0-9a-f]{8}\/84h\/1h\/0h\]tpub.+\/<0;1>\/\*\)#[a-z0-9]{8}$/),
        descriptors: [],
        secret: null,
      });
      expect(wallet.addresses).toHaveLength(2 * XPUB_GAP_LIMIT);
      expect(wallet.addresses[0]).toEqual({
        blockchain: REGTEST,
        address: derived(0, 0),
        scriptType: 'wpkh',
        descriptor: wallet.descriptor,
        chain: 0,
        index: 0,
        syncing: true,
        used: false,
      });
      expect(wallet.addresses[XPUB_GAP_LIMIT]).toMatchObject({ address: derived(1, 0), chain: 1, index: 0 });
      // No descriptor is registered: the key reserves nothing, and the passkey wallet has none.
      expect(await owner.query(`SELECT * FROM "btc_wallet_descriptor"`)).toEqual([]);
      expect(await failure(chain.account(ACCOUNT, REGTEST, {}))).toBe('404 DescriptorNotRegistered');
      // The account view of the wallet answers its addresses, syncing until the sync service synced them.
      const before = await chain.account(ACCOUNT, REGTEST, { importId: wallet.id });
      expect(before.addresses).toHaveLength(2 * XPUB_GAP_LIMIT);
      expect(before.addresses.every((row) => row.syncing)).toBe(true);
      await syncPass();
      expect((await service.list(ACCOUNT)).items[1].syncState).toBe('synced');
    });

    it('keeps 20 unused addresses after the last used one on each chain', async () => {
      const wallet = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).wallet;
      await used(derived(0, 5), 'a5'.repeat(32));
      const listed = (await service.list(ACCOUNT)).items[1];
      expect(listed.addresses.filter((row) => row.chain === 0)).toHaveLength(26);
      expect(listed.addresses.filter((row) => row.chain === 1)).toHaveLength(20);
      // The account view and the balance history top the wallet up as well.
      await used(derived(1, 19), 'b9'.repeat(32));
      const view = await chain.account(ACCOUNT, REGTEST, { importId: wallet.id });
      expect(view.addresses).toHaveLength(26 + 40);
      // A cap that is reached stops the top-up and keeps what the wallet has.
      await used(derived(0, 25), 'c5'.repeat(32));
      expect(await store.topUpXpubWallets(ACCOUNT, 1)).toEqual(new Set([wallet.id]));
      expect((await owner.query(`SELECT count(*)::int AS "n" FROM "account_wallet_address"`))[0].n).toBe(66);
      expect(await topUpXpubWallet(owner.manager, ACCOUNT, wallet.id, 1)).toBe('too-many-addresses');
      // Nothing to add, and no xpub wallet of the account.
      expect(await topUpXpubWallet(owner.manager, ACCOUNT, wallet.id, 1000)).toBeGreaterThan(0);
      expect(await topUpXpubWallet(owner.manager, ACCOUNT, wallet.id, 1000)).toBe(0);
      expect(await topUpXpubWallet(owner.manager, OTHER, wallet.id, 1000)).toBe(0);
    });

    it('counts only what the account sees as used, so the addresses never tell that another account watches the key', async () => {
      await service.createXpubWallet(OTHER, { blockchain: REGTEST, extendedKey: tpub84() });
      await syncPass();
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 1000, 0, 100)`,
        [REGTEST, derived(0, 5), 'e5'.repeat(32)],
      );
      const wallet = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).wallet;
      expect(wallet.addresses).toHaveLength(2 * XPUB_GAP_LIMIT);
      expect(wallet.addresses.every((row) => row.syncing)).toBe(true);
      // Once the sync service synced the address for this account, its transaction counts.
      await syncPass();
      expect((await service.list(ACCOUNT)).items[1].addresses.filter((row) => row.chain === 0)).toHaveLength(26);
    });

    it('deletes an xpub wallet only between two top-ups', async () => {
      const wallet = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).wallet;
      const runner = api.createQueryRunner();
      await runner.startTransaction();
      let removed = false;
      try {
        await lockWallets(runner, ACCOUNT);
        const removal = store.removeWatchWallet(ACCOUNT, wallet.id).then(() => (removed = true));
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(removed).toBe(false);
        await runner.commitTransaction();
        await removal;
      } finally {
        await runner.release();
      }
      expect(removed).toBe(true);
      expect(await owner.query(`SELECT * FROM "account_wallet_address"`)).toEqual([]);
    });

    it('leaves an address another wallet of the account holds to that wallet, and takes it once that wallet is gone', async () => {
      const holder = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [derived(0, 0)] });
      const wallet = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).wallet;
      expect(wallet.addresses).toHaveLength(2 * XPUB_GAP_LIMIT - 1);
      expect(wallet.addresses.some((row) => row.address === derived(0, 0))).toBe(false);
      // The index below the highest one is derived again by the next top-up, so no coins of the key are missed.
      await service.remove(ACCOUNT, holder.id);
      const listed = (await service.list(ACCOUNT)).items.find((item) => item.id === wallet.id);
      expect(listed?.addresses).toHaveLength(2 * XPUB_GAP_LIMIT);
      expect(listed?.addresses[0]).toMatchObject({ address: derived(0, 0), chain: 0, index: 0 });
    });

    it('counts a used index another wallet of the account holds, so the gap runs from it', async () => {
      // Receive address 19 of the key is an address wallet of the account, with a transaction the account sees.
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [derived(0, 19)] });
      await used(derived(0, 19), 'f9'.repeat(32));
      const wallet = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).wallet;
      const receive = wallet.addresses.filter((row) => row.chain === 0);
      // Indexes 0 to 39 but 19, which stays with the address wallet: 20 unused ones after it.
      expect(receive).toHaveLength(39);
      expect(receive.some((row) => row.address === derived(0, 39))).toBe(true);
      expect(receive.some((row) => row.address === derived(0, 19))).toBe(false);
      expect(wallet.addresses.filter((row) => row.chain === 1)).toHaveLength(XPUB_GAP_LIMIT);
    });

    it('lets every account watch a key, tells nothing of others, and leaves the key free for its holder', async () => {
      await service.createXpubWallet(OTHER, { blockchain: REGTEST, extendedKey: tpub84() });
      const wallet = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).wallet;
      expect(wallet.kind).toBe('xpub');
      // The holder registers the same key for its passkey wallet afterwards, and its addresses stay its own.
      const holder = '00000000-0000-4000-8000-0000000000c3';
      await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [holder]);
      const registered = await chain.registerDescriptor(holder, REGTEST, `wpkh(${tpub84()}/<0;1>/*)`);
      // The sync service links the watched address to the holder's descriptor when it derives it.
      await owner.query(`UPDATE "btc_watched_address" SET "descriptor_id" = $1 WHERE "address" = $2`, [
        registered.descriptorId,
        derived(0, 0),
      ]);
      expect(await new BitcoinSendStore(api).foreignAddresses(REGTEST, holder, [derived(0, 0)])).toEqual([]);
      // Within the account a key is one wallet: again as xpub it answers that wallet, the key of its passkey wallet a
      // refusal.
      const again = await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
      expect(again).toEqual({ wallet: { ...wallet, syncState: expect.any(String) }, created: false });
      await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(1)}/<0;1>/*)`);
      expect(await failure(service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84(1) }))).toBe(
        '409 DescriptorRegisteredInAccount',
      );
      // A watched key is not registered as a descriptor of the account afterwards either.
      expect(await failure(chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84()}/<0;1>/*)`))).toBe(
        '409 DescriptorRegisteredInAccount',
      );
      // The id of an xpub wallet is no imported seed.
      expect(await failure(chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(2)}/<0;1>/*)`, wallet.id))).toBe(
        '404 ImportedSeedNotFound',
      );
    });

    describe('a key the account registers again (app hardware wallets: the address check on the device)', () => {
      /** The body of a refusal, to show that it carries nothing but its code. */
      const refusalBody = async (promise: Promise<unknown>) => {
        try {
          await promise;
        } catch (error) {
          return (error as { getResponse: () => unknown }).getResponse();
        }
        throw new Error('Expected a refusal');
      };
      const rows = async () => ({
        wallets: (await owner.query(`SELECT "id" FROM "account_wallet" ORDER BY "id"`)).map(
          (r: { id: string }) => r.id,
        ),
        addresses: (await owner.query(`SELECT count(*)::int AS "n" FROM "account_wallet_address"`))[0].n,
        requests: (await owner.query(`SELECT count(*)::int AS "n" FROM "btc_address_request"`))[0].n,
      });

      it('answers the existing xpub wallet of the account with created false and adds no wallet', async () => {
        const first = await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
        expect(first.created).toBe(true);
        const before = await rows();
        const again = await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
        expect(again).toEqual({ wallet: first.wallet, created: false });
        // The key in another spelling of the same account descriptor (scriptType that agrees) is the same wallet.
        const spelled = await service.createXpubWallet(ACCOUNT, {
          blockchain: REGTEST,
          extendedKey: tpub84(),
          scriptType: 'wpkh',
        });
        expect(spelled).toEqual({ wallet: first.wallet, created: false });
        expect(await rows()).toEqual(before);
        // The answer is the account's wallet as the list shows it, also after a sync.
        await syncPass();
        const listed = (await service.list(ACCOUNT)).items.find((item) => item.id === first.wallet.id);
        expect(
          (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).wallet,
        ).toEqual(listed);
      });

      it('answers the existing wallet also when the account is at its limit of wallets', async () => {
        const first = await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
        for (let n = 1; n < MAX_WATCH_WALLETS_PER_ACCOUNT; n++) {
          await owner.query(
            `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2)`,
            [ACCOUNT, REGTEST],
          );
        }
        expect(await failure(service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84(1) }))).toBe(
          '409 TooManyWallets',
        );
        const again = await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
        expect(again).toMatchObject({ wallet: { id: first.wallet.id }, created: false });
      });

      it("never answers another account's wallet: the key is a new wallet of the caller, and each gets its own", async () => {
        const others = await service.createXpubWallet(OTHER, { blockchain: REGTEST, extendedKey: tpub84() });
        const mine = await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
        expect(mine.created).toBe(true);
        expect(mine.wallet.id).not.toBe(others.wallet.id);
        // Again, each account gets its own wallet and never the other's.
        const mineAgain = await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
        const othersAgain = await service.createXpubWallet(OTHER, { blockchain: REGTEST, extendedKey: tpub84() });
        expect(mineAgain).toMatchObject({ wallet: { id: mine.wallet.id }, created: false });
        expect(othersAgain).toMatchObject({ wallet: { id: others.wallet.id }, created: false });
        // A key only the other account holds is a new wallet of the caller (nothing of the other account is told).
        await service.createXpubWallet(OTHER, { blockchain: REGTEST, extendedKey: tpub84(4) });
        const fresh = await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84(4) });
        expect(fresh.created).toBe(true);
        expect((await service.list(OTHER)).items.map((item) => item.id)).not.toContain(fresh.wallet.id);
      });

      it('refuses the key with another descriptor, or as the passkey wallet, with 409 and no data', async () => {
        await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
        // The key of account 1 is the passkey wallet's.
        await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(1)}/<0;1>/*)`);
        const before = await rows();
        // The same key without its origin is another account descriptor (fingerprint 00000000).
        const bare = accountKey('t', "m/84'/1'/0'").publicExtendedKey;
        const refusals = [
          await refusalBody(
            service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: bare, scriptType: 'wpkh' }),
          ),
          await refusalBody(service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84(1) })),
        ];
        for (const body of refusals) {
          expect(body).toEqual({
            statusCode: 409,
            code: 'DescriptorRegisteredInAccount',
            message: 'DescriptorRegisteredInAccount',
          });
        }
        expect(await rows()).toEqual(before);
      });
    });

    it('answers a wallet the cap of requested addresses stops as incomplete, never as synced', async () => {
      const wallet = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).wallet;
      await syncPass();
      await used(derived(0, 3), 'd3'.repeat(32));
      // The account asked for 1000 other addresses within the window.
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT $1, $2, 'requested-' || n FROM generate_series(1, 1000) AS n`,
        [REGTEST, ACCOUNT],
      );
      expect((await service.list(ACCOUNT)).items[1]).toMatchObject({ id: wallet.id, syncState: 'error' });
      expect(await failure(chain.account(ACCOUNT, REGTEST, { importId: wallet.id }))).toBe('409 TooManyAddresses');
    });

    it('refuses a key that is too long or invalid, beyond the limit of wallets, and beyond the cap', async () => {
      expect(
        await failure(service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: 'x'.repeat(201) })),
      ).toBe('400 ExtendedKeyInvalid');
      expect(await failure(service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: 'tpub' }))).toBe(
        '400 ExtendedKeyInvalid',
      );
      const parsed = parseExtendedKey(NETWORK, tpub84(3));
      expect(
        await store.createXpubWallet(OTHER, REGTEST, parsed.descriptor, descriptorAccountKey(parsed.parsed), 20, 10),
      ).toBe('too-many-addresses');
      expect(await owner.query(`SELECT * FROM "account_wallet"`)).toEqual([]);
      for (let n = 0; n < MAX_WATCH_WALLETS_PER_ACCOUNT; n++) {
        await owner.query(
          `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2)`,
          [ACCOUNT, REGTEST],
        );
      }
      expect(await failure(service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() }))).toBe(
        '409 TooManyWallets',
      );
    });
  });

  describe('descriptor wallets (POST wallets/descriptor)', () => {
    it('stores a descriptor as the xpub wallet of its key: the same wallet as POST wallets/xpub', async () => {
      const first = await service.createDescriptorWallet(ACCOUNT, {
        blockchain: REGTEST,
        descriptor: `wpkh(${tpub84()}/0/*)`,
      });
      expect(first.created).toBe(true);
      expect(first.wallet).toMatchObject({
        kind: 'xpub',
        blockchains: [REGTEST],
        watchOnly: true,
        readOnlyReason: 'WatchOnly',
        descriptor: parseExtendedKey(NETWORK, tpub84()).descriptor,
        descriptors: [],
      });
      // Receive and change, as for an xpub wallet.
      expect(first.wallet.addresses.filter((row) => row.chain === 0)).toHaveLength(XPUB_GAP_LIMIT);
      expect(first.wallet.addresses.filter((row) => row.chain === 1)).toHaveLength(XPUB_GAP_LIMIT);
      const again = await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
      expect(again).toEqual({ wallet: first.wallet, created: false });
      const stored = first.wallet.descriptor as string;
      const spelled = await service.createDescriptorWallet(ACCOUNT, { blockchain: REGTEST, descriptor: stored });
      expect(spelled).toEqual({ wallet: first.wallet, created: false });
      expect(await owner.query(`SELECT "id" FROM "account_wallet"`)).toEqual([{ id: first.wallet.id }]);
      // No descriptor is registered: the key stays free for its holder.
      expect(await owner.query(`SELECT * FROM "btc_wallet_descriptor"`)).toEqual([]);
    });

    it('keeps another origin path, derives below the key, and tops the wallet up like any xpub wallet', async () => {
      const key = accountKey('t', "m/48'/1'/0'/2'");
      const trOf = (chainIndex: 0 | 1, index: number) =>
        btc.p2tr(
          (key.deriveChild(chainIndex).deriveChild(index).publicKey as Uint8Array).subarray(1),
          undefined,
          REGTEST_PARAMS,
        ).address as string;
      const { wallet, created } = await service.createDescriptorWallet(ACCOUNT, {
        blockchain: REGTEST,
        descriptor: `tr([${fingerprint()}/48'/1'/0'/2']${key.publicExtendedKey}/<0;1>/*)`,
      });
      expect(created).toBe(true);
      expect(
        wallet.descriptor?.startsWith(`tr([${fingerprint()}/48h/1h/0h/2h]${key.publicExtendedKey}/<0;1>/*)#`),
      ).toBe(true);
      expect(wallet.addresses[0]).toMatchObject({ address: trOf(0, 0), scriptType: 'tr', chain: 0, index: 0 });
      expect(wallet.addresses.find((row) => row.chain === 1)).toMatchObject({ address: trOf(1, 0), index: 0 });
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 1000, 0, 100)`,
        [REGTEST, trOf(0, 7), '7a'.repeat(32)],
      );
      await syncPass();
      // The list and the account view top it up from the stored descriptor with its origin.
      const listed = (await service.list(ACCOUNT)).items.find((item) => item.id === wallet.id);
      expect(listed?.addresses.filter((row) => row.chain === 0)).toHaveLength(28);
      const view = await chain.account(ACCOUNT, REGTEST, { importId: wallet.id });
      expect(view.addresses).toHaveLength(28 + XPUB_GAP_LIMIT);
    });

    it('refuses with the codes of a descriptor and of POST wallets/xpub, and stores nothing', async () => {
      const refusal = (descriptor: string, blockchain = REGTEST) =>
        failure(service.createDescriptorWallet(ACCOUNT, { blockchain, descriptor }));
      expect(await refusal(`wpkh(${tpub84()}/<0;1>/*)${' '.repeat(300)}`)).toBe('400 DescriptorInvalid');
      expect(await refusal(`wpkh(${tpub84()}/<0;1>/*)#aaaaaaaa`)).toBe('400 DescriptorChecksumInvalid');
      expect(await refusal(`wsh(sortedmulti(1,${tpub84()}/0/*))`)).toBe('400 DescriptorKindNotSupported');
      expect(await refusal(`wpkh(${tpub84()}/<0;1>/*)`, 'Nope')).toBe('404 EsploraNotConfigured');
      // A tpub on Bitcoin is no key of that network.
      expect(await refusal(`wpkh(${tpub84()}/<0;1>/*)`, 'Bitcoin')).toBe('400 DescriptorInvalid');
      const off = new WalletsService(
        config,
        allFamiliesOff(),
        store,
        secrets,
        featuresWith({ passwordWallet: false }),
        allNetworksOn(),
        lifetimesWith(),
      );
      expect(
        await failure(
          off.createDescriptorWallet(ACCOUNT, { blockchain: REGTEST, descriptor: `wpkh(${tpub84()}/0/*)` }),
        ),
      ).toBe('403 WalletFamilyDisabled');
      expect(await owner.query(`SELECT * FROM "account_wallet"`)).toEqual([]);
      // The key of the passkey wallet, and the key of an xpub wallet with another descriptor.
      await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(1)}/<0;1>/*)`);
      expect(await refusal(`wpkh(${tpub84(1)}/<0;1>/*)`)).toBe('409 DescriptorRegisteredInAccount');
      await service.createDescriptorWallet(ACCOUNT, { blockchain: REGTEST, descriptor: `wpkh(${tpub84()}/0/*)` });
      // Another script type of the same key, also under the origin of another purpose, is another descriptor.
      expect(await refusal(`pkh(${tpub84()}/<0;1>/*)`)).toBe('409 DescriptorRegisteredInAccount');
      const bare = accountKey('t', "m/84'/1'/0'").publicExtendedKey;
      expect(await refusal(`tr(${bare}/<0;1>/*)`)).toBe('409 DescriptorRegisteredInAccount');
      for (let n = 1; n < MAX_WATCH_WALLETS_PER_ACCOUNT; n++) {
        await owner.query(
          `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2)`,
          [ACCOUNT, REGTEST],
        );
      }
      expect(await refusal(`wpkh(${tpub84(2)}/<0;1>/*)`)).toBe('409 TooManyWallets');
    });
  });

  describe('the script-type candidates of an extended public key (POST wallets/xpub/candidates)', () => {
    const bare = () => accountKey('t', "m/84'/1'/0'").publicExtendedKey;
    /** The P2WPKH address of `chain/index` below the BIP-84 regtest account key of the test seed. */
    const wpkhAt = (chainIndex: 0 | 1, index: number) =>
      btc.p2wpkh(
        accountKey('t', "m/84'/1'/0'").deriveChild(chainIndex).deriveChild(index).publicKey as Uint8Array,
        REGTEST_PARAMS,
      ).address as string;
    const requests = async (account = ACCOUNT) =>
      (
        await owner.query(`SELECT count(*)::int AS "n" FROM "btc_address_request" WHERE "wallet_account_id" = $1`, [
          account,
        ])
      )[0].n;
    const zero = { confirmed: 0, unconfirmed: 0, total: 0 };
    /** The budget each call took (`charge`), in order. */
    const charged: string[] = [];
    /** One call as the controller makes it: a read of the budget first, then the service, which may charge a write. */
    const check = (svc: WalletsService, account: string, body: { blockchain: string; extendedKey: string }) => {
      charged.push('read');
      return svc.xpubCandidates(account, body, () => void charged.push('write'));
    };

    beforeEach(() => {
      charged.length = 0;
    });

    it('requests the first addresses of every candidate, answers syncing, then used or unused', async () => {
      const first = await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: bare() });
      expect(first).toEqual({
        candidates: (['wpkh', 'tr', 'sh-wpkh', 'pkh'] as const).map((scriptType) => ({
          scriptType,
          descriptor: parseExtendedKey(NETWORK, bare(), scriptType).descriptor,
          state: 'syncing',
          txCount: 0,
          balance: zero,
        })),
        complete: false,
      });
      expect(await requests()).toBe(4 * 2 * CANDIDATE_ADDRESSES_PER_CHAIN);
      // It stores no wallet.
      expect(await owner.query(`SELECT * FROM "account_wallet"`)).toEqual([]);
      await syncPass();
      // One transaction of the P2WPKH candidate touches a receive and a change address: counted once.
      for (const address of [wpkhAt(0, 3), wpkhAt(1, 0)]) {
        await owner.query(
          `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
           VALUES ($1, $2, $3, 1000, 0, 100)`,
          [REGTEST, address, 'c0'.repeat(32)],
        );
      }
      await owner.query(
        `UPDATE "btc_watched_address" SET "confirmed_balance" = 1000, "unconfirmed_balance" = 250 WHERE "address" = $1`,
        [wpkhAt(0, 3)],
      );
      // The last change address of a candidate is read as well.
      await owner.query(`UPDATE "btc_watched_address" SET "confirmed_balance" = 5 WHERE "address" = $1`, [
        wpkhAt(1, CANDIDATE_ADDRESSES_PER_CHAIN - 1),
      ]);
      const second = await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: bare() });
      expect(second.complete).toBe(true);
      expect(
        second.candidates.map(({ scriptType, state, txCount, balance }) => ({ scriptType, state, txCount, balance })),
      ).toEqual([
        { scriptType: 'wpkh', state: 'used', txCount: 1, balance: { confirmed: 1005, unconfirmed: 250, total: 1255 } },
        { scriptType: 'tr', state: 'unused', txCount: 0, balance: zero },
        { scriptType: 'sh-wpkh', state: 'unused', txCount: 0, balance: zero },
        { scriptType: 'pkh', state: 'unused', txCount: 0, balance: zero },
      ]);
      // Asking again adds no request, so it takes its read alone; the first call added them and took a write on top.
      expect(await requests()).toBe(4 * 2 * CANDIDATE_ADDRESSES_PER_CHAIN);
      expect(charged).toEqual(['read', 'write', 'read']);
      // The descriptor of a candidate is the wallet POST wallets/descriptor stores.
      const added = await service.createDescriptorWallet(ACCOUNT, {
        blockchain: REGTEST,
        descriptor: second.candidates[0].descriptor,
      });
      expect(added.wallet.descriptor).toBe(second.candidates[0].descriptor);
    });

    it('answers one candidate when the origin fixes the script type', async () => {
      const answer = await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
      expect(answer.candidates.map((candidate) => candidate.scriptType)).toEqual(['wpkh']);
      expect(await requests()).toBe(2 * CANDIDATE_ADDRESSES_PER_CHAIN);
      // The same key without origin adds the other script types: a write again, then reads only.
      await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: bare() });
      await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
      expect(charged).toEqual(['read', 'write', 'read', 'write', 'read']);
    });

    it('answers a password account as it answers a PRF account', async () => {
      const both = await withPasswordAccount();
      const body = { blockchain: REGTEST, extendedKey: bare() };
      const [prfFirst, passwordFirst] = [await check(both, ACCOUNT, body), await check(both, OTHER, body)];
      expect(passwordFirst).toEqual(prfFirst);
      expect(passwordFirst.complete).toBe(false);
      expect(passwordFirst.candidates.map(({ scriptType, state }) => [scriptType, state])).toEqual([
        ['wpkh', 'syncing'],
        ['tr', 'syncing'],
        ['sh-wpkh', 'syncing'],
        ['pkh', 'syncing'],
      ]);

      await syncPass();
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 1000, 0, 100)`,
        [REGTEST, wpkhAt(0, 0), 'f0'.repeat(32)],
      );
      await owner.query(`UPDATE "btc_watched_address" SET "confirmed_balance" = 1000 WHERE "address" = $1`, [
        wpkhAt(0, 0),
      ]);
      const [prf, password] = [await check(both, ACCOUNT, body), await check(both, OTHER, body)];
      expect(password).toEqual(prf);
      expect(password.complete).toBe(true);
      expect(password.candidates.map(({ state, txCount, balance }) => [state, txCount, balance.total])).toEqual([
        ['used', 1, 1000],
        ['unused', 0, 0],
        ['unused', 0, 0],
        ['unused', 0, 0],
      ]);

      // Each account has requests of its own and pays the same for them.
      expect([await requests(ACCOUNT), await requests(OTHER)]).toEqual(
        Array(2).fill(4 * 2 * CANDIDATE_ADDRESSES_PER_CHAIN),
      );
      expect(charged).toEqual(['read', 'write', 'read', 'write', 'read', 'read']);
    });

    it('takes no write for addresses the own descriptor derives, and one again once a request expired', async () => {
      // The key is the passkey wallet's: its addresses are the account's own and never a new request.
      await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84()}/<0;1>/*)`);
      // The sync service derived them for the descriptor.
      for (const chainIndex of [0, 1] as const) {
        for (let n = 0; n < CANDIDATE_ADDRESSES_PER_CHAIN; n++) {
          await owner.query(
            `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
             VALUES ($1, $2, (SELECT "id" FROM "btc_wallet_descriptor"), $3, $4)`,
            [REGTEST, wpkhAt(chainIndex, n), chainIndex, n],
          );
        }
      }
      await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
      expect(charged).toEqual(['read']);
      // A request of the account outside the window is new again: a write.
      await check(service, OTHER, { blockchain: REGTEST, extendedKey: tpub84(5) });
      await owner.query(
        `UPDATE "btc_address_request"
         SET "first_requested_at" = now() - interval '400 days', "last_requested_at" = now() - interval '400 days'`,
      );
      await check(service, OTHER, { blockchain: REGTEST, extendedKey: tpub84(5) });
      expect(charged).toEqual(['read', 'read', 'write', 'read', 'write']);
    });

    it("tells nothing of another account's watch of the key: syncing until synced for this account", async () => {
      await check(service, OTHER, { blockchain: REGTEST, extendedKey: tpub84() });
      await syncPass();
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 1000, 0, 100)`,
        [REGTEST, wpkhAt(0, 0), 'd0'.repeat(32)],
      );
      expect((await check(service, OTHER, { blockchain: REGTEST, extendedKey: tpub84() })).candidates[0].state).toBe(
        'used',
      );
      const mine = await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
      expect(mine).toMatchObject({ candidates: [{ state: 'syncing', txCount: 0, balance: zero }], complete: false });
      await syncPass();
      expect(
        (await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).candidates[0],
      ).toMatchObject({
        state: 'used',
        txCount: 1,
      });
    });

    /** The sync service refuses `address` for its long history, as `BitcoinStore` marks it, and deletes its rows. */
    const refuse = async (address: string, syncedAt: 'keep' | 'never') => {
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = $2,
           "synced_at" = CASE WHEN $3 THEN "synced_at" ELSE NULL END WHERE "address" = $1`,
        [address, HISTORY_TOO_LONG, syncedAt === 'keep'],
      );
      await owner.query(`DELETE FROM "btc_address_transaction" WHERE "address" = $1`, [address]);
    };
    const wpkhOnly = async () =>
      (await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() })).candidates[0];

    it('answers a candidate with an address refused before it ever synced as used, never syncing for good', async () => {
      await wpkhOnly();
      await refuse(wpkhAt(0, 4), 'never');
      // The other addresses are not synced yet: still syncing.
      expect(await wpkhOnly()).toMatchObject({ state: 'syncing' });
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now() WHERE "address" <> $1`,
        [wpkhAt(0, 4)],
      );
      // The refused address is terminal: the candidate is used and the check complete, with what is known.
      const answer = await check(service, ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84() });
      expect(answer).toEqual({
        candidates: [expect.objectContaining({ scriptType: 'wpkh', state: 'used', txCount: 0, balance: zero })],
        complete: true,
      });
    });

    it('keeps a candidate used when its used address is refused for its long history after the account saw it', async () => {
      await wpkhOnly();
      await syncPass();
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 1000, 0, 100)`,
        [REGTEST, wpkhAt(1, 2), 'e2'.repeat(32)],
      );
      expect(await wpkhOnly()).toMatchObject({ state: 'used', txCount: 1 });
      // The sync service refuses it later and deletes its transactions: still used, with what is known (none).
      await refuse(wpkhAt(1, 2), 'keep');
      expect(await wpkhOnly()).toMatchObject({ state: 'used', txCount: 0 });
      // Without the refusal the same rows would read as unused.
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'synced', "last_error" = NULL`);
      expect(await wpkhOnly()).toMatchObject({ state: 'unused', txCount: 0 });
    });

    it('refuses an invalid key, a disabled family, and an account at its cap, and requests nothing', async () => {
      const refusal = (extendedKey: string, svc = service) =>
        failure(check(svc, ACCOUNT, { blockchain: REGTEST, extendedKey }));
      expect(await refusal('tpub')).toBe('400 ExtendedKeyInvalid');
      expect(await refusal('x'.repeat(201))).toBe('400 ExtendedKeyInvalid');
      const off = new WalletsService(
        config,
        allFamiliesOff(),
        store,
        secrets,
        featuresWith({ passwordWallet: false }),
        allNetworksOn(),
        lifetimesWith(),
      );
      expect(await refusal(tpub84(), off)).toBe('403 WalletFamilyDisabled');
      expect(await requests()).toBe(0);
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT $1, $2, 'requested-' || n FROM generate_series(1, 990) AS n`,
        [REGTEST, ACCOUNT],
      );
      expect(await refusal(tpub84())).toBe('409 TooManyAddresses');
      expect(await requests()).toBe(990);
      // Every call took its read; only the refused call that would add requests took a write on top.
      expect(charged).toEqual(['read', 'read', 'read', 'read', 'write']);
      expect(await owner.query(`SELECT 1 FROM "btc_watched_address"`)).toEqual([]);
    });
  });

  describe('private-key wallets', () => {
    it('stores the device ciphertext and watches the addresses of the public key', async () => {
      const wallet = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(1, COMPRESSED_G.toUpperCase()));
      const expected = publicKeyAddresses(NETWORK, COMPRESSED_G).sort((a, b) => a.address.localeCompare(b.address));
      expect(wallet).toMatchObject({
        id: uuid('d', 1),
        kind: 'private-key',
        blockchains: [REGTEST],
        watchOnly: false,
        spendableScriptTypes: ['wpkh'],
        readOnlyReason: 'ScriptTypeNotSpendable',
        syncState: 'syncing',
        addresses: expected.map((entry) => ({ ...entry, blockchain: REGTEST, syncing: true })),
        secret: { payload: { v: 1, alg: 'A256GCM', ciphertext: b64(40, 1) }, slots: [{ credentialId: CREDENTIAL }] },
      });
      const [secret] = await owner.query(`SELECT "purpose" FROM "encrypted_secret"`);
      expect(secret).toEqual({ purpose: 'private-key' });
      // Its P2WPKH coins are answered by the account view of the wallet.
      const view = await chain.account(ACCOUNT, REGTEST, { importId: wallet.id, scriptType: 'wpkh' });
      expect(view.addresses.map((row) => row.address)).toEqual([
        expected.find((e) => e.scriptType === 'wpkh')?.address,
      ]);
    });

    it('takes a passphrase slot only while passwordWallet is on, and a password change must name the wallet', async () => {
      const withPhrase = (n: number) =>
        privateKeyBody(n, COMPRESSED_G, { slots: [passphraseSlot({ id: uuid('e', n) })] });
      // passwordWallet off: refused on the creation and on a new slot, and nothing is stored
      expect(await failure(service.createPrivateKeyWallet(ACCOUNT, withPhrase(60)))).toBe('400 SlotKindNotSupported');
      expect(await owner.query(`SELECT 1 FROM "encrypted_secret"`)).toEqual([]);
      const prf = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(61, COMPRESSED_G));
      expect(await failure(service.addSlot(ACCOUNT, prf.id, passphraseSlot({ id: uuid('e', 62) })))).toBe(
        '400 SlotKindNotSupported',
      );

      // passwordWallet on: a user whose passkey has no PRF keeps the key under the personal password
      const password = new WalletsService(
        config,
        allFamiliesOn(),
        store,
        secrets,
        allFeaturesOn(),
        allNetworksOn(),
        lifetimesWith(),
      );
      expect((await password.addSlot(ACCOUNT, prf.id, passphraseSlot({ id: uuid('e', 62) }))).kind).toBe('passphrase');
      await password.remove(ACCOUNT, prf.id);
      const key = await password.createPrivateKeyWallet(ACCOUNT, withPhrase(63));
      expect(key.secret?.slots).toEqual([expect.objectContaining({ id: uuid('e', 63), kind: 'passphrase' })]);
      // the password change must name it, or nothing changes
      const change = (ids: string[]) =>
        secrets.replacePassphraseSlots(
          ACCOUNT,
          ids.map((secretId, n) => ({
            secretId,
            slot: parseSlot(passphraseSlot({ id: uuid('f', 70 + n) }), ALL_SLOT_KINDS),
          })),
        );
      expect(await change([])).toBe('passphrase-mismatch');
      expect(await change([key.id])).toEqual([
        { secretId: key.id, slot: expect.objectContaining({ id: uuid('f', 70) }) },
      ]);
    });

    it('gives a password account with a passphrase slot what a PRF account with a passkey-prf slot gets', async () => {
      const both = await withPasswordAccount();
      const imports = [
        { account: ACCOUNT, n: 80, own: slot({ id: uuid('e', 80) }) },
        { account: OTHER, n: 81, own: passphraseSlot({ id: uuid('e', 81) }) },
      ];
      /** What the wallet is apart from its id, its time and its secret. */
      const plain = ({ id, createdAt, secret, ...rest }: Awaited<ReturnType<typeof both.createPrivateKeyWallet>>) => {
        expect([typeof id, typeof createdAt, secret?.payload.ciphertext]).toEqual(['string', 'string', b64(40, 9)]);
        return rest;
      };

      const created = [];
      for (const { account, n, own } of imports) {
        const body = privateKeyBody(n, COMPRESSED_G, { payload: payload({ ciphertext: b64(40, 9) }), slots: [own] });
        created.push(await both.createPrivateKeyWallet(account, body));
      }
      const [prf, password] = created;
      expect(plain(password)).toEqual(plain(prf));
      expect(password).toMatchObject({
        id: uuid('d', 81),
        kind: 'private-key',
        spendableScriptTypes: ['wpkh'],
        syncState: 'syncing',
      });
      expect(prf.secret?.slots).toEqual([expect.objectContaining({ kind: 'passkey-prf', credentialId: CREDENTIAL })]);
      expect(password.secret?.slots).toEqual([
        expect.objectContaining({ kind: 'passphrase', credentialId: null, kdf: kdf() }),
      ]);
      expect(
        await owner.query(
          `SELECT s."wallet_account_id" AS "account", s."purpose", k."kind"
           FROM "encrypted_secret" s JOIN "encrypted_secret_slot" k ON k."encrypted_secret_id" = s."id" ORDER BY s."id"`,
        ),
      ).toEqual([
        { account: ACCOUNT, purpose: 'private-key', kind: 'passkey-prf' },
        { account: OTHER, purpose: 'private-key', kind: 'passphrase' },
      ]);

      // Once synced, the list and the account view answer the key of both alike.
      await syncPass();
      const listed = [];
      const views = [];
      for (const [index, { account }] of imports.entries()) {
        const { items } = await both.list(account, { kind: 'private-key' });
        expect(items.map((item) => item.id)).toEqual([created[index].id]);
        listed.push(plain(items[0]));
        views.push(
          (await chain.account(account, REGTEST, { importId: created[index].id, scriptType: 'wpkh' })).addresses,
        );
      }
      expect(listed[1]).toEqual(listed[0]);
      expect(listed[1].syncState).toBe('synced');
      expect(views[1]).toEqual(views[0]);
      expect(views[1]).toHaveLength(1);
    });

    it('takes only P2PKH from an uncompressed key, which it cannot spend', async () => {
      const wallet = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(2, UNCOMPRESSED_G));
      expect(wallet).toMatchObject({
        spendableScriptTypes: [],
        readOnlyReason: 'ScriptTypeNotSpendable',
        addresses: [{ scriptType: 'pkh' }],
      });
    });

    it('stores nothing for a refused key, credential, id, address, or count', async () => {
      expect(await failure(service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(3, 'nope')))).toBe(
        '400 PublicKeyInvalid',
      );
      expect(
        await failure(
          service.createPrivateKeyWallet(
            ACCOUNT,
            privateKeyBody(3, COMPRESSED_G, { slots: [slot({ id: uuid('e', 3), credentialId: 'b3RoZXI' })] }),
          ),
        ),
      ).toBe('400 CredentialNotOwned');
      await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(4, COMPRESSED_G));
      expect(
        await failure(
          service.createPrivateKeyWallet(
            ACCOUNT,
            privateKeyBody(4, childKey(1), { slots: [slot({ id: uuid('e', 44) })] }),
          ),
        ),
      ).toBe('409 EncryptedSecretIdTaken');
      // The same key again: its addresses are in a wallet of the account already; the second secret is rolled back.
      expect(await failure(service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(5, COMPRESSED_G)))).toBe(
        '409 AddressInOtherWallet',
      );
      expect(await owner.query(`SELECT "id" FROM "encrypted_secret"`)).toEqual([{ id: uuid('d', 4) }]);
      // Beyond the cap of requested addresses.
      const entries = publicKeyAddresses(NETWORK, childKey(2));
      const stored = await secrets.create(
        ACCOUNT,
        'private-key',
        uuid('d', 6),
        parsePayload(payload()),
        parseSlots([slot({ id: uuid('e', 6) })]),
        20,
        (manager) => store.insertPrivateKeyWallet(manager, ACCOUNT, uuid('d', 6), REGTEST, entries, 1),
      );
      expect(stored).toBe('too-many-addresses');
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "account_wallet"`)).toEqual([{ n: 1 }]);
      // A failure that is no refusal is no answer.
      const failing = {
        query: (sql: string) =>
          sql.includes('INSERT INTO "account_wallet"') ? Promise.reject(new Error('disk full')) : Promise.resolve([]),
      } as unknown as EntityManager;
      await expect(
        store.insertPrivateKeyWallet(failing, ACCOUNT, uuid('d', 7), REGTEST, entries, 1000),
      ).rejects.toThrow('disk full');
    });

    it('imports a private key again after its wallet spent and was deleted', async () => {
      const keyAddress = publicKeyAddresses(NETWORK, COMPRESSED_G)[0].address;
      const first = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(17, COMPRESSED_G));
      // Its spend was submitted: the account owns the address for good (`btc_address_owner` is never deleted).
      await owner.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
        [REGTEST, keyAddress, ACCOUNT],
      );
      await service.remove(ACCOUNT, first.id);
      const again = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(18, COMPRESSED_G));
      expect(again).toMatchObject({ kind: 'private-key', spendableScriptTypes: ['wpkh'] });
      expect(again.addresses.map((row) => row.address)).toContain(keyAddress);
    });

    it('refuses a private key whose address the passkey wallet or an imported seed derives', async () => {
      const keyAddress = publicKeyAddresses(NETWORK, COMPRESSED_G)[0].address;
      // Another account owns nothing of it.
      await service.createPrivateKeyWallet(
        OTHER,
        privateKeyBody(14, COMPRESSED_G, { slots: [slot({ id: uuid('e', 14), credentialId: 'b3RoZXI' })] }),
      );
      // Derived by the account's own descriptor.
      const registered = await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(4)}/<0;1>/*)`);
      const derivedKey = Buffer.from(
        accountKey('t', "m/84'/1'/4'").deriveChild(0).deriveChild(0).publicKey as Uint8Array,
      ).toString('hex');
      const derivedAddress = publicKeyAddresses(NETWORK, derivedKey)[0].address;
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
           "derivation_index") VALUES ($1, $2, $3, $4, 0, 0)`,
        [REGTEST, derivedAddress, ACCOUNT, registered.descriptorId],
      );
      expect(await failure(service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(15, derivedKey)))).toBe(
        '409 AddressInOtherWallet',
      );
      // An address wallet may watch such an address: it never takes it from the wallet that spends it.
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [keyAddress, derivedAddress] });
      expect(
        await owner.query(`SELECT "id" FROM "encrypted_secret" WHERE "wallet_account_id" = $1`, [ACCOUNT]),
      ).toEqual([]);
    });

    it('gives an address of a private-key wallet to an own descriptor that derives it later', async () => {
      const derivedKey = Buffer.from(
        accountKey('t', "m/84'/1'/6'").deriveChild(0).deriveChild(0).publicKey as Uint8Array,
      ).toString('hex');
      const [wpkh, ...others] = publicKeyAddresses(NETWORK, derivedKey).map((entry) => entry.address);
      const key = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(16, derivedKey));
      expect(key).toMatchObject({ spendableScriptTypes: ['wpkh'] });
      // The passkey wallet registers the account key of the private key afterwards; the sync service derives it.
      const registered = await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(6)}/<0;1>/*)`);
      await owner.query(
        `UPDATE "btc_watched_address" SET "descriptor_id" = $1, "chain" = 0, "derivation_index" = 0 WHERE "address" = $2`,
        [registered.descriptorId, wpkh],
      );
      // The address spends for the passkey wallet, so it is that wallet's: the private-key wallet leaves it out.
      const listed = (await service.list(ACCOUNT)).items.find((item) => item.id === key.id);
      expect(listed?.addresses.map((row) => row.address).sort()).toEqual([...others].sort());
      expect(listed).toMatchObject({ spendableScriptTypes: [], readOnlyReason: 'ScriptTypeNotSpendable' });
      const view = await chain.account(ACCOUNT, REGTEST, { importId: key.id });
      expect(view.addresses.map((row) => row.address).sort()).toEqual([...others].sort());
      expect(await failure(chain.account(ACCOUNT, REGTEST, { importId: key.id, scriptType: 'wpkh' }))).toBe(
        '404 DescriptorNotRegistered',
      );
      expect(await new BitcoinSendStore(api).spansWallets(REGTEST, ACCOUNT, [wpkh])).toBe(false);
    });

    it('refuses the wallet beyond the limit of private-key wallets', async () => {
      for (let n = 0; n < MAX_PRIVATE_KEY_WALLETS_PER_ACCOUNT; n++) {
        await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(100 + n, childKey(100 + n)));
      }
      expect(await failure(service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(200, childKey(200))))).toBe(
        '409 TooManyWallets',
      );
    });

    it('manages the key slots of a private-key wallet and of an imported seed', async () => {
      await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(8, COMPRESSED_G));
      const added = await service.addSlot(
        ACCOUNT,
        uuid('d', 8),
        slot({ id: uuid('e', 80), credentialId: SECOND_CREDENTIAL }),
      );
      expect(added).toMatchObject({ id: uuid('e', 80), credentialId: SECOND_CREDENTIAL });
      expect(
        await failure(
          service.addSlot(ACCOUNT, uuid('d', 8), slot({ id: uuid('e', 81), credentialId: SECOND_CREDENTIAL })),
        ),
      ).toBe('409 SlotExists');
      await service.removeSlot(ACCOUNT, uuid('d', 8), uuid('e', 80));
      expect(await failure(service.removeSlot(ACCOUNT, uuid('d', 8), uuid('e', 8)))).toBe('409 LastSlot');
      expect(await failure(service.removeSlot(ACCOUNT, uuid('d', 8), 'nope'))).toBe('404 SlotNotFound');
      expect(await failure(service.addSlot(ACCOUNT, 'nope', slot({ id: uuid('e', 82) })))).toBe('404 WalletNotFound');
      expect(await failure(service.addSlot(OTHER, uuid('d', 8), slot({ id: uuid('e', 83) })))).toBe(
        '404 WalletNotFound',
      );
      // An imported seed takes slots through the same route.
      await secrets.create(
        ACCOUNT,
        'imported-seed',
        uuid('f', 1),
        parsePayload(payload()),
        parseSlots([slot({ id: uuid('e', 90) })]),
        20,
      );
      expect(
        await service.addSlot(ACCOUNT, uuid('f', 1), slot({ id: uuid('e', 91), credentialId: SECOND_CREDENTIAL })),
      ).toMatchObject({
        id: uuid('e', 91),
      });
    });
  });

  describe('the wallet list and the removal of a wallet', () => {
    it('lists every wallet of the account, passkey first, then by creation, never another account', async () => {
      await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(5)}/<0;1>/*)`);
      await secrets.create(
        ACCOUNT,
        'imported-seed',
        uuid('f', 2),
        parsePayload(payload()),
        parseSlots([slot({ id: uuid('e', 92) })]),
        20,
      );
      const trKey = `[${fingerprint()}/86h/1h/0h]${accountKey('t', "m/86'/1'/0'").publicExtendedKey}/<0;1>/*`;
      await chain.registerDescriptor(ACCOUNT, REGTEST, `tr(${trKey})`, uuid('f', 2));
      await owner.query(`UPDATE "encrypted_secret" SET "created_at" = now() - interval '1 minute'`);
      const address = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(4)] });
      await service.createAddressWallet(OTHER, { blockchain: REGTEST, addresses: [wpkhOf(5)] });
      const { items } = await service.list(ACCOUNT);
      expect(items.map((item) => [item.kind, item.id])).toEqual([
        ['passkey', PASSKEY_WALLET_ID],
        ['seed', uuid('f', 2)],
        ['address', address.id],
      ]);
      expect(items[0]).toMatchObject({
        blockchains: [REGTEST],
        syncState: 'syncing',
        descriptors: [{ scriptType: 'wpkh' }],
      });
      expect(items[1]).toMatchObject({
        spendableScriptTypes: [],
        readOnlyReason: 'ScriptTypeNotSpendable',
        descriptors: [{ scriptType: 'tr' }],
        secret: { slots: [{ id: uuid('e', 92) }] },
      });
    });

    it('answers the sync state of a registered descriptor from its scan and its addresses', async () => {
      const registered = await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(10)}/<0;1>/*)`);
      await owner.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = now()`);
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
           "derivation_index") VALUES ($1, $2, $3, $4, 0, 0)`,
        [REGTEST, wpkhOf(40), ACCOUNT, registered.descriptorId],
      );
      const state = async () => (await service.list(ACCOUNT)).items[0];
      expect(await state()).toMatchObject({ syncState: 'syncing', descriptors: [{ scannedAt: expect.any(String) }] });
      await syncPass();
      expect((await state()).syncState).toBe('synced');
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'error'`);
      expect((await state()).syncState).toBe('error');
    });

    it('leaves a DFX Ultra descriptor out of the passkey wallet, whose list and sync state it never changes', async () => {
      // stored as `POST /v1/wallet/ultra/:blockchain/descriptor` stores it: no encrypted secret, like the passkey wallet
      const [ultra] = await owner.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
         VALUES ($1, $2, $3, $4) RETURNING "id"`,
        [REGTEST, ACCOUNT, ultraDescriptor(), ultraAccountKey(ultraDescriptor())],
      );
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
           "derivation_index", "status") VALUES ($1, $2, $3, $4, 0, 0, 'error')`,
        [REGTEST, ultraAddress(0, 0).address, ACCOUNT, ultra.id],
      );
      expect((await service.list(ACCOUNT)).items).toEqual([{ ...passkeyOnly, createdAt: expect.any(String) }]);
      const registered = await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(11)}/<0;1>/*)`);
      await owner.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = now()`);
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
           "derivation_index", "status") VALUES ($1, $2, $3, $4, 0, 0, 'synced')`,
        [REGTEST, wpkhOf(41), ACCOUNT, registered.descriptorId],
      );
      const [passkey] = (await service.list(ACCOUNT)).items;
      expect(passkey).toMatchObject({ syncState: 'synced', descriptors: [{ descriptorId: registered.descriptorId }] });
      expect(passkey.descriptors).toHaveLength(1);
    });

    it('orders wallets of the same creation time by id', async () => {
      for (const id of [uuid('a', 2), uuid('a', 1)]) {
        await owner.query(
          `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "created_at")
           VALUES ($1, $2, 'address', $3, '2030-01-01T00:00:00Z')`,
          [id, ACCOUNT, REGTEST],
        );
      }
      const { items } = await service.list(ACCOUNT);
      expect(items.map((item) => item.id)).toEqual([PASSKEY_WALLET_ID, uuid('a', 1), uuid('a', 2)]);
      expect(items[1]).toMatchObject({ syncState: 'none', blockchains: [REGTEST] });
    });

    it('answers a fixed address the account derives from its own descriptor as visible at once', async () => {
      const wallet = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(6)] });
      const registered = await chain.registerDescriptor(ACCOUNT, REGTEST, `wpkh(${tpub84(6)}/<0;1>/*)`);
      await owner.query(
        `UPDATE "btc_watched_address" SET "descriptor_id" = $1, "status" = 'synced', "synced_at" = now() - interval '1 day'`,
        [registered.descriptorId],
      );
      const item = (await service.list(ACCOUNT)).items.find((entry) => entry.id === wallet.id);
      expect(item?.addresses).toEqual([expect.objectContaining({ address: wpkhOf(6), syncing: false })]);
    });

    it('removes each kind of wallet with its rows, and nothing of another account', async () => {
      expect(await failure(service.remove(ACCOUNT, PASSKEY_WALLET_ID))).toBe('409 PasskeyWalletNotRemovable');
      expect(await failure(service.remove(ACCOUNT, 'nope'))).toBe('404 WalletNotFound');
      expect(await failure(service.remove(ACCOUNT, uuid('d', 99)))).toBe('404 WalletNotFound');
      const address = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(7)] });
      const xpub = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84(7) })).wallet;
      const key = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(9, COMPRESSED_G));
      await secrets.create(
        ACCOUNT,
        'imported-seed',
        uuid('f', 3),
        parsePayload(payload()),
        parseSlots([slot({ id: uuid('e', 93) })]),
        20,
      );
      expect(await failure(service.remove(OTHER, address.id))).toBe('404 WalletNotFound');
      expect(await failure(service.remove(OTHER, key.id))).toBe('404 WalletNotFound');
      for (const id of [address.id, xpub.id, key.id, uuid('f', 3)]) {
        await service.remove(ACCOUNT, id);
      }
      expect((await service.list(ACCOUNT)).items.map((item) => item.kind)).toEqual(['passkey']);
      for (const table of ['account_wallet', 'account_wallet_address', 'btc_wallet_descriptor', 'encrypted_secret']) {
        expect(await owner.query(`SELECT * FROM "${table}"`)).toEqual([]);
      }
      // The account's requests of the fixed addresses stay and expire as usual.
      expect((await owner.query(`SELECT count(*)::int AS "n" FROM "btc_address_request"`))[0].n).toBeGreaterThan(0);
      // A second delete of a watch-only wallet that is gone meanwhile finds nothing to delete.
      expect(await store.removeWatchWallet(ACCOUNT, address.id)).toBe(false);
    });

    /** An address wallet of the account and an imported seed of the other account whose descriptor derives it. */
    const importOfOther = async (withWallet = true) => {
      const keyOf = () => accountKey('t', "m/84'/1'/5'");
      const addressOf = (index: number) =>
        btc.p2wpkh(keyOf().deriveChild(0).deriveChild(index).publicKey as Uint8Array, REGTEST_PARAMS).address as string;
      const wallet = withWallet
        ? await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [addressOf(0)] })
        : undefined;
      const seed = uuid('f', 5);
      await secrets.create(
        OTHER,
        'imported-seed',
        seed,
        parsePayload(payload()),
        parseSlots([slot({ id: uuid('e', 95), credentialId: 'b3RoZXI' })]),
        20,
      );
      const registered = await chain.registerDescriptor(
        OTHER,
        REGTEST,
        `wpkh([${fingerprint()}/84h/1h/5h]${keyOf().publicExtendedKey}/<0;1>/*)`,
        seed,
      );
      return { wallet, seed, descriptorId: registered.descriptorId, addressOf };
    };

    it("keeps a fixed address visible when the account's own imported seed that derived it is deleted", async () => {
      const keyOf = () => accountKey('t', "m/84'/1'/7'");
      const address = btc.p2wpkh(keyOf().deriveChild(0).deriveChild(0).publicKey as Uint8Array, REGTEST_PARAMS)
        .address as string;
      const seed = uuid('f', 7);
      await secrets.create(
        ACCOUNT,
        'imported-seed',
        seed,
        parsePayload(payload()),
        parseSlots([slot({ id: uuid('e', 97) })]),
        20,
      );
      const registered = await chain.registerDescriptor(
        ACCOUNT,
        REGTEST,
        `wpkh([${fingerprint()}/84h/1h/7h]${keyOf().publicExtendedKey}/<0;1>/*)`,
        seed,
      );
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
           "status", "synced_at") VALUES ($1, $2, $3, 0, 0, 'synced', now() - interval '1 hour')`,
        [REGTEST, address, registered.descriptorId],
      );
      // The account's own descriptor derives the address, so the address wallet requests nothing for it.
      const wallet = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [address] });
      expect(wallet).toMatchObject({ syncState: 'synced' });
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "btc_address_request"`)).toEqual([{ n: 0 }]);
      await service.remove(ACCOUNT, seed);
      // The delete requests it for the account as of its last sync: still synced, and kept like every fixed address.
      expect((await service.list(ACCOUNT)).items.find((item) => item.id === wallet.id)).toMatchObject({
        syncState: 'synced',
        addresses: [expect.objectContaining({ address, syncing: false })],
      });
      expect(await owner.query(`SELECT "wallet_account_id", "address" FROM "btc_address_request"`)).toEqual([
        { wallet_account_id: ACCOUNT, address },
      ]);
    });

    it('keeps the newest request of the addresses the delete of an imported seed requests, as of their last sync', async () => {
      const keyOf = () => accountKey('t', "m/84'/1'/9'");
      const addressOf = (index: number) =>
        btc.p2wpkh(keyOf().deriveChild(0).deriveChild(index).publicKey as Uint8Array, REGTEST_PARAMS).address as string;
      const [synced, never] = [addressOf(0), addressOf(1)];
      const seed = uuid('f', 9);
      await secrets.create(
        ACCOUNT,
        'imported-seed',
        seed,
        parsePayload(payload()),
        parseSlots([slot({ id: uuid('e', 99) })]),
        20,
      );
      const registered = await chain.registerDescriptor(
        ACCOUNT,
        REGTEST,
        `wpkh([${fingerprint()}/84h/1h/9h]${keyOf().publicExtendedKey}/<0;1>/*)`,
        seed,
      );
      // The sync service derived both addresses; it synced the first an hour ago and the second never.
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
           "status", "synced_at")
         VALUES ($1, $2, $4, 0, 0, 'synced', now() - interval '1 hour'), ($1, $3, $4, 0, 1, 'pending', NULL)`,
        [REGTEST, synced, never, registered.descriptorId],
      );
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [synced, never] });
      const rows = () =>
        owner.query(
          `SELECT w."address", w."newest_request_at" = r."first_requested_at" AS "kept",
                  r."first_requested_at" = w."synced_at" AS "as_of_sync",
                  (SELECT count(*)::int FROM (${WAITING_REQUESTS}) d) AS "defined",
                  (SELECT count(*)::int FROM (${WAITING_REQUESTS_OF_ALL}) c) AS "counted"
           FROM "btc_watched_address" w
           LEFT JOIN "btc_address_request" r ON r."blockchain" = w."blockchain" AND r."address" = w."address"
           WHERE w."blockchain" = $1 AND $2::int = 0 ORDER BY w."address" = $4`,
          [REGTEST, 0, WAITING_REQUESTS_WINDOW_HOURS, never],
        );
      // Its own descriptor derives them, so the account has no request of them, and no address has a newest one.
      expect(await rows()).toEqual([
        { address: synced, kept: null, as_of_sync: null, defined: 0, counted: 0 },
        { address: never, kept: null, as_of_sync: null, defined: 0, counted: 0 },
      ]);

      await service.remove(ACCOUNT, seed);
      // The delete detaches the rows and requests them in one statement: each address has the time of its request. The
      // synced one was requested as of its sync, so it does not wait; the other one as of now, and it waits, counted from
      // the addresses as the definition counts it.
      expect(await rows()).toEqual([
        { address: synced, kept: true, as_of_sync: true, defined: 1, counted: 1 },
        { address: never, kept: true, as_of_sync: null, defined: 1, counted: 1 },
      ]);
      expect(
        await owner.query(
          `SELECT "address" FROM "btc_watched_address"
           WHERE "newest_request_at" IS NOT NULL AND ("synced_at" IS NULL OR "synced_at" < "newest_request_at")`,
        ),
      ).toEqual([{ address: never }]);
    });

    it('waits for a wallet write in progress and keeps the fixed address it adds', async () => {
      const { seed, descriptorId, addressOf } = await importOfOther(false);
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
           "status", "synced_at") VALUES ($1, $2, $3, 0, 0, 'synced', now())`,
        [REGTEST, addressOf(0), descriptorId],
      );
      const runner = owner.createQueryRunner();
      await runner.startTransaction();
      let removed = false;
      try {
        // A wallet of the account takes the address in a transaction still open: it requested the address (which locks
        // its watch row) and inserted it as a fixed address.
        await runner.query(`UPDATE "btc_watched_address" SET "last_requested_at" = now() WHERE "address" = $1`, [
          addressOf(0),
        ]);
        const [{ id }] = await runner.query(
          `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2)
           RETURNING "id"`,
          [ACCOUNT, REGTEST],
        );
        await runner.query(
          `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address",
             "script_type") VALUES ($1, $2, $3, $4, 'wpkh')`,
          [id, ACCOUNT, REGTEST, addressOf(0)],
        );
        const removal = service.remove(OTHER, seed).then(() => (removed = true));
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(removed).toBe(false);
        await runner.commitTransaction();
        await removal;
      } finally {
        await runner.release();
      }
      expect(removed).toBe(true);
      expect(await owner.query(`SELECT "address", "descriptor_id", "status" FROM "btc_watched_address"`)).toEqual([
        { address: addressOf(0), descriptor_id: null, status: 'synced' },
      ]);
    });

    it('ends the payments of a deleted seed after its addresses are locked, as the release of a key does', async () => {
      const { seed, descriptorId, addressOf } = await importOfOther();
      await owner.query(
        `UPDATE "btc_watched_address" SET "descriptor_id" = $1, "chain" = 0, "derivation_index" = 0 WHERE "address" = $2`,
        [descriptorId, addressOf(0)],
      );
      await owner.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at", "encrypted_secret_id")
         VALUES ($1, $2, $3, 'x', '[]', '[]', 1, 1, 1, now() + interval '5 minutes', $4)`,
        [OTHER, REGTEST, 'fb'.repeat(32), seed],
      );
      const release = owner.createQueryRunner();
      await release.startTransaction();
      let removal: Promise<unknown> = Promise.resolve();
      try {
        const [{ pid }] = await release.query(`SELECT pg_backend_pid() AS "pid"`);
        await release.query(`UPDATE "btc_watched_address" SET "key_id" = gen_random_uuid() WHERE "address" = $1`, [
          addressOf(0),
        ]);
        removal = service.remove(OTHER, seed);
        removal.catch(() => undefined);
        await pollUntil(async () => {
          const [{ n }] = await owner.query(
            `SELECT count(*)::int AS "n" FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids("pid"))`,
            [pid],
          );
          return n > 0;
        });
        // The delete waits for the address and holds no payment yet, so the release goes on.
        await release.query(`SELECT 1 FROM "bitcoin_prepared_payment" FOR UPDATE NOWAIT`);
        await release.commitTransaction();
      } finally {
        if (release.isTransactionActive) {
          await release.rollbackTransaction();
        }
        await release.release();
      }
      await removal;
      expect(await owner.query(`SELECT "expires_at" <= now() AS "ended" FROM "bitcoin_prepared_payment"`)).toEqual([
        { ended: true },
      ]);
    });

    it('waits for a link of the sync service in progress and keeps the fixed address it links', async () => {
      const { seed, descriptorId, addressOf } = await importOfOther();
      const runner = owner.createQueryRunner();
      await runner.startTransaction();
      let removed = false;
      try {
        // The sync service links the wallet's address to the import's descriptor in a transaction still open.
        await runner.query(LOCK_DESCRIPTOR_LINKS_SHARED, [descriptorId]);
        await runner.query(
          `UPDATE "btc_watched_address" SET "descriptor_id" = $1, "chain" = 0, "derivation_index" = 0
           WHERE "address" = $2`,
          [descriptorId, addressOf(0)],
        );
        const removal = service.remove(OTHER, seed).then(() => (removed = true));
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(removed).toBe(false);
        await runner.commitTransaction();
        await removal;
      } finally {
        await runner.release();
      }
      expect(removed).toBe(true);
      expect(await owner.query(`SELECT "address", "descriptor_id" FROM "btc_watched_address"`)).toEqual([
        { address: addressOf(0), descriptor_id: null },
      ]);
    });

    it('keeps the watch of a fixed address when the imported seed of another account that derived it is deleted', async () => {
      const { wallet, seed, descriptorId, addressOf } = await importOfOther();
      const registered = { descriptorId };
      // The sync service derived the wallet's address and one more for the other account's import, and synced them.
      await owner.query(
        `UPDATE "btc_watched_address" SET "descriptor_id" = $1, "chain" = 0, "derivation_index" = 0 WHERE "address" = $2`,
        [registered.descriptorId, addressOf(0)],
      );
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
         VALUES ($1, $2, $3, 0, 1)`,
        [REGTEST, addressOf(1), registered.descriptorId],
      );
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 1000, 0, 100)`,
        [REGTEST, addressOf(0), 'f5'.repeat(32)],
      );
      await syncPass();
      expect((await service.list(ACCOUNT)).items[1]).toMatchObject({ id: wallet.id, syncState: 'synced' });
      await service.remove(OTHER, seed);
      // The import's own address goes with its descriptor; the wallet's address stays watched with its history.
      expect(
        await owner.query(
          `SELECT "address", "descriptor_id", "chain", "derivation_index", "status" FROM "btc_watched_address"`,
        ),
      ).toEqual([
        { address: addressOf(0), descriptor_id: null, chain: null, derivation_index: null, status: 'synced' },
      ]);
      expect(await owner.query(`SELECT "address" FROM "btc_address_transaction"`)).toEqual([{ address: addressOf(0) }]);
      expect((await service.list(ACCOUNT)).items[1]).toMatchObject({
        id: wallet.id,
        syncState: 'synced',
        addresses: [expect.objectContaining({ address: addressOf(0), syncing: false })],
      });
    });

    it('refuses the removal of a private-key wallet while one of its payments is live', async () => {
      const key = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(10, COMPRESSED_G));
      await owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
           "amount", "fee", "destination", "status", "encrypted_secret_id")
         VALUES ($1, $2, $3, '00', '[]', 1, 1, 'x', 'queued', $4)`,
        [REGTEST, 'ab'.repeat(32), ACCOUNT, key.id],
      );
      expect(await failure(service.remove(ACCOUNT, key.id))).toBe('409 WalletPaymentPending');
    });
  });

  describe('spending', () => {
    const prepared = (address: string, txid: string): NewPrepared => ({
      walletAccountId: ACCOUNT,
      blockchain: REGTEST,
      txid,
      psbt: 'cHNidP8=',
      inputs: [{ txid: 'cd'.repeat(32), vout: 0, value: 1_000, address }],
      outputs: [{ address: wpkhOf(50), value: 500, kind: 'destination' }],
      amount: 500,
      fee: 100,
      feeRate: 2,
      ttlMs: 60_000,
    });

    it('spends a private-key wallet as its own wallet, and a watch-only address as before', async () => {
      const send = new BitcoinSendStore(api);
      const key = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(11, COMPRESSED_G));
      const keyAddress = publicKeyAddresses(NETWORK, COMPRESSED_G)[0].address;
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(12)] });
      const xpub = (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84(8) })).wallet;
      const plain = wpkhOf(14);
      expect(await send.spansWallets(REGTEST, ACCOUNT, [keyAddress])).toBe(false);
      expect(await send.spansWallets(REGTEST, ACCOUNT, [keyAddress, plain])).toBe(true);
      // A watch-only wallet has no key here: its addresses spend for the passkey wallet, as before, and never block it.
      expect(await send.spansWallets(REGTEST, ACCOUNT, [plain, wpkhOf(12), xpub.addresses[0].address])).toBe(false);
      // Another account's private-key wallet tells nothing.
      expect(await send.spansWallets(REGTEST, OTHER, [keyAddress, plain])).toBe(false);

      const record = await send.underSpendLock(REGTEST, ACCOUNT, (tx) =>
        tx.insertPrepared(prepared(keyAddress, 'a1'.repeat(32))),
      );
      const [row] = await owner.query(`SELECT "encrypted_secret_id" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [
        record.id,
      ]);
      expect(row).toEqual({ encrypted_secret_id: key.id });
      const passkey = await send.underSpendLock(REGTEST, ACCOUNT, (tx) =>
        tx.insertPrepared(prepared(wpkhOf(12), 'a2'.repeat(32))),
      );
      expect(
        await owner.query(`SELECT "encrypted_secret_id" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [passkey.id]),
      ).toEqual([{ encrypted_secret_id: null }]);
      const mixed = prepared(keyAddress, 'a3'.repeat(32));
      mixed.inputs.push({ txid: 'ce'.repeat(32), vout: 0, value: 1_000, address: plain });
      expect(await failure(send.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(mixed)))).toBe(
        '400 AddressesOfSeveralWallets',
      );
    });

    it('keeps the prepared payment of a private-key wallet when its id is deleted as an imported seed', async () => {
      const send = new BitcoinSendStore(api);
      const key = await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(13, COMPRESSED_G));
      const keyAddress = publicKeyAddresses(NETWORK, COMPRESSED_G)[0].address;
      const record = await send.underSpendLock(REGTEST, ACCOUNT, (tx) =>
        tx.insertPrepared(prepared(keyAddress, 'a4'.repeat(32))),
      );
      const live = async () =>
        (
          await owner.query(`SELECT "expires_at" > now() AS "live" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [
            record.id,
          ])
        )[0].live;
      expect(await live()).toBe(true);
      // the wrong purpose: no secret, so nothing is written
      expect(await secrets.remove(ACCOUNT, 'imported-seed', key.id)).toBe('not-found');
      expect(await live()).toBe(true);
      expect((await service.list(ACCOUNT)).items.map((item) => item.id)).toContain(key.id);
      // the delete of the wallet itself releases it
      expect(await secrets.remove(ACCOUNT, 'private-key', key.id)).toBe(true);
      expect(await live()).toBe(false);
    });
  });

  describe('the sync service', () => {
    it('keeps the watch and the request of a fixed wallet address, and expires the rest as before', async () => {
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(20)] });
      await chain.requestAddresses(REGTEST, ACCOUNT, [wpkhOf(21)]);
      await chain.requestAddresses(REGTEST, OTHER, [wpkhOf(20)]);
      await owner.query(`UPDATE "btc_watched_address" SET "first_requested_at" = now() - interval '400 days',
        "last_requested_at" = now() - interval '400 days'`);
      await owner.query(`UPDATE "btc_address_request" SET "first_requested_at" = now() - interval '400 days',
        "last_requested_at" = now() - interval '400 days'`);
      await new BitcoinStore(syncDb, REGTEST).expireRequested(30, 180);
      expect(await owner.query(`SELECT "address" FROM "btc_watched_address"`)).toEqual([{ address: wpkhOf(20) }]);
      expect(await owner.query(`SELECT "wallet_account_id", "address" FROM "btc_address_request"`)).toEqual([
        { wallet_account_id: ACCOUNT, address: wpkhOf(20) },
      ]);
    });
  });

  describe('the names of watch-only wallets (feature walletNames)', () => {
    let named: WalletsService;

    beforeAll(() => {
      named = new WalletsService(
        config,
        allFamiliesOn(),
        store,
        secrets,
        featuresWith({ passwordWallet: false }),
        allNetworksOn(),
        lifetimesWith(),
      );
    });

    const names = async (walletAccountId = ACCOUNT) =>
      (await named.list(walletAccountId)).items.map((item) => [item.kind, item.name]);

    it('stores the name of a new address or xpub wallet and answers it on every entry of the list', async () => {
      const address = await named.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [wpkhOf(50)],
        name: '  Cold storage  ',
      });
      expect(address.name).toBe('Cold storage');
      const xpub = await named.createXpubWallet(ACCOUNT, {
        blockchain: REGTEST,
        extendedKey: tpub84(11),
        name: 'Ledger',
      });
      expect([xpub.created, xpub.wallet.name]).toEqual([true, 'Ledger']);
      // Registered again: the existing wallet keeps its name.
      const again = await named.createXpubWallet(ACCOUNT, {
        blockchain: REGTEST,
        extendedKey: tpub84(11),
        name: 'New',
      });
      expect([again.created, again.wallet.id, again.wallet.name]).toEqual([false, xpub.wallet.id, 'Ledger']);
      // The same account descriptor through POST wallets/descriptor: the same wallet, which keeps its name.
      const spelled = await named.createDescriptorWallet(ACCOUNT, {
        blockchain: REGTEST,
        descriptor: xpub.wallet.descriptor as string,
        name: 'Other',
      });
      expect([spelled.created, spelled.wallet.id, spelled.wallet.name]).toEqual([false, xpub.wallet.id, 'Ledger']);
      // Without a name, or with null, a wallet has none.
      const plain = await named.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(51)] });
      const cleared = await named.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [wpkhOf(52)],
        name: null,
      });
      expect([plain.name, cleared.name]).toEqual([null, null]);
      await named.createPrivateKeyWallet(ACCOUNT, privateKeyBody(30, COMPRESSED_G));
      expect(await names()).toEqual([
        ['passkey', null],
        ['address', 'Cold storage'],
        ['xpub', 'Ledger'],
        ['address', null],
        ['address', null],
        ['private-key', null],
      ]);
      // The list without the feature carries no name, and a name of a create request is ignored.
      expect((await service.list(ACCOUNT)).items.every((item) => !('name' in item))).toBe(true);
      const ignored = await service.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [wpkhOf(53)],
        name: 5,
      });
      expect('name' in ignored).toBe(false);
      expect((await names()).slice(-1)).toEqual([['address', null]]);
    });

    it('stores the name of a new descriptor wallet, and ignores it while the feature is off', async () => {
      const { wallet, created } = await named.createDescriptorWallet(ACCOUNT, {
        blockchain: REGTEST,
        descriptor: `wpkh(${tpub84(14)}/<0;1>/*)`,
        name: ' Trezor ',
      });
      expect([created, wallet.kind, wallet.name]).toEqual([true, 'xpub', 'Trezor']);
      const off = await service.createDescriptorWallet(ACCOUNT, {
        blockchain: REGTEST,
        descriptor: `wpkh(${tpub84(15)}/<0;1>/*)`,
        name: 5,
      });
      expect([off.created, 'name' in off.wallet]).toEqual([true, false]);
      expect(await names()).toEqual([
        ['passkey', null],
        ['xpub', 'Trezor'],
        ['xpub', null],
      ]);
    });

    it('refuses a name it cannot store with 400 WalletNameInvalid and stores no wallet', async () => {
      for (const name of ['', '   ', 'x'.repeat(65), 'a\u0007b', 'line\nbreak', 5, ['a'], { a: 1 }]) {
        expect(
          await failure(named.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(54)], name })),
        ).toBe('400 WalletNameInvalid');
        expect(
          await failure(named.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84(12), name })),
        ).toBe('400 WalletNameInvalid');
        expect(
          await failure(
            named.createDescriptorWallet(ACCOUNT, { blockchain: REGTEST, descriptor: `wpkh(${tpub84(12)}/0/*)`, name }),
          ),
        ).toBe('400 WalletNameInvalid');
      }
      expect(await names()).toEqual([['passkey', null]]);
    });

    it('sets, changes, and clears the name of a watch-only wallet of the account', async () => {
      const address = await named.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(55)] });
      const xpub = (await named.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84(13) })).wallet;
      expect((await named.rename(ACCOUNT, address.id, { name: ' Savings ' })).name).toBe('Savings');
      // 64 characters, counted as the column counts them (an emoji is one character).
      const long = '\u{1F600}'.repeat(64);
      const renamed = await named.rename(ACCOUNT, xpub.id, { name: long });
      expect([renamed.id, renamed.kind, renamed.name]).toEqual([xpub.id, 'xpub', long]);
      expect(await names()).toEqual([
        ['passkey', null],
        ['address', 'Savings'],
        ['xpub', long],
      ]);
      expect((await named.rename(ACCOUNT, address.id, { name: null })).name).toBeNull();
      expect(await failure(named.rename(ACCOUNT, address.id, { name: '\u{1F600}'.repeat(65) }))).toBe(
        '400 WalletNameInvalid',
      );
      expect(await failure(named.rename(ACCOUNT, address.id, { name: undefined }))).toBe('400 WalletNameInvalid');
      expect(await names()).toEqual([
        ['passkey', null],
        ['address', null],
        ['xpub', long],
      ]);
    });

    it('names no other kind of wallet and no wallet of another account', async () => {
      const mine = await named.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(56)] });
      const others = await named.createAddressWallet(OTHER, {
        blockchain: REGTEST,
        addresses: [wpkhOf(57)],
        name: 'Theirs',
      });
      const key = await named.createPrivateKeyWallet(ACCOUNT, privateKeyBody(31, COMPRESSED_G));
      await secrets.create(
        ACCOUNT,
        'imported-seed',
        uuid('f', 31),
        parsePayload(payload()),
        parseSlots([slot({ id: uuid('e', 131) })]),
        20,
      );
      for (const id of [PASSKEY_WALLET_ID, key.id, uuid('f', 31)]) {
        expect(await failure(named.rename(ACCOUNT, id, { name: 'x' }))).toBe('409 WalletNameNotSupported');
      }
      // Another account's wallet answers like an unknown one and keeps its name.
      for (const id of [others.id, uuid('d', 99), 'nope']) {
        expect(await failure(named.rename(ACCOUNT, id, { name: 'x' }))).toBe('404 WalletNotFound');
      }
      expect(await names(OTHER)).toEqual([
        ['passkey', null],
        ['address', 'Theirs'],
      ]);
      // The name is checked before the wallet.
      expect(await failure(named.rename(ACCOUNT, 'nope', { name: '' }))).toBe('400 WalletNameInvalid');
      expect((await named.rename(ACCOUNT, mine.id, { name: 'Mine' })).name).toBe('Mine');
    });

    it('lets the column hold a name only for a watch-only wallet, of at most 64 characters', async () => {
      const key = await named.createPrivateKeyWallet(ACCOUNT, privateKeyBody(32, COMPRESSED_G));
      const address = await named.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [wpkhOf(58)] });
      await expect(owner.query(`UPDATE "account_wallet" SET "name" = 'x' WHERE "id" = $1`, [key.id])).rejects.toThrow(
        'CHK_account_wallet_name',
      );
      await expect(
        owner.query(`UPDATE "account_wallet" SET "name" = $2 WHERE "id" = $1`, [address.id, 'x'.repeat(65)]),
      ).rejects.toThrow('CHK_account_wallet_name');
      await expect(
        owner.query(`UPDATE "account_wallet" SET "name" = '' WHERE "id" = $1`, [address.id]),
      ).rejects.toThrow('CHK_account_wallet_name');
    });
  });

  describe('the migration', () => {
    // A rollback of `1799010000000-WalletManagement` drops `account_wallet` with the name of a watch-only wallet, which
    // the later migration `1799170000000-WalletSettingsNames` added: it is put back as that migration adds it, and so
    // are the device accounts (`1799470000000-DeviceAccounts`), which a test rolls back before it.
    afterEach(async () => {
      const [{ count }] = await owner.query(
        `SELECT count(*)::int AS "count" FROM information_schema.columns
         WHERE "table_name" = 'account_wallet' AND "column_name" = 'name'`,
      );
      if (count === 0) {
        const runner = owner.createQueryRunner();
        try {
          await WalletSettingsNames1799170000000.addWalletNameColumn(runner);
          await new DeviceAccounts1799470000000().up(runner);
        } finally {
          await runner.release();
        }
      }
    });

    it('gives the sync service only the fixed addresses and the endpoints no update', async () => {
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
      expect(await asRole(SYNC_ROLE, `SELECT * FROM "account_wallet_address"`)).toBe('ok');
      // Of them it adds only the public key (migration `1799470000000-DeviceAccounts`).
      expect(await asRole(SYNC_ROLE, `UPDATE "account_wallet_address" SET "address" = 'x'`)).toContain(
        'permission denied',
      );
      expect(await asRole(SYNC_ROLE, `SELECT * FROM "account_wallet"`)).toContain('permission denied');
      expect(await asRole(API_ROLE, `UPDATE "account_wallet" SET "kind" = 'xpub'`)).toContain('permission denied');
      // Of a wallet, the endpoints update only its name (migration `1799170000000-WalletSettingsNames`).
      expect(await asRole(API_ROLE, `UPDATE "account_wallet" SET "name" = NULL`)).toBe('ok');
      expect(await asRole(API_ROLE, `UPDATE "account_wallet" SET "name" = NULL, "blockchain" = 'x'`)).toContain(
        'permission denied',
      );
      expect(await asRole(SYNC_ROLE, `UPDATE "account_wallet" SET "name" = NULL`)).toContain('permission denied');
      // The endpoints may detach a watch row from its descriptor, and change nothing else of it.
      expect(
        await asRole(
          API_ROLE,
          `UPDATE "btc_watched_address" SET "descriptor_id" = NULL, "chain" = NULL, "derivation_index" = NULL`,
        ),
      ).toBe('ok');
      expect(await asRole(API_ROLE, `UPDATE "btc_watched_address" SET "status" = 'synced'`)).toContain(
        'permission denied',
      );
    });

    it('adds and removes only private-key in the check of the purposes, before and after the wallet seed', async () => {
      const migration = new WalletManagement1799010000000();
      const runner = owner.createQueryRunner();
      const check = async (): Promise<{ name: string; definition: string }> => {
        const rows = await owner.query(
          `SELECT "conname" AS "name", pg_get_constraintdef("oid") AS "definition" FROM "pg_constraint"
           WHERE "conrelid" = '"encrypted_secret"'::regclass AND "contype" = 'c' AND "conname" LIKE '%purpose%'`,
        );
        expect(rows).toHaveLength(1);
        return rows[0];
      };
      const purposes = (definition: string) => [...definition.matchAll(/'([^']*)'/g)].map((match) => match[1]).sort();
      const replace = async (name: string, list: string) => {
        await owner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT IF EXISTS "encrypted_secret_purpose_check"`);
        await owner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT IF EXISTS "CHK_encrypted_secret_purpose"`);
        await owner.query(`ALTER TABLE "encrypted_secret" ADD CONSTRAINT "${name}" CHECK ("purpose" IN (${list}))`);
      };
      try {
        await new DeviceAccounts1799470000000().down(runner);
        // After the wallet seed (`1798810000000-PasswordWallet`), the rollback removes only private-key; a second one
        // finds nothing to remove.
        await migration.down(runner);
        let now = await check();
        expect([now.name, purposes(now.definition)]).toEqual([
          'CHK_encrypted_secret_purpose',
          ['imported-seed', 'wallet-seed'],
        ]);
        await migration.down(runner);
        expect(await check()).toEqual(now);
        await migration.up(runner);
        now = await check();
        expect([now.name, purposes(now.definition)]).toEqual([
          'CHK_encrypted_secret_purpose',
          ['imported-seed', 'private-key', 'wallet-seed'],
        ]);
        await migration.down(runner);
        // Without the wallet seed (its migration rolled back), private-key joins the first check and its rollback
        // restores the first name.
        await replace('encrypted_secret_purpose_check', `'imported-seed'`);
        await migration.up(runner);
        now = await check();
        expect([now.name, purposes(now.definition)]).toEqual([
          'CHK_encrypted_secret_purpose',
          ['imported-seed', 'private-key'],
        ]);
        await migration.down(runner);
        now = await check();
        expect([now.name, purposes(now.definition)]).toEqual(['encrypted_secret_purpose_check', ['imported-seed']]);
        // A check that allows private-key already stays as it is.
        await replace('CHK_encrypted_secret_purpose', `'imported-seed', 'private-key', 'wallet-seed'`);
        const before = await check();
        await migration.up(runner);
        expect(await check()).toEqual(before);
        // Without a check of the purposes the migration stops before it changes anything.
        await migration.down(runner);
        await owner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT "CHK_encrypted_secret_purpose"`);
        await expect(migration.up(runner)).rejects.toThrow('expected one check of encrypted_secret.purpose, found 0');
        expect(await owner.query(`SELECT to_regclass('account_wallet') AS t`)).toEqual([{ t: null }]);
      } finally {
        await replace('CHK_encrypted_secret_purpose', `'imported-seed', 'wallet-seed'`);
        await migration.up(runner);
        await runner.release();
      }
      expect(purposes((await check()).definition)).toEqual(['imported-seed', 'private-key', 'wallet-seed']);
    });

    it('refuses a rollback that would lose a private key, and rolls back and up again otherwise', async () => {
      await service.createPrivateKeyWallet(ACCOUNT, privateKeyBody(12, COMPRESSED_G));
      const migration = new WalletManagement1799010000000();
      const runner = owner.createQueryRunner();
      try {
        await expect(migration.down(runner)).rejects.toThrow('the rollback is refused');
        await owner.query(`DELETE FROM "encrypted_secret"`);
        await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: tpub84(9) });
        await new DeviceAccounts1799470000000().down(runner);
        await migration.down(runner);
        expect(await owner.query(`SELECT to_regclass('account_wallet') AS t`)).toEqual([{ t: null }]);
        // The check of the purposes carries the name the wallet-seed migration gave it.
        await migration.up(runner);
        expect(await owner.query(`SELECT to_regclass('account_wallet') AS t`)).toEqual([{ t: 'account_wallet' }]);
      } finally {
        await runner.release();
      }
      await expect(
        owner.query(
          `INSERT INTO "encrypted_secret" ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce", "ciphertext")
           VALUES ($1, $2, 'other', 1, 'A256GCM', $3, $4)`,
          [uuid('d', 77), ACCOUNT, Buffer.alloc(12), Buffer.alloc(40)],
        ),
      ).rejects.toThrow(/check constraint/);
    });
  });
});
