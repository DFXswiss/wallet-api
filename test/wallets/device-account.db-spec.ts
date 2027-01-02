import { ConfigService } from '@nestjs/config';
import * as btc from '@scure/btc-signer';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AuthenticatedRequest } from '../../src/auth/session.guard';
import { AccountLimiter } from '../../src/bitcoin/account-limiter';
import { BitcoinController } from '../../src/bitcoin/bitcoin.controller';
import { BITCOIN_NETWORKS, REGTEST_PARAMS, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import {
  MAX_LIVE_PREPARES,
  MAX_REORG_DEPTH_BLOCKS,
  MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
  PREPARE_EXPIRES_AT,
} from '../../src/bitcoin/bitcoin-limits';
import { BitcoinPrepareRequestDto } from '../../src/bitcoin/bitcoin-prepare.dto';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore, NewPrepared, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { ChainBalanceHistoryService } from '../../src/bitcoin/chain/chain-balance-history.service';
import { ChainService } from '../../src/bitcoin/chain/chain.service';
import { ChainStore, PASSKEY_WALLET } from '../../src/bitcoin/chain/chain.store';
import { RELEASE_BATCH, endForeignPrepares, keyProofMessage } from '../../src/bitcoin/chain/device-account';
import * as walletDescriptor from '../../src/bitcoin/chain/wallet-descriptor';
import { XPUB_GAP_LIMIT, topUpXpubWallet, walletReads } from '../../src/bitcoin/chain/xpub-wallet';
import { txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { WALLET_FEATURES, WalletFeature, WalletFeatures } from '../../src/config/wallet-features';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { HistoryIds } from '../../src/dfx-history/history-ids';
import { parsePayload, parseSlots } from '../../src/encrypted-secret/encrypted-secret.format';
import { EncryptedSecretStore } from '../../src/encrypted-secret/encrypted-secret.store';
import { fillAddressKeys } from '../../src/sync/bitcoin/address-keys';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { releaseBoundKeys } from '../../src/sync/bitcoin/key-releases';
import { extendWalletGaps } from '../../src/sync/bitcoin/wallet-gaps';
import { SyncDatabase } from '../../src/sync/database';
import { MOST_LACKING } from '../../src/wallets/receive-address';
import { MAX_OPEN_PROOF_CHALLENGES, WalletsStore } from '../../src/wallets/wallets.store';
import { PASSKEY_WALLET_ID, WalletView, WalletsService } from '../../src/wallets/wallets.service';
import { p2wpkh } from '../bitcoin-fixtures';
import { DESTINATION, previousTransaction } from '../bitcoin-service.fixtures';
import { b64, failure, payload, slot, uuid } from '../encrypted-secret/fixtures';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { allFamiliesOff, allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { lifetimesWith } from '../wallet-lifetimes.fixtures';
import { allNetworksOn, networksWith } from '../wallet-networks.fixtures';
import { CORE, deviceAddress, deviceKey, signMessage, syncWrites } from './device.fixtures';
import { COMPRESSED_G, accountKey, fingerprint } from './fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const OTHER = '00000000-0000-4000-8000-0000000000d2';
const REGTEST = 'BitcoinRegtest';
/** The account key of the device account, as the stored registrations name it. */
const CORE_KEY = walletDescriptor.descriptorAccountKey(
  walletDescriptor.parseWalletDescriptor(CORE.descriptor, BITCOIN_NETWORKS.BitcoinRegtest),
);

const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;

/** Every feature off except the hardware wallets, the only one these payments need. */
const paying = (hardwareWallets = true) =>
  new WalletFeatures({
    ...(Object.fromEntries(WALLET_FEATURES.map((feature) => [feature, false])) as Record<WalletFeature, boolean>),
    hardwareWallets,
  });

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

// README, "Hardware wallets": the device account of a BitBox02, with the real services and stores as role wallet_api.
describe('the device account (Postgres, role wallet_api)', () => {
  let owner: DataSource;
  let api: DataSource;
  let syncDb: SyncDatabase;
  let store: WalletsStore;
  let service: WalletsService;
  let send: BitcoinSendService;

  const wallets = (overrides: { families?: ReturnType<typeof allFamiliesOn>; networks?: never; seconds?: number }) =>
    new WalletsService(
      config,
      overrides.families ?? allFamiliesOn(),
      store,
      new EncryptedSecretStore(api),
      featuresWith({ walletNames: false }),
      overrides.networks ?? allNetworksOn(),
      lifetimesWith(overrides.seconds ? { keyProofChallengeSeconds: overrides.seconds } : {}),
    );
  const payments = (hardwareWallets = true) =>
    new BitcoinSendService(config, new BitcoinSendStore(api), paying(hardwareWallets));

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    syncDb = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    store = new WalletsStore(api);
    service = wallets({});
    send = payments();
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
      'account_key_address',
      'account_gap_work',
      'key_release_work',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
    // The passkey the slots of a private key or an imported seed name.
    await owner.query(
      `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
       VALUES ($1, 'Y3JlZGVudGlhbA', 'pk', 'handle')`,
      [ACCOUNT],
    );
    await owner.query(`INSERT INTO "btc_chain_tip" VALUES ($1, 105, 'h', 105, now())`, [REGTEST]);
  });

  /** One pass of the sync service: every watched address is synced now. */
  const syncPass = () => syncWrites(owner, true);

  const watch = async (account = ACCOUNT, descriptor: string = CORE.descriptor): Promise<WalletView> =>
    (await service.createDescriptorWallet(account, { blockchain: REGTEST, descriptor })).wallet;

  const listed = async (id: string, account = ACCOUNT): Promise<WalletView> =>
    (await service.list(account)).items.find((item) => item.id === id) as WalletView;

  const proof = async (account: string, id: string, privateKey = deviceKey(0, 0).privateKey) => {
    const { challengeId, message } = await service.deviceChallenge(account, id);
    return { challengeId, signature: signMessage(privateKey, message) };
  };

  const bind = async (account: string, id: string) => service.bindDevice(account, id, await proof(account, id));

  /** A run of the job `.releases` of the sync service, which a proof wakes. */
  const releases = () => releaseBoundKeys(syncDb, REGTEST);

  /** A watched, bound and synced device account of `account`. */
  const device = async (account = ACCOUNT): Promise<WalletView> => {
    const { id } = await watch(account);
    await bind(account, id);
    await syncPass();
    return listed(id, account);
  };

  /** A transaction of `address`, in a block or (null) in the mempool, as the sync service writes it. */
  const transaction = async (address: string, txid: string, height: number | null = 100): Promise<void> => {
    await owner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
       VALUES ($1, $2, $3, 1000, 0, $4)`,
      [REGTEST, address, txid, height],
    );
    await written(address);
  };

  /** The end of a sync of one address: its watch row, which the trigger of the wallets' rows follows. */
  const written = (address: string) => syncWrites(owner, false, address);

  /** The next pass: the gap limits follow the used addresses, and the new addresses are synced as well. */
  const settle = async () => {
    await service.list(ACCOUNT);
    await service.list(OTHER);
    await syncPass();
  };

  /** A confirmed output of `value` to `address` with its previous transaction, and the pass after it. */
  async function fund(address: string, value = 100_000, byte = '4'): Promise<void> {
    await coin(address, value, byte);
    await settle();
  }

  /** A confirmed output of `value` to `address`, with its previous transaction; answers its txid. */
  async function coin(address: string, value = 100_000, byte = '4'): Promise<string> {
    const raw = previousTransaction(value, byte, address);
    const txid = txidFromSerialization(raw);
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at")
       VALUES ($1, $2, $3, 1, 'confirmed', now())`,
      [REGTEST, txid, raw.toString('hex')],
    );
    const script = Buffer.from(decodeWalletAddress(BITCOIN_NETWORKS.BitcoinRegtest, address).script).toString('hex');
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
       VALUES ($1, $2, 0, $3, $4, $5, 100, now())`,
      [REGTEST, txid, address, value, script],
    );
    await transaction(address, txid);
    return txid;
  }

  const pay = (importId: string, overrides: Record<string, unknown> = {}) =>
    ({
      importId,
      bip32Derivation: true,
      destination: DESTINATION,
      amount: '40000',
      feeRateSatPerVb: 2,
      ...overrides,
    }) as unknown as BitcoinPrepareRequestDto;

  const fromAddress = (address: string, changeAddress: string) =>
    ({
      addresses: [address],
      changeAddress,
      destination: DESTINATION,
      amount: '40000',
      feeRateSatPerVb: 2,
    }) as unknown as BitcoinPrepareRequestDto;

  /** The prepared payments, oldest first; `live` as a submit reads it. */
  const prepares = async (): Promise<{ id: string; account: string; wallet: string | null; live: boolean }[]> => {
    const rows: { id: string; account: string; wallet: string | null; open: boolean }[] = await owner.query(
      `SELECT "id", "wallet_account_id" AS "account", "encrypted_secret_id" AS "wallet", "submitted_at" IS NULL AS "open"
       FROM "bitcoin_prepared_payment" ORDER BY "created_at"`,
    );
    const sends = new BitcoinSendStore(api);
    return Promise.all(
      rows.map(async ({ open, ...row }) => ({
        ...row,
        live:
          open && (await sends.underReadSnapshot(REGTEST, (tx) => tx.readPrepared(row.id, row.account)))?.live === true,
      })),
    );
  };

  /** The accounts of the signed spends (`btc_address_owner`), by address. */
  const owners = async (): Promise<Map<string, string>> =>
    new Map(
      (await owner.query(`SELECT "address", "wallet_account_id" AS "account" FROM "btc_address_owner"`)).map(
        (row: { address: string; account: string }) => [row.address, row.account],
      ),
    );

  /** Whether the account may spend from the address, and whether the other one may. */
  const spenders = async (address: string): Promise<string[]> => {
    const sends = new BitcoinSendStore(api);
    const foreign = await Promise.all(
      [ACCOUNT, OTHER].map((account) => sends.foreignAddresses(REGTEST, account, [address])),
    );
    return [ACCOUNT, OTHER].filter((_account, index) => foreign[index].length === 0);
  };

  /** Whether a statement of any session waits for a lock. */
  const waiting = async (): Promise<boolean> => {
    const [{ n }] = await owner.query(
      `SELECT count(*)::int AS "n" FROM pg_stat_activity
       WHERE "datname" = current_database() AND cardinality(pg_blocking_pids("pid")) > 0`,
    );
    return n > 0;
  };

  /** Signs a prepared payment of the device account as the device does. */
  function signed(prepared: { psbt: string; inputs: { address: string }[] }): string {
    const keys = new Map(
      [0, 1].flatMap((chain) =>
        Array.from({ length: 5 }, (_v, index): [string, Uint8Array] => [
          deviceAddress(chain, index),
          deviceKey(chain, index).privateKey,
        ]),
      ),
    );
    const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    prepared.inputs.forEach((input, index) => tx.signIdx(keys.get(input.address) as Uint8Array, index));
    tx.finalize();
    return Buffer.from(tx.extract()).toString('hex');
  }

  describe('the proof of the key', () => {
    it('derives the addresses of Bitcoin Core and binds with a signature Bitcoin Core made', async () => {
      const wallet = await watch();
      expect(wallet.descriptor).toBe(`${CORE.descriptor}#${CORE.checksum}`);
      for (const chain of [0, 1]) {
        const derived = wallet.addresses.filter((row) => row.chain === chain && (row.index as number) < 3);
        expect(derived.map((row) => row.address)).toEqual(CORE.addresses[chain]);
      }
      expect(wallet).toMatchObject({ device: { bound: false }, watchOnly: true, readOnlyReason: 'WatchOnly' });
      const { challengeId } = await service.deviceChallenge(ACCOUNT, wallet.id);
      await owner.query(`UPDATE "key_proof_challenge" SET "nonce" = $1`, [CORE.nonce]);
      const bound = await service.bindDevice(ACCOUNT, wallet.id, { challengeId, signature: CORE.signature });
      expect(bound).toMatchObject({
        id: wallet.id,
        device: { bound: true },
        watchOnly: false,
        spendableScriptTypes: ['wpkh'],
        readOnlyReason: null,
      });
      expect(await listed(wallet.id)).toEqual(bound);
      expect(await owner.query(`SELECT * FROM "key_proof_challenge"`)).toEqual([]);
    });

    it('challenges with the checksum and a fresh nonce, for the lifetime of the deployment', async () => {
      const { id } = await watch();
      const first = await service.deviceChallenge(ACCOUNT, id);
      const second = await wallets({ seconds: 120 }).deviceChallenge(ACCOUNT, id);
      for (const challenge of [first, second]) {
        expect(challenge.message).toMatch(/^DFX Web Wallet key proof kuj0z8zn [0-9a-f]{32}$/);
      }
      expect(second.message).not.toBe(first.message);
      const rows = await owner.query(
        `SELECT "id", extract(epoch FROM "expires_at" - "created_at")::int AS "seconds", "expires_at" AS "expiresAt"
         FROM "key_proof_challenge" ORDER BY "created_at"`,
      );
      expect(rows.map((row: { id: string; seconds: number }) => [row.id, row.seconds])).toEqual([
        [first.challengeId, 300],
        [second.challengeId, 120],
      ]);
      expect(rows[0].expiresAt.toISOString()).toBe(first.expiresAt);
    });

    it('refuses the sixth open challenge of the account, over all of its wallets, until one expires', async () => {
      const { id } = await watch();
      const second = await watch(
        ACCOUNT,
        `wpkh([${fingerprint()}/84h/1h/1h]${accountKey('t', "m/84'/1'/1'").publicExtendedKey}/<0;1>/*)`,
      );
      for (let n = 0; n < MAX_OPEN_PROOF_CHALLENGES; n++) {
        await service.deviceChallenge(ACCOUNT, n % 2 === 0 ? id : second.id);
      }
      const refused = await service.deviceChallenge(ACCOUNT, id).catch((error) => error);
      expect([refused.getStatus(), refused.getResponse().code]).toEqual([429, 'ProofRateLimited']);
      expect(refused.getResponse().retryAfter).toBeGreaterThan(0);
      expect(refused.getResponse().retryAfter).toBeLessThanOrEqual(300);
      // Another account has its own five, and an expired one makes room.
      const other = await watch(OTHER);
      await service.deviceChallenge(OTHER, other.id);
      await owner.query(
        `UPDATE "key_proof_challenge" SET "expires_at" = now() - interval '1 second'
         WHERE "id" = (SELECT "id" FROM "key_proof_challenge" WHERE "wallet_account_id" = $1 LIMIT 1)`,
        [ACCOUNT],
      );
      await service.deviceChallenge(ACCOUNT, id);
      expect(await failure(service.deviceChallenge(ACCOUNT, id))).toBe('429 ProofRateLimited');
    });

    it('opens no sixth challenge for parallel requests', async () => {
      const { id } = await watch();
      const answers = await Promise.allSettled(Array.from({ length: 8 }, () => service.deviceChallenge(ACCOUNT, id)));
      expect(answers.filter((answer) => answer.status === 'fulfilled')).toHaveLength(MAX_OPEN_PROOF_CHALLENGES);
    });

    it('refuses a wrong signature and keeps the challenge for the right one', async () => {
      const { id } = await watch();
      const { challengeId, message } = await service.deviceChallenge(ACCOUNT, id);
      const bad = [
        signMessage(deviceKey(0, 1).privateKey, message),
        signMessage(deviceKey(0, 0).privateKey, `${message} `),
        'not a signature',
      ];
      for (const signature of bad) {
        expect(await failure(service.bindDevice(ACCOUNT, id, { challengeId, signature }))).toBe('400 ProofInvalid');
      }
      expect((await listed(id)).device).toEqual({ bound: false });
      expect(await owners()).toEqual(new Map());
      const signature = signMessage(deviceKey(0, 0).privateKey, message);
      const bound = await service.bindDevice(ACCOUNT, id, { challengeId: challengeId.toUpperCase(), signature });
      expect(bound.device).toEqual({ bound: true });
      // Used up.
      expect(await failure(service.bindDevice(ACCOUNT, id, { challengeId, signature }))).toBe('400 ProofInvalid');
    });

    it('refuses an expired challenge and one of another account, registration or none', async () => {
      const { id } = await watch();
      const other = await watch(OTHER);
      const second = await watch(
        ACCOUNT,
        `wpkh([${fingerprint()}/84h/1h/1h]${accountKey('t', "m/84'/1'/1'").publicExtendedKey}/<0;1>/*)`,
      );
      const expired = await proof(ACCOUNT, id);
      await owner.query(`UPDATE "key_proof_challenge" SET "expires_at" = now() - interval '1 second'`);
      expect(await failure(service.bindDevice(ACCOUNT, id, expired))).toBe('400 ProofInvalid');
      expect(await failure(service.bindDevice(ACCOUNT, id, await proof(OTHER, other.id)))).toBe('400 ProofInvalid');
      expect(await failure(service.bindDevice(ACCOUNT, id, await proof(ACCOUNT, second.id)))).toBe('400 ProofInvalid');
      const { signature } = await proof(ACCOUNT, id);
      for (const challengeId of ['', 'nope', randomUUID()]) {
        expect(await failure(service.bindDevice(ACCOUNT, id, { challengeId, signature }))).toBe('400 ProofInvalid');
      }
      expect(await owner.query(`SELECT * FROM "account_wallet_binding"`)).toEqual([]);
    });

    it('takes a challenge for its wallet alone, and removes it with the wallet', async () => {
      const path = "m/84'/1'/1'";
      const first = await watch();
      const second = await watch(
        ACCOUNT,
        `wpkh([${fingerprint()}/84h/1h/1h]${accountKey('t', path).publicExtendedKey}/<0;1>/*)`,
      );
      const { challengeId, message } = await service.deviceChallenge(ACCOUNT, first.id);
      // Signed by the key of the other wallet, over the message a challenge of that wallet with this nonce would have.
      const nonce = message.split(' ').pop() as string;
      const signature = signMessage(
        accountKey('t', path).deriveChild(0).deriveChild(0).privateKey as Uint8Array,
        keyProofMessage(second.descriptor as string, nonce),
      );
      expect(await failure(service.bindDevice(ACCOUNT, second.id, { challengeId, signature }))).toBe(
        '400 ProofInvalid',
      );
      const secondRow = (await store.xpubWallet(ACCOUNT, second.id))!;
      expect(await store.bindDevice(ACCOUNT, secondRow, challengeId)).toBe('challenge-invalid');
      const kept = await service.deviceChallenge(ACCOUNT, second.id);
      const body = { challengeId, signature: signMessage(deviceKey(0, 0).privateKey, message) };
      await service.remove(ACCOUNT, first.id);
      expect(await owner.query(`SELECT "id", "wallet_id" AS "wallet" FROM "key_proof_challenge"`)).toEqual([
        { id: kept.challengeId, wallet: second.id },
      ]);
      // The same account registers the same key again: a new wallet, which needs a challenge of its own.
      const again = await watch();
      expect(again.id).not.toBe(first.id);
      expect(await failure(service.bindDevice(ACCOUNT, again.id, body))).toBe('400 ProofInvalid');
      expect(await owner.query(`SELECT * FROM "account_wallet_binding"`)).toEqual([]);
      expect((await bind(ACCOUNT, again.id)).device).toEqual({ bound: true });
    });

    it('stores no challenge for a wallet that was deleted meanwhile, or of another account', async () => {
      const { id } = await watch();
      expect(await store.createProofChallenge(OTHER, id, 300)).toBe('not-found');
      const create = store.createProofChallenge.bind(store);
      const between = jest.spyOn(store, 'createProofChallenge').mockImplementationOnce(async (...args) => {
        await service.remove(ACCOUNT, id);
        return create(...args);
      });
      expect(await failure(service.deviceChallenge(ACCOUNT, id))).toBe('404 WalletNotFound');
      between.mockRestore();
      expect(await owner.query(`SELECT * FROM "key_proof_challenge"`)).toEqual([]);
    });

    it('changes nothing when the challenge or the wallet went between the check and the binding', async () => {
      const wallet = await watch();
      const row = (await store.xpubWallet(ACCOUNT, wallet.id)) as NonNullable<
        Awaited<ReturnType<typeof store.xpubWallet>>
      >;
      expect(await store.bindDevice(ACCOUNT, row, randomUUID())).toBe('challenge-invalid');
      expect(await store.bindDevice(OTHER, row, randomUUID())).toBe('not-found');
      expect(await owner.query(`SELECT * FROM "account_wallet_binding"`)).toEqual([]);
      const body = await proof(ACCOUNT, wallet.id);
      const binding = jest.spyOn(store, 'bindDevice');
      binding.mockResolvedValueOnce('challenge-invalid').mockResolvedValueOnce('not-found');
      expect(await failure(service.bindDevice(ACCOUNT, wallet.id, body))).toBe('400 ProofInvalid');
      expect(await failure(service.bindDevice(ACCOUNT, wallet.id, body))).toBe('404 WalletNotFound');
      binding.mockRestore();
      expect((await service.bindDevice(ACCOUNT, wallet.id, body)).device).toEqual({ bound: true });
    });

    it('stays bound when the same account proves the key again', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0));
      await send.prepare(ACCOUNT, REGTEST, pay(id));
      expect((await bind(ACCOUNT, id)).device).toEqual({ bound: true });
      expect((await prepares()).map((row) => row.live)).toEqual([true]);
    });

    it('is only for a wpkh account key with its origin, of a wallet the account holds', async () => {
      const key = (path: string) => accountKey('t', path).publicExtendedKey;
      const others = [
        await watch(ACCOUNT, `tr([${fingerprint()}/86h/1h/0h]${key("m/86'/1'/0'")}/<0;1>/*)`),
        (await service.createXpubWallet(ACCOUNT, { blockchain: REGTEST, extendedKey: key("m/84'/1'/3'") })).wallet,
        await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [p2wpkh(30, REGTEST_PARAMS)] }),
        await service.createPrivateKeyWallet(ACCOUNT, {
          id: uuid('d', 1),
          payload: payload({ ciphertext: b64(40, 1) }),
          slots: [slot({ id: uuid('e', 1) })],
          blockchain: REGTEST,
          publicKey: COMPRESSED_G,
        }),
      ];
      const seed = uuid('d', 2);
      await new EncryptedSecretStore(api).create(
        ACCOUNT,
        'imported-seed',
        seed,
        parsePayload(payload({ ciphertext: b64(40, 2) })),
        parseSlots([slot({ id: uuid('e', 2) })]),
        5,
      );
      for (const id of [PASSKEY_WALLET_ID, seed, ...others.map((wallet) => wallet.id)]) {
        expect(await failure(service.deviceChallenge(ACCOUNT, id))).toBe('409 WalletNotDeviceAccount');
        expect(await failure(service.bindDevice(ACCOUNT, id, { challengeId: 'x', signature: 'x' }))).toBe(
          '409 WalletNotDeviceAccount',
        );
      }
      for (const wallet of others) {
        expect(await listed(wallet.id)).not.toHaveProperty('device');
      }
      const foreign = await watch(OTHER);
      for (const id of [foreign.id, randomUUID(), 'nope']) {
        expect(await failure(service.deviceChallenge(ACCOUNT, id))).toBe('404 WalletNotFound');
      }
    });

    it('is refused while the family or the network of the wallet is off, which hides the wallet’s device state', async () => {
      const { id } = await device();
      expect(await failure(wallets({ families: allFamiliesOff() }).deviceChallenge(ACCOUNT, id))).toBe(
        '403 WalletFamilyDisabled',
      );
      const off = wallets({ networks: networksWith({ BitcoinRegtest: false } as never) as never });
      expect(await failure(off.deviceChallenge(ACCOUNT, id))).toBe('403 WalletNetworkDisabled');
      const hidden = (await off.list(ACCOUNT)).items[1];
      expect(hidden).toMatchObject({
        id,
        addresses: [],
        receive: null,
        receiveMissing: 'sync-error',
        syncState: 'none',
        spendableScriptTypes: [],
        readOnlyReason: null,
      });
      expect(hidden).not.toHaveProperty('device');
    });

    // A password account differs only in how its own seed is unlocked; the proof signs with the device.
    it.each(['prf', 'password'])(
      'binds, pays and removes alike for an account with seedProtection %s',
      async (kind) => {
        await owner.query(`UPDATE "wallet_account" SET "seed_protection" = $1`, [kind]);
        const { id } = await device();
        await fund(deviceAddress(0, 0));
        const prepared = await send.prepare(ACCOUNT, REGTEST, pay(id));
        expect(prepared.inputs.map((input) => input.address)).toEqual([deviceAddress(0, 0)]);
        await service.remove(ACCOUNT, id);
        const late = { prepareId: prepared.prepareId, transactionHex: signed(prepared) };
        expect(await failure(send.submit(ACCOUNT, REGTEST, late))).toBe('410 PrepareExpired');
        expect((await service.list(ACCOUNT)).items.map((item) => item.id)).toEqual([PASSKEY_WALLET_ID]);
      },
    );
  });

  describe('the ownership of the addresses', () => {
    const change = p2wpkh(40, REGTEST_PARAMS);

    it('goes to the account of the proof, whatever another account asked for, registered or submitted before', async () => {
      const [first, second, third] = [0, 1, 2].map((index) => deviceAddress(0, index));
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [first], 1_000);
      const registered = await watch(OTHER);
      await owner.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
        [REGTEST, second, OTHER],
      );
      await syncPass();
      await fund(first);
      // Before the proof the other account prepares from an address it asked for.
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [change], 1_000);
      await syncPass();
      await send.prepare(OTHER, REGTEST, fromAddress(first, change));

      const { id } = await device();
      for (const address of [first, second, third]) {
        expect(await spenders(address)).toEqual([ACCOUNT]);
      }
      // What the other account had prepared is live no more, and it prepares no more from the addresses, synced or not.
      expect((await prepares()).map((row) => [row.account, row.live])).toEqual([[OTHER, false]]);
      for (const address of [first, second]) {
        expect(await failure(send.prepare(OTHER, REGTEST, fromAddress(address, change)))).toBe(
          '409 AccountSyncPending',
        );
      }
      // It still sees them.
      const watching = await listed(registered.id, OTHER);
      expect(watching).toMatchObject({ device: { bound: false }, watchOnly: true, syncState: 'synced' });
      expect(watching.addresses[0]).toMatchObject({ address: first, used: true });
      await settle();
      await releases();
      await expect(send.prepare(ACCOUNT, REGTEST, pay(id))).resolves.toMatchObject({ amount: 40_000 });
    });

    it('covers an address derived later, also one another account owns by then', async () => {
      const { id } = await device();
      const later = deviceAddress(0, XPUB_GAP_LIMIT + 3);
      await owner.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
        [REGTEST, later, OTHER],
      );
      await transaction(deviceAddress(0, 5), 'a5'.repeat(32));
      expect(await spenders(later)).toEqual([OTHER]);
      expect((await listed(id)).addresses.filter((row) => row.chain === 0)).toHaveLength(6 + XPUB_GAP_LIMIT);
      expect(await spenders(later)).toEqual([ACCOUNT]);
    });

    it('ends what a former owner or the account of a descriptor prepared, and no other payment', async () => {
      const [owned, derived, elsewhere] = [deviceAddress(0, 0), deviceAddress(0, 1), p2wpkh(41, REGTEST_PARAMS)];
      const third = '00000000-0000-4000-8000-0000000000d3';
      await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [third]);
      await owner.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
        [REGTEST, owned, OTHER],
      );
      const [{ id: descriptorId }] = await owner.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
         VALUES ($1, $2, $3, $4) RETURNING "id"`,
        [REGTEST, third, CORE.descriptor, CORE_KEY],
      );
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
         VALUES ($1, $2, $3, 0, 1)`,
        [REGTEST, derived, descriptorId],
      );
      for (const [account, address] of [
        [OTHER, owned],
        [third, derived],
        [OTHER, elsewhere],
        [third, elsewhere],
      ]) {
        await owner.query(
          `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
             "amount", "fee", "fee_rate", "expires_at")
           VALUES ($1, $2, $3, 'x', $4, '[]', 1, 1, 1, now() + interval '5 minutes')`,
          [account, REGTEST, randomUUID().replace(/-/g, '').repeat(2), JSON.stringify([{ address }])],
        );
      }
      const { id } = await watch();
      await bind(ACCOUNT, id);
      expect((await prepares()).map((row) => [row.account, row.live])).toEqual([
        [OTHER, false],
        [third, false],
        [OTHER, true],
        [third, true],
      ]);
      await releases();
      const open = await owner.query(
        `SELECT "inputs"->0->>'address' AS "address" FROM "bitcoin_prepared_payment" WHERE "expires_at" > now()`,
      );
      expect(open).toEqual([{ address: elsewhere }, { address: elsewhere }]);
    });

    it('ends a payment another account prepared from an address the wallet gains only later', async () => {
      const { id } = await device();
      const later = deviceAddress(0, XPUB_GAP_LIMIT + 2);
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [later], 1_000);
      const sends = new BitcoinSendStore(api);
      const { id: prepareId } = await sends.underSpendLock(REGTEST, OTHER, (tx) =>
        tx.insertPrepared({
          walletAccountId: OTHER,
          blockchain: REGTEST,
          txid: 'aa'.repeat(32),
          psbt: 'cHNidP8B',
          inputs: [{ txid: 'bb'.repeat(32), vout: 0, value: 1000, address: later }],
          outputs: [],
          amount: 500,
          fee: 500,
          feeRate: 2,
        } as NewPrepared),
      );
      expect((await sends.findPrepared(prepareId, OTHER, REGTEST))?.live).toBe(true);
      await transaction(deviceAddress(0, 5), 'a5'.repeat(32));
      expect((await listed(id)).addresses.some((row) => row.address === later)).toBe(true);
      expect((await sends.findPrepared(prepareId, OTHER, REGTEST))?.live).toBe(false);
      expect(await prepares()).toMatchObject([{ account: OTHER, live: false }]);
    });

    it('adds an address to a bound wallet while a payment holds the spend lock', async () => {
      const { id } = await device();
      await new BitcoinSendStore(api).underSpendLock(REGTEST, null, async () => {
        await transaction(deviceAddress(0, 5), 'a5'.repeat(32));
        expect((await listed(id)).addresses).toHaveLength(2 * XPUB_GAP_LIMIT + 6);
      });
    });

    it('covers an address another wallet of the account holds, which comes to this one with its removal', async () => {
      const held = await service.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [deviceAddress(0, 3)],
      });
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [deviceAddress(0, 3)], 1_000);
      const { id } = await device();
      expect(await spenders(deviceAddress(0, 3))).toEqual([ACCOUNT]);
      // The address is asked for once more to give it its key, not again on every list.
      const requested = () => owner.query(`SELECT max("last_requested_at") AS "at" FROM "btc_address_request"`);
      const before = await requested();
      expect((await listed(id)).addresses).toHaveLength(2 * XPUB_GAP_LIMIT - 1);
      expect(await requested()).toEqual(before);
      await service.remove(ACCOUNT, held.id);
      expect((await listed(id)).addresses).toHaveLength(2 * XPUB_GAP_LIMIT);
    });

    it('stores the addresses of a top-up with one statement', async () => {
      const { id } = await watch();
      await owner.query(`DELETE FROM "account_wallet_address" WHERE "wallet_id" = $1`, [id]);
      const queries: string[] = [];
      const runner = {
        query: (sql: string, params?: unknown[]) => {
          queries.push(sql);
          return owner.query(sql, params);
        },
      };
      expect(await topUpXpubWallet(runner as never, ACCOUNT, id, 1_000)).toBe(2 * XPUB_GAP_LIMIT);
      expect(queries.filter((sql) => sql.includes('INSERT INTO "account_wallet_address"'))).toHaveLength(1);
      // Each with its public key.
      const rows: { chain: 0 | 1; index: number; key: string }[] = await owner.query(
        `SELECT "chain", "derivation_index" AS "index", "public_key" AS "key" FROM "account_wallet_address"`,
      );
      expect(rows.map((row) => row.key)).toEqual(
        rows.map((row) => Buffer.from(deviceKey(row.chain, row.index).publicKey).toString('hex')),
      );
      const addresses = (await listed(id)).addresses;
      expect(addresses.map((row) => row.address)).toEqual(
        [0, 1].flatMap((chain) => Array.from({ length: XPUB_GAP_LIMIT }, (_v, index) => deviceAddress(chain, index))),
      );
    });

    it('is checked where a payment is stored, so no other route prepares from a bound address', async () => {
      await device();
      const payment = (account: string): NewPrepared =>
        ({
          walletAccountId: account,
          blockchain: REGTEST,
          txid: 'aa'.repeat(32),
          psbt: 'cHNidP8B',
          inputs: [{ txid: 'bb'.repeat(32), vout: 0, value: 1000, address: deviceAddress(0, 0) }],
          outputs: [],
          amount: 500,
          fee: 500,
          feeRate: 2,
        }) as NewPrepared;
      const sends = new BitcoinSendStore(api);
      expect(await failure(sends.underSpendLock(REGTEST, OTHER, (tx) => tx.insertPrepared(payment(OTHER))))).toBe(
        '409 AccountSyncPending',
      );
      await sends.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(payment(ACCOUNT)));
      expect((await prepares()).map((row) => row.account)).toEqual([ACCOUNT]);
    });

    it('leaves the addresses of a bound wallet out of the cap of requested addresses', async () => {
      const { id } = await device();
      await transaction(deviceAddress(1, 19), 'b9'.repeat(32));
      expect(await store.topUpXpubWallets(ACCOUNT, 1)).toEqual(new Set());
      expect((await listed(id)).addresses).toHaveLength(3 * XPUB_GAP_LIMIT);
      // They leave its whole cap to other addresses.
      expect(await new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, [change], 1)).toEqual(new Set([change]));
      const elsewhere = await watch(OTHER);
      await syncPass();
      await owner.query(`UPDATE "btc_address_transaction" SET "txid" = $1 WHERE "address" = $2`, [
        'c9'.repeat(32),
        deviceAddress(1, 19),
      ]);
      expect(await topUpXpubWallet(owner.manager, OTHER, elsewhere.id, 1)).toBe('too-many-addresses');
    });
  });

  describe('the move to another account', () => {
    it('ends the binding, the ownership and the payments of the earlier account, which keeps watching', async () => {
      const earlier = await device();
      await fund(deviceAddress(0, 0));
      const prepared = await send.prepare(ACCOUNT, REGTEST, pay(earlier.id));
      const next = await device(OTHER);
      expect(next.device).toEqual({ bound: true });
      expect(await listed(earlier.id)).toMatchObject({
        device: { bound: false },
        watchOnly: true,
        syncState: 'synced',
      });
      expect(await spenders(deviceAddress(0, 0))).toEqual([OTHER]);
      expect(
        await failure(
          send.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signed(prepared) }),
        ),
      ).toBe('410 PrepareExpired');
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(earlier.id)))).toBe('409 ProofRequired');
      await settle();
      await releases();
      // Ended for good, at the moment of its end and without a reason: nothing of it is a cause the account may learn.
      expect(
        await owner.query(
          `SELECT "end_reason" AS "reason", "expires_at" <= now() AS "ended" FROM "bitcoin_prepared_payment"`,
        ),
      ).toEqual([{ reason: null, ended: true }]);
      const refused = await send.check(ACCOUNT, REGTEST, prepared.prepareId).catch((error) => error.getResponse());
      expect(refused).toMatchObject({ statusCode: 410, code: 'PrepareExpired' });
      expect(refused).not.toHaveProperty('reason');
      await expect(send.prepare(OTHER, REGTEST, pay(next.id))).resolves.toMatchObject({ amount: 40_000 });
      // The earlier account may remove its wallet; nothing of the new one goes.
      await service.remove(ACCOUNT, earlier.id);
      expect((await listed(next.id, OTHER)).device).toEqual({ bound: true });
      expect(await spenders(deviceAddress(0, 0))).toEqual([OTHER]);
    });

    it('takes along the addresses only the earlier account had derived', async () => {
      const earlier = await device();
      await transaction(deviceAddress(0, 5), 'a5'.repeat(32));
      await listed(earlier.id);
      const far = deviceAddress(0, 25);
      expect(await spenders(far)).toEqual([ACCOUNT]);
      const { id } = await watch(OTHER);
      await bind(OTHER, id);
      expect(await spenders(far)).toEqual([OTHER]);
    });

    it('comes back with a proof of the earlier account, without the payments it had prepared', async () => {
      const mine = await device();
      await fund(deviceAddress(0, 0));
      await send.prepare(ACCOUNT, REGTEST, pay(mine.id));
      const theirs = await device(OTHER);
      expect((await bind(ACCOUNT, mine.id)).device).toEqual({ bound: true });
      expect((await listed(theirs.id, OTHER)).device).toEqual({ bound: false });
      expect(await owner.query(`SELECT "wallet_id" AS "id" FROM "account_wallet_binding"`)).toEqual([{ id: mine.id }]);
      expect((await prepares()).map((row) => row.live)).toEqual([false]);
    });
  });

  describe('a payment another account prepared by address', () => {
    const THIRD = '00000000-0000-4000-8000-0000000000d3';
    const first = deviceAddress(0, 0);

    beforeEach(() => owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [THIRD]));

    /** The accounts ask for the first address and for a change address; the address then has one coin. */
    const funded = async (...accounts: string[]) => {
      for (const account of accounts) {
        await new ChainStore(api).requestAddresses(REGTEST, account, [first, p2wpkh(40, REGTEST_PARAMS)], 1_000);
      }
      await syncPass();
      await fund(first);
    };
    const prepare = (account: string) => send.prepare(account, REGTEST, fromAddress(first, p2wpkh(40, REGTEST_PARAMS)));

    /** What the confirmation and the submit of the prepared payment answer. */
    const outcome = async (account: string, prepared: { prepareId: string }) => [
      await send.confirmationTarget(account, REGTEST, prepared.prepareId).then(
        () => 'confirmable',
        (error) => failure(Promise.reject(error)),
      ),
      (await prepares()).find((row) => row.id === prepared.prepareId)?.live,
    ];
    const RELEASED = ['410 PrepareExpired', false];

    const bound = async (account: string) => {
      const { id } = await watch(account);
      await bind(account, id);
      return id;
    };

    const ends: [string, (id: string) => Promise<unknown>][] = [
      ['the removal of the device account', (id) => service.remove(ACCOUNT, id)],
      ['a move to the account that prepared it', () => bound(OTHER)],
      ['a move to a third account and its removal there', async () => service.remove(THIRD, await bound(THIRD))],
      [
        'moves there and back, and the removal',
        async (id) => {
          await bound(THIRD);
          await bind(ACCOUNT, id);
          await service.remove(ACCOUNT, id);
        },
      ],
    ];

    it.each(ends)('stays released after %s', async (_name, end) => {
      await funded(OTHER);
      const prepared = await prepare(OTHER);
      expect(await outcome(OTHER, prepared)).toEqual(['confirmable', true]);
      const id = await bound(ACCOUNT);
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
      await end(id);
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
      expect(
        await failure(send.submit(OTHER, REGTEST, { prepareId: prepared.prepareId, transactionHex: signed(prepared) })),
      ).toBe('410 PrepareExpired');
      expect(await owner.query(`SELECT * FROM "btc_outgoing_transaction"`)).toEqual([]);
      // No job ran until now. After it the payment has ended for good, and nothing needs to block it any more.
      await releases();
      expect(await openWork()).toBe(0);
      expect(await ended(prepared.prepareId)).toBe(true);
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
    });

    it('stays released after the removal while what is prepared after it is free, whether the job ran or not', async () => {
      await funded(OTHER);
      const old = { prepareId: await insert(OTHER, first) };
      await service.remove(ACCOUNT, await bound(ACCOUNT));
      expect([await outcome(OTHER, old), await ended(old.prepareId)]).toEqual([RELEASED, false]);
      const later = { prepareId: await insert(OTHER, first) };
      const free = async () => (await prepares()).find((row) => row.id === later.prepareId)?.live;
      expect(await free()).toBe(true);
      // The job fails: the binding is gone, and the work alone still blocks the earlier payment.
      const away = { query: syncDb.query.bind(syncDb), transaction: () => Promise.reject(new Error('away')) };
      await expect(releaseBoundKeys(away as unknown as SyncDatabase, REGTEST)).rejects.toThrow('away');
      expect([await outcome(OTHER, old), await ended(old.prepareId)]).toEqual([RELEASED, false]);
      await releases();
      expect([await outcome(OTHER, old), await ended(old.prepareId)]).toEqual([RELEASED, true]);
      expect([await free(), await openWork()]).toEqual([true, 0]);
    });

    it('is not listed again for a device account whose key moved away, was removed there and came back', async () => {
      const mine = await device(OTHER);
      await fund(first);
      const prepared = await send.prepare(OTHER, REGTEST, pay(mine.id));
      const listedPayments = () => new BitcoinSendStore(api).preparedOfDevice(OTHER, REGTEST, mine.id, 10);
      expect(await listedPayments()).toHaveLength(1);
      await service.remove(ACCOUNT, await bound(ACCOUNT));
      await bind(OTHER, mine.id);
      expect([await outcome(OTHER, prepared), await ended(prepared.prepareId)]).toEqual([RELEASED, false]);
      expect(await listedPayments()).toEqual([]);
      await releases();
      expect(await ended(prepared.prepareId)).toBe(true);
      await settle();
      await expect(send.prepare(OTHER, REGTEST, pay(mine.id))).resolves.toMatchObject({ amount: 40_000 });
      expect(await listedPayments()).toHaveLength(1);
    });

    it('is blocked after the deletion of the whole account that held the key', async () => {
      await funded(OTHER);
      const prepared = await prepare(OTHER);
      await bound(ACCOUNT);
      await owner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [ACCOUNT]);
      expect(await owner.query(`SELECT * FROM "account_wallet_binding"`)).toEqual([]);
      expect([await outcome(OTHER, prepared), await ended(prepared.prepareId)]).toEqual([RELEASED, false]);
      await releases();
      expect([await outcome(OTHER, prepared), await ended(prepared.prepareId)]).toEqual([RELEASED, true]);
    });

    /** A live payment of the account from `address`, stored without the checks of a prepare; answers its id. */
    const insert = async (account: string, address: string) => {
      const [row] = await owner.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at")
         VALUES ($1, $2, $3, 'x', $4, '[]', 1, 1, 1, now() + interval '5 minutes') RETURNING "id"`,
        [account, REGTEST, randomUUID().replace(/-/g, '').repeat(2), JSON.stringify([{ address }])],
      );
      return row.id as string;
    };

    /** Whether the payment ended for good: a binding that only blocks it leaves its lifetime as it is. */
    const ended = async (prepareId: string): Promise<boolean> =>
      (
        await owner.query(`SELECT "expires_at" <= now() AS "ended" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [
          prepareId,
        ])
      )[0].ended;

    /** Every address as one stored before the key had a column, or by an instance of an earlier image: without it. */
    const withoutKeys = async () => {
      await owner.query(
        `UPDATE "btc_watched_address" SET "key_id" = NULL, "rows_synced_at" = NULL, "rows_key_id" = NULL,
           "rows_tx_count" = NULL`,
      );
      await owner.query(`UPDATE "account_wallet_address" SET "public_key" = NULL`);
      for (const table of ['btc_utxo', 'btc_address_transaction']) {
        await owner.query(`UPDATE "${table}" SET "key_id" = NULL`);
      }
    };
    const job = () => fillAddressKeys(owner, BITCOIN_NETWORKS.BitcoinRegtest);

    describe.each(['before the proof', 'after the proof', 'never'])(
      'from an address stored without its key, which the job of the sync service gives it %s',
      (when) => {
        it.each(ends)('stays released after %s', async (_name, end) => {
          await funded(OTHER);
          const { id } = await watch(ACCOUNT);
          await watch(OTHER);
          const prepared = await prepare(OTHER);
          await withoutKeys();
          if (when === 'before the proof') {
            await job();
          }
          expect(await outcome(OTHER, prepared)).toEqual(['confirmable', true]);
          await bind(ACCOUNT, id);
          expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
          await releases();
          expect(await ended(prepared.prepareId)).toBe(true);
          if (when === 'after the proof') {
            await job();
          }
          await end(id);
          await job();
          expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
          expect(await ended(prepared.prepareId)).toBe(true);
        });
      },
    );

    /**
     * The device account is bound, an earlier image stored its address without the key, and a payment of OTHER from it was
     * stored while the proof ran: blocked, but not ended.
     */
    const preparedAfterProof = async () => {
      await funded(OTHER);
      const id = await bound(ACCOUNT);
      await withoutKeys();
      expect(await failure(prepare(OTHER))).toBe('409 AccountSyncPending');
      const prepared = { prepareId: await insert(OTHER, first) };
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
      expect(await ended(prepared.prepareId)).toBe(false);
      return { id, prepared };
    };

    describe.each([
      ['with', job],
      ['without', () => Promise.resolve()],
    ])('prepared after the proof from an address an earlier image stored, %s a run of the job', (_with, run) => {
      it.each(ends)('is released for good by %s', async (_name, end) => {
        const { id, prepared } = await preparedAfterProof();
        await run();
        await end(id);
        expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
        await releases();
        expect(await ended(prepared.prepareId)).toBe(true);
        await job();
        expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
      });
    });

    it('is released where only the wallet of a third account holds the address, without its key', async () => {
      const third = await watch(THIRD);
      await transaction(deviceAddress(0, 5), 'a5'.repeat(32));
      await syncPass();
      await listed(third.id, THIRD);
      const far = deviceAddress(0, XPUB_GAP_LIMIT + 5);
      const { id } = await watch(ACCOUNT);
      await owner.query(`DELETE FROM "account_wallet_address" WHERE "wallet_id" = $1 AND "address" = $2`, [id, far]);
      await withoutKeys();
      const theirs = await insert(OTHER, far);
      const wallet = (await store.xpubWallet(ACCOUNT, id))!;
      const { challengeId } = await proof(ACCOUNT, id);
      // The store alone, and the job: a later list tops the wallet up, which gives the address its key as well.
      expect(await store.bindDevice(ACCOUNT, wallet, challengeId)).toBe(true);
      await releases();
      expect(await ended(theirs)).toBe(true);
    });

    it('is released where another wallet of the account holds the address, without its key', async () => {
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [first] });
      await funded(OTHER);
      const { id } = await watch(ACCOUNT);
      await withoutKeys();
      const prepared = await prepare(OTHER);
      await bind(ACCOUNT, id);
      await releases();
      expect(await ended(prepared.prepareId)).toBe(true);
      await service.remove(ACCOUNT, id);
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
    });

    /** Runs `act` while the job has written the key of the first address and not committed yet. */
    const whileJobWrites = async (act: () => Promise<unknown>) => {
      const writing = owner.createQueryRunner();
      await writing.startTransaction();
      let done = false;
      let acting: Promise<unknown> = Promise.resolve();
      try {
        await writing.query(`UPDATE "btc_watched_address" SET "key_id" = $1 WHERE "address" = $2`, [
          walletDescriptor.accountKeyId('wpkh', CORE_KEY),
          first,
        ]);
        acting = act().finally(() => (done = true));
        acting.catch(() => undefined);
        await pollUntil(async () => done || (await waiting()));
      } finally {
        await writing.commitTransaction();
        await writing.release();
      }
      await acting;
    };

    it('is released by a proof while the job writes the key of its address', async () => {
      await funded(OTHER);
      const { id } = await watch(ACCOUNT);
      const prepared = await prepare(OTHER);
      await withoutKeys();
      await whileJobWrites(() => bind(ACCOUNT, id));
      await releases();
      expect(await ended(prepared.prepareId)).toBe(true);
      await service.remove(ACCOUNT, id);
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
    });

    it.each(ends)('is released while the job writes the key of its address by %s', async (_name, end) => {
      const { id, prepared } = await preparedAfterProof();
      await whileJobWrites(() => end(id));
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
      await releases();
      expect(await ended(prepared.prepareId)).toBe(true);
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
    });

    it('takes its coins from nobody else, and ends with the job the removal leaves work for', async () => {
      await funded(OTHER, THIRD);
      const prepared = await prepare(OTHER);
      // A prepared payment reserves nothing against another account: neither the removal nor the job has to free a coin.
      await expect(prepare(THIRD)).resolves.toMatchObject({ amount: 40_000 });
      const id = await bound(ACCOUNT);
      expect(await openWork()).toBe(1);
      await service.remove(ACCOUNT, id);
      expect(await openWork()).toBe(2);
      const later = await prepare(THIRD);
      expect(later).toMatchObject({ amount: 40_000 });
      expect([await outcome(OTHER, prepared), await ended(prepared.prepareId)]).toEqual([RELEASED, false]);
      expect([await releases(), await openWork()]).toEqual([1, 0]);
      expect(await ended(prepared.prepareId)).toBe(true);
      // What was prepared after the removal stays.
      expect(await outcome(THIRD, later)).toEqual(['confirmable', true]);
    });

    it('is released when the holder prepared by address and the key moved away', async () => {
      const { id } = await device();
      await funded(ACCOUNT);
      const prepared = await prepare(ACCOUNT);
      await bound(OTHER);
      await bind(ACCOUNT, id);
      expect(await outcome(ACCOUNT, prepared)).toEqual(RELEASED);
    });

    it('answers 410 without a reason by its id alone, as its check does, before and after the job ran', async () => {
      await funded(OTHER);
      const prepared = await prepare(OTHER);
      const id = await bound(ACCOUNT);
      const refusal = async (request: Promise<unknown>) => {
        const error = await request.then(
          () => undefined,
          (refused) => refused,
        );
        const { code, reason } = error.getResponse();
        return [error.getStatus(), code, reason];
      };
      const answers = async () => {
        const [row] = await owner.query(`SELECT "end_reason" AS "reason" FROM "bitcoin_prepared_payment"`);
        return [
          await refusal(send.submit(OTHER, REGTEST, { prepareId: prepared.prepareId })),
          await refusal(send.check(OTHER, REGTEST, prepared.prepareId)),
          row.reason,
        ];
      };
      const BLOCKED = [[410, 'PrepareExpired', undefined], [410, 'PrepareExpired', undefined], null];
      expect(await answers()).toEqual(BLOCKED);
      await service.remove(ACCOUNT, id);
      expect(await answers()).toEqual(BLOCKED);
      await releases();
      expect(await ended(prepared.prepareId)).toBe(true);
      expect(await answers()).toEqual(BLOCKED);
    });

    // Every transaction locks the payments it ends in the order of their ids, over all of its statements: two that end the
    // same ones at once wait for each other, never in a circle (40P01).
    describe('ended by two transactions at once', () => {
      const LOW = '00000000-0000-4000-8000-000000000001';
      const HIGH = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
      const TXID = 'ab'.repeat(32);
      const second = p2wpkh(41, REGTEST_PARAMS);

      /** A live payment of OTHER from `address` with this id. */
      const stored = async (id: string, address: string, of: { replaces?: string; parent?: string } = {}) =>
        owner.query(
          `UPDATE "bitcoin_prepared_payment" SET "id" = $1, "replaces_txid" = $2,
             "replacement_kind" = CASE WHEN $2::text IS NOT NULL THEN 'speedUp' END, "parent_txid" = $3 WHERE "id" = $4`,
          [id, of.replaces ?? null, of.parent ?? null, await insert(OTHER, address)],
        );
      const reasons = async () =>
        owner.query(
          `SELECT "id", "end_reason" AS "reason", "expires_at" <= now() AS "ended" FROM "bitcoin_prepared_payment"
           ORDER BY "id"`,
        );

      it.each<[string, { replaces?: string; parent?: string }, (tx: SpendTransaction) => Promise<unknown>]>([
        ['speed-up', { replaces: TXID }, (tx) => tx.endPreparedReplacements(TXID, OTHER)],
        ['child', { parent: TXID }, (tx) => tx.endPreparedChildren(TXID, OTHER)],
      ])('a new %s and the job after a removal', async (_name, of, endEarlier) => {
        await stored(LOW, first);
        await stored(HIGH, first, of);
        await service.remove(ACCOUNT, await bound(ACCOUNT));
        let releasing: Promise<unknown> = Promise.resolve();
        // The two statements of the route, with the job between them.
        const preparing = new BitcoinSendStore(api).underSpendLock(REGTEST, OTHER, async (tx) => {
          await endEarlier(tx);
          releasing = releases();
          releasing.catch(() => undefined);
          await pollUntil(waiting);
          await tx.releaseReplacedPrepares(OTHER, [first]);
        });
        const outcomes = [await preparing.catch(String), await releasing.catch(String)];
        expect(outcomes).toEqual([undefined, 1]);
        expect(await reasons()).toEqual([LOW, HIGH].map((id) => ({ id, reason: 'superseded', ended: true })));
        expect(await openWork()).toBe(0);
      });

      it.each<[string, () => Promise<() => Promise<unknown>>]>([
        [
          'the candidates of an extended key, over all of its keys',
          async () => {
            const other = randomUUID();
            const [{ id }] = await owner.query(
              `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
               VALUES ($1, 'xpub', $2, 'x', 'x') RETURNING "id"`,
              [ACCOUNT, REGTEST],
            );
            await owner.query(
              `INSERT INTO "account_wallet_binding" ("wallet_id", "wallet_account_id", "blockchain", "key_id")
               VALUES ($1, $2, $3, $4)`,
              [id, ACCOUNT, REGTEST, other],
            );
            const keys = [
              { keyId: walletDescriptor.accountKeyId('wpkh', CORE_KEY), addresses: [first] },
              { keyId: other, addresses: [second] },
            ];
            return () => store.candidateStates(THIRD, REGTEST, [[first], [second]], 1_000, keys);
          },
        ],
        [
          'the job, over all batches of addresses',
          async () => {
            const key = { blockchain: REGTEST, keyId: walletDescriptor.accountKeyId('wpkh', CORE_KEY) };
            const more = Array.from({ length: RELEASE_BATCH }, (_v, index) => `bcrt1qmore${index}`);
            return () => syncDb.transaction((tx) => endForeignPrepares(tx, key, [first, ...more, second]));
          },
        ],
      ])('locks by id for %s', async (_name, prepared) => {
        await bound(ACCOUNT);
        const end = await prepared();
        // The payment of the first key, or batch, has the higher id.
        await stored(HIGH, first);
        await stored(LOW, second);
        const other = owner.createQueryRunner();
        await other.startTransaction();
        let ending: Promise<unknown> = Promise.resolve();
        try {
          const lock = (id: string) =>
            other.query(`SELECT 1 FROM "bitcoin_prepared_payment" WHERE "id" = $1 FOR UPDATE NOWAIT`, [id]);
          await lock(LOW);
          ending = end();
          ending.catch(() => undefined);
          await pollUntil(waiting);
          // It waits for the lower id and holds no higher one.
          await lock(HIGH);
        } finally {
          await other.rollbackTransaction();
          await other.release();
          await ending;
        }
        expect(await reasons()).toEqual([LOW, HIGH].map((id) => ({ id, reason: null, ended: true })));
      });
    });

    const openWork = async (): Promise<number> =>
      (await owner.query(`SELECT count(*)::int AS "n" FROM "key_release_work"`))[0].n;

    it('is blocked by the answer of the proof, and ends for good with the job the proof leaves work for', async () => {
      await funded(ACCOUNT, OTHER);
      const prepared = await prepare(OTHER);
      const { id } = await watch(ACCOUNT);
      const statements: string[] = [];
      const create = api.createQueryRunner.bind(api);
      const runners = jest.spyOn(api, 'createQueryRunner').mockImplementation((...mode) => {
        const runner = create(...mode);
        const query = runner.query.bind(runner);
        runner.query = (sql: string, ...rest: never[]) => {
          statements.push(sql);
          return query(sql, ...rest);
        };
        return runner;
      });
      const body = await proof(ACCOUNT, id);
      statements.length = 0;
      expect((await service.bindDevice(ACCOUNT, id, body)).device).toEqual({ bound: true });
      runners.mockRestore();
      // The request looks at no payment: neither their number nor the one of the addresses matters to it.
      expect(statements.some((sql) => sql.includes('"account_wallet_binding"'))).toBe(true);
      expect(statements.filter((sql) => sql.includes('"bitcoin_prepared_payment"'))).toEqual([]);
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
      expect([await ended(prepared.prepareId), await openWork()]).toEqual([false, 1]);
      await settle();
      await job();
      // The holder waits for no job: the blocked payment reserves nothing against a payment that names addresses either.
      await expect(prepare(ACCOUNT)).resolves.toMatchObject({ amount: 40_000 });
      const { prepareId } = await send.prepare(ACCOUNT, REGTEST, pay(id));
      await send.cancel(ACCOUNT, REGTEST, prepareId);
      expect(await releases()).toBe(1);
      expect([await ended(prepared.prepareId), await openWork()]).toEqual([true, 0]);
      await expect(prepare(ACCOUNT)).resolves.toMatchObject({ amount: 40_000 });
    });

    it('leaves the work where the job fails, and the next run ends the payment', async () => {
      await funded(OTHER);
      const prepared = await prepare(OTHER);
      await bound(ACCOUNT);
      const failing = {
        query: syncDb.query.bind(syncDb),
        transaction: (work: (tx: { query: unknown }) => Promise<unknown>) =>
          syncDb.transaction((tx) =>
            work({
              query: async (sql: string, params?: readonly unknown[]) => {
                if (sql.includes('UPDATE "bitcoin_prepared_payment"')) {
                  throw new Error('the database is away');
                }
                return tx.query(sql, params);
              },
            }),
          ),
      } as unknown as SyncDatabase;
      await expect(releaseBoundKeys(failing, REGTEST)).rejects.toThrow('the database is away');
      expect([await ended(prepared.prepareId), await openWork()]).toEqual([false, 1]);
      // Blocked all the time.
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
      await releases();
      expect([await ended(prepared.prepareId), await openWork()]).toEqual([true, 0]);
    });

    it('is left alone by a second proof of a bound wallet, which changes nothing and leaves no work', async () => {
      await funded(OTHER);
      const { id } = await watch(ACCOUNT);
      const body = await proof(ACCOUNT, id);
      const first = await service.bindDevice(ACCOUNT, id, body);
      await releases();
      const binding = () => owner.query(`SELECT * FROM "account_wallet_binding"`);
      const before = await binding();
      // The same request again: the proof is used up.
      expect(await failure(service.bindDevice(ACCOUNT, id, body))).toBe('400 ProofInvalid');
      // And a proof of its own.
      expect(await bind(ACCOUNT, id)).toEqual(first);
      expect(await binding()).toEqual(before);
      expect(await openWork()).toBe(0);
    });

    it('stays as it is after a refused proof', async () => {
      await funded(OTHER);
      const prepared = await prepare(OTHER);
      const { id } = await watch();
      const wrong = await proof(ACCOUNT, id, deviceKey(0, 1).privateKey);
      expect(await failure(service.bindDevice(ACCOUNT, id, wrong))).toBe('400 ProofInvalid');
      const gone = await proof(ACCOUNT, id);
      await owner.query(`DELETE FROM "key_proof_challenge"`);
      expect(await store.bindDevice(ACCOUNT, (await store.xpubWallet(ACCOUNT, id))!, gone.challengeId)).toBe(
        'challenge-invalid',
      );
      expect(await outcome(OTHER, prepared)).toEqual(['confirmable', true]);
    });

    it.each(['queued', 'broadcast'])('is not released once it is %s, and keeps its coins', async (status) => {
      await funded(OTHER);
      const prepared = await prepare(OTHER);
      const payment = { prepareId: prepared.prepareId, transactionHex: signed(prepared) };
      await send.submit(OTHER, REGTEST, payment);
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = $1`, [status]);
      const { id } = await device();
      // The coin is older than the key of its address.
      await settle();
      await fillAddressKeys(owner, BITCOIN_NETWORKS.BitcoinRegtest);
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('422 InsufficientFunds');
      // The payment of another account holds up neither a move nor the removal.
      const theirs = await bound(THIRD);
      await service.remove(THIRD, theirs);
      expect(await send.submit(OTHER, REGTEST, payment)).toMatchObject({ body: { alreadySubmitted: true } });
      expect(await owner.query(`SELECT "status" FROM "btc_outgoing_transaction"`)).toEqual([{ status }]);
    });

    it('is released by either of two proofs at once, of which the last one holds the key', async () => {
      await funded(ACCOUNT, OTHER, THIRD);
      const prepared = await prepare(OTHER);
      const ids = { [ACCOUNT]: (await watch(ACCOUNT)).id, [THIRD]: (await watch(THIRD)).id };
      await Promise.all(Object.entries(ids).map(([account, id]) => bind(account, id)));
      const holders: { account: string }[] = await owner.query(
        `SELECT "wallet_account_id" AS "account" FROM "account_wallet_binding"`,
      );
      expect(holders).toHaveLength(1);
      const [{ account }] = holders;
      await service.remove(account, ids[account]);
      expect(await outcome(OTHER, prepared)).toEqual(RELEASED);
    });

    it('stays released where the wallet gained the address only after the proof', async () => {
      const { id } = await device();
      const later = deviceAddress(0, XPUB_GAP_LIMIT + 2);
      await insert(OTHER, later);
      const elsewhere = await insert(OTHER, p2wpkh(41, REGTEST_PARAMS));
      await transaction(deviceAddress(0, 5), 'a5'.repeat(32));
      await listed(id);
      const [released] = await prepares();
      expect(await ended(released.id)).toBe(true);
      // One that was stored while the address got its key, which neither of the two saw.
      const missed = await insert(OTHER, later);
      expect(await ended(missed)).toBe(false);
      expect((await prepares()).map((row) => row.live)).toEqual([false, true, false]);
      await service.remove(ACCOUNT, id);
      const states = [
        [false, false],
        [true, true],
        [false, false],
      ];
      expect((await prepares()).map((row) => [row.id === elsewhere, row.live])).toEqual(states);
      await releases();
      expect(await ended(missed)).toBe(true);
      expect((await prepares()).map((row) => [row.id === elsewhere, row.live])).toEqual(states);
    });

    it('is released whichever of the many addresses of the key it spends from', async () => {
      const { id } = await device();
      const many = Array.from({ length: 2 * RELEASE_BATCH }, (_v, index) => `many-${index}`);
      await owner.query(
        `INSERT INTO "account_key_address" ("blockchain", "address", "key_id")
         SELECT $1, a, (SELECT "key_id" FROM "account_wallet_binding") FROM unnest($2::text[]) a`,
        [REGTEST, many],
      );
      const spent = [many[0], many[RELEASE_BATCH], many[many.length - 1], 'elsewhere'];
      await owner.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at")
         SELECT $1, $2, md5(a) || md5(a), 'x', jsonb_build_array(jsonb_build_object('address', a)), '[]', 1, 1, 1,
           now() + interval '5 minutes' FROM unnest($3::text[]) a`,
        [OTHER, REGTEST, spent],
      );
      await service.remove(ACCOUNT, id);
      expect((await prepares()).filter((row) => row.live)).toHaveLength(1);
      await releases();
      const live = await owner.query(
        `SELECT "inputs"->0->>'address' AS "address" FROM "bitcoin_prepared_payment" WHERE "expires_at" > now()`,
      );
      expect(live).toEqual([{ address: 'elsewhere' }]);
    });

    it('is a payment of the wallet when the account prepared it itself before the proof', async () => {
      await funded(ACCOUNT);
      const prepared = await prepare(ACCOUNT);
      const id = await bound(ACCOUNT);
      await releases();
      expect(await outcome(ACCOUNT, prepared)).toEqual(['confirmable', true]);
      await send.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signed(prepared) });
      expect(await failure(service.remove(ACCOUNT, id))).toBe('409 WalletPaymentPending');
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
      await service.remove(ACCOUNT, id);
    });
  });

  // Which key derives an address outlives every row of the address (`account_key_address`).
  describe('an address of the key that no wallet of its holder has', () => {
    const THIRD = '00000000-0000-4000-8000-0000000000d3';
    const change = p2wpkh(40, REGTEST_PARAMS);
    /** The first address behind the gap of a wallet without a transaction. */
    const next = deviceAddress(0, XPUB_GAP_LIMIT);
    const far = deviceAddress(0, XPUB_GAP_LIMIT + 5);

    beforeEach(() => owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [THIRD]));

    const syncStore = (db: ConstructorParameters<typeof BitcoinStore>[0] = syncDb) => new BitcoinStore(db, REGTEST);

    const watched = async (address: string): Promise<boolean> =>
      (await owner.query(`SELECT 1 FROM "btc_watched_address" WHERE "address" = $1`, [address])).length > 0;

    /** A payment of the account from `address`, stored without the checks of a prepare; answers its id. */
    const stored = async (account: string, address: string): Promise<string> => {
      const [{ id }] = await owner.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at")
         VALUES ($1, $2, $3, 'x', $4, '[]', 1, 1, 1, now() + interval '5 minutes') RETURNING "id"`,
        [account, REGTEST, randomUUID().replace(/-/g, '').repeat(2), JSON.stringify([{ address }])],
      );
      return id;
    };
    const live = async (id: string) => (await prepares()).find((row) => row.id === id)?.live;
    /** Whether its lifetime ended for good, not only a binding that blocks it. */
    const ended = async (id: string): Promise<boolean> => {
      const sql = `SELECT "expires_at" <= now() AS "ended" FROM "bitcoin_prepared_payment" WHERE "id" = $1`;
      return (await owner.query(sql, [id]))[0].ended;
    };

    /**
     * The first holder's wallet reaches the address `far` through a transaction that then leaves the mempool; the key
     * moves to OTHER, whose new wallet ends before it, and the first holder's wallet is removed. Answers OTHER's wallet.
     */
    const movedAndRemoved = async (): Promise<string> => {
      const { id } = await device();
      await transaction(deviceAddress(0, 5), 'a5'.repeat(32), null);
      expect((await listed(id)).addresses.some((row) => row.address === far)).toBe(true);
      await syncPass();
      await owner.query(`DELETE FROM "btc_address_transaction"`);
      await written(deviceAddress(0, 5));
      const { id: theirs } = await watch(OTHER);
      await bind(OTHER, theirs);
      expect((await listed(theirs, OTHER)).addresses.some((row) => row.address === far)).toBe(false);
      await service.remove(ACCOUNT, id);
      return theirs;
    };

    /** Nobody asked for an address in a year: those no wallet holds expire. */
    const expire = async () => {
      for (const table of ['btc_watched_address', 'btc_address_request']) {
        await owner.query(
          `UPDATE "${table}" SET "first_requested_at" = now() - interval '1 year',
             "last_requested_at" = now() - interval '1 year'`,
        );
      }
      await syncStore().expireRequested(30, 180);
    };

    /** What a prepare of the account from the funded address answers, once it asked for it and the address was synced. */
    const fundedPrepare = async (account: string, address: string): Promise<string> => {
      await new ChainStore(api).requestAddresses(REGTEST, account, [address, change], 1_000);
      await coin(address);
      await syncPass();
      return send.prepare(account, REGTEST, fromAddress(address, change)).then(
        () => 'prepared',
        (error) => failure(Promise.reject(error)),
      );
    };

    /** Registers the account descriptor of the key for the account, as `POST descriptor` does; answers its id. */
    const register = async (account: string, secretId: string | null = null): Promise<string> => {
      const [{ id }] = await owner.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key",
           "encrypted_secret_id") VALUES ($1, $2, $3, $4, $5) RETURNING "id"`,
        [REGTEST, account, CORE.descriptor, CORE_KEY, secretId],
      );
      return id;
    };

    /** The sync service derives the receive address `index` for the descriptor. */
    const derive = (account: string, descriptorId: string, index: number, sync = syncStore()) =>
      sync.addDerived(
        descriptorId,
        [
          {
            address: deviceAddress(0, index),
            scripthash: `hash-${index}`,
            walletAccountId: account,
            descriptorId,
            chain: 0,
            index,
          },
        ],
        [index + 1, 0],
      );

    /** Runs `between` after each of the first top-ups of the next list, before the addresses are read. */
    const afterTopUp = (...between: (() => Promise<unknown>)[]) => {
      const topUp = store.topUpXpubWallets.bind(store);
      const spy = jest.spyOn(store, 'topUpXpubWallets');
      for (const work of between) {
        spy.mockImplementationOnce(async (...args) => {
          const stopped = await topUp(...args);
          await work();
          return stopped;
        });
      }
      return spy;
    };

    it('is the holder’s before the list hands it out, when a transaction comes between the top-up and the read', async () => {
      const { id } = await device();
      const spy = afterTopUp(() => transaction(deviceAddress(0, XPUB_GAP_LIMIT - 1), 'c9'.repeat(32)));
      const { receive, addresses } = await listed(id);
      spy.mockRestore();
      expect(receive).toEqual({ index: XPUB_GAP_LIMIT, address: next });
      // It is an address of the wallet by then, so the sync service watches it.
      expect(addresses.some((row) => row.address === next)).toBe(true);
      expect(await fundedPrepare(THIRD, next)).toBe('409 AccountSyncPending');
      expect(await prepares()).toEqual([]);
    });

    it('is the holder’s before the list hands it out, however often a transaction comes in between', async () => {
      const { id } = await device();
      const last = 2 * XPUB_GAP_LIMIT;
      const behind = deviceAddress(0, last);
      const early = await stored(THIRD, behind);
      const spy = afterTopUp(
        () => transaction(deviceAddress(0, XPUB_GAP_LIMIT - 1), 'c9'.repeat(32)),
        async () => {
          await syncPass();
          await transaction(deviceAddress(0, last - 1), 'ca'.repeat(32));
        },
      );
      const { receive } = await listed(id);
      expect(spy).toHaveBeenCalledTimes(2);
      spy.mockRestore();
      expect(receive).toEqual({ index: last, address: behind });
      expect(await ended(early)).toBe(true);
      expect(await fundedPrepare(THIRD, behind)).toBe('409 AccountSyncPending');
    });

    it('is the holder’s before the list hands it out where another wallet of the account holds it', async () => {
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [next] });
      const { id } = await device();
      const spy = afterTopUp(() => transaction(deviceAddress(0, XPUB_GAP_LIMIT - 1), 'c9'.repeat(32)));
      const { receive } = await listed(id);
      spy.mockRestore();
      expect(receive).toEqual({ index: XPUB_GAP_LIMIT, address: next });
      expect(await fundedPrepare(THIRD, next)).toBe('409 AccountSyncPending');
    });

    it('is stored with its key also where the candidates of an extended key derive it', async () => {
      const extendedKey = CORE.descriptor.slice('wpkh('.length).split('/<')[0];
      const { candidates } = await service.xpubCandidates(THIRD, { blockchain: REGTEST, extendedKey }, () => undefined);
      expect(candidates.map((candidate) => candidate.scriptType)).toEqual(['wpkh']);
      const rows: { address: string; key: string }[] = await owner.query(
        `SELECT "address", "key_id" AS "key" FROM "account_key_address"`,
      );
      expect(rows.map((row) => row.address).sort()).toEqual(
        [0, 1].flatMap((chain) => Array.from({ length: 10 }, (_v, index) => deviceAddress(chain, index))).sort(),
      );
      expect(new Set(rows.map((row) => row.key))).toEqual(new Set([walletDescriptor.accountKeyId('wpkh', CORE_KEY)]));
    });

    it('stays the holder’s after its watch row expired and another account asked for it', async () => {
      await movedAndRemoved();
      await expire();
      expect(await watched(far)).toBe(false);
      expect(await fundedPrepare(THIRD, far)).toBe('409 AccountSyncPending');
      expect(await prepares()).toEqual([]);
      const sends = new BitcoinSendStore(api);
      expect(await sends.foreignAddresses(REGTEST, THIRD, [far])).toEqual([far]);
      expect(await sends.foreignAddresses(REGTEST, OTHER, [far])).toEqual([]);
    });

    it('stays the holder’s after the imported seed whose descriptor linked it was deleted', async () => {
      await movedAndRemoved();
      const seed = uuid('d', 5);
      const secrets = new EncryptedSecretStore(api);
      await secrets.create(
        ACCOUNT,
        'imported-seed',
        seed,
        parsePayload(payload({ ciphertext: b64(40, 5) })),
        parseSlots([slot({ id: uuid('e', 5) })]),
        5,
      );
      const descriptorId = await register(ACCOUNT, seed);
      await derive(ACCOUNT, descriptorId, XPUB_GAP_LIMIT + 5);
      expect(
        await owner.query(`SELECT "descriptor_id" AS "id" FROM "btc_watched_address" WHERE "address" = $1`, [far]),
      ).toEqual([{ id: descriptorId }]);
      expect(await secrets.remove(ACCOUNT, 'imported-seed', seed)).toBe(true);
      expect(await watched(far)).toBe(false);
      expect(await fundedPrepare(THIRD, far)).toBe('409 AccountSyncPending');
      expect(await prepares()).toEqual([]);
    });

    it('keeps a payment blocked when its watch row expires, and ends it for good with the binding', async () => {
      const theirs = await movedAndRemoved();
      const missed = await stored(THIRD, far);
      expect([await live(missed), await ended(missed)]).toEqual([false, false]);
      await expire();
      expect(await watched(far)).toBe(false);
      expect(await live(missed)).toBe(false);
      await service.remove(OTHER, theirs);
      expect([await live(missed), await ended(missed)]).toEqual([false, false]);
      await releaseBoundKeys(syncDb, REGTEST);
      expect([await live(missed), await ended(missed)]).toEqual([false, true]);
    });

    it('is the holder’s when only the descriptor of another account derived it so far', async () => {
      const { id } = await device();
      await derive(THIRD, await register(THIRD), XPUB_GAP_LIMIT);
      // Neither the account of the descriptor nor one that asks for the address prepares from it, before the holder's
      // wallet gains it.
      expect(await fundedPrepare(THIRD, next)).toBe('409 AccountSyncPending');
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [next, change], 1_000);
      await syncPass();
      expect(await failure(send.prepare(OTHER, REGTEST, fromAddress(next, change)))).toBe('409 AccountSyncPending');
      const missed = await stored(THIRD, next);
      expect(await live(missed)).toBe(false);
      await service.remove(ACCOUNT, id);
      expect(await live(missed)).toBe(false);
      await releases();
      expect([await live(missed), await ended(missed)]).toEqual([false, true]);
    });

    it('ends what the account of the descriptor had prepared from it before the proof', async () => {
      await derive(THIRD, await register(THIRD), XPUB_GAP_LIMIT);
      expect(await fundedPrepare(THIRD, next)).toBe('prepared');
      const [{ id: prepareId, live: before }] = await prepares();
      expect(before).toBe(true);
      const { id } = await watch();
      await bind(ACCOUNT, id);
      await releases();
      expect(await ended(prepareId)).toBe(true);
      await service.remove(ACCOUNT, id);
      expect(await live(prepareId)).toBe(false);
    });

    it('is the holder’s also where the sync service leaves it to the account that spent from it', async () => {
      await device();
      await owner.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
        [REGTEST, next, OTHER],
      );
      await derive(THIRD, await register(THIRD), XPUB_GAP_LIMIT);
      expect(await watched(next)).toBe(false);
      expect(await spenders(next)).toEqual([ACCOUNT]);
    });

    it('is released after a removal by the job, which waits for the derivation in progress', async () => {
      const { id } = await device();
      const descriptorId = await register(THIRD);
      const missed = await stored(THIRD, next);
      let open: () => void = () => undefined;
      const opened = new Promise<void>((resolve) => (open = resolve));
      let wrote: () => void = () => undefined;
      const writes = new Promise<void>((resolve) => (wrote = resolve));
      const held: ConstructorParameters<typeof BitcoinStore>[0] = {
        query: syncDb.query.bind(syncDb) as never,
        transaction: (work) =>
          syncDb.transaction(async (tx) => {
            const result = await work(tx);
            wrote();
            await opened;
            return result;
          }),
      };
      const deriving = derive(THIRD, descriptorId, XPUB_GAP_LIMIT, syncStore(held));
      await writes;
      let done = false;
      let waited = false;
      // The request waits for no derivation.
      await service.remove(ACCOUNT, id);
      const releasing = releases().finally(() => (done = true));
      try {
        await pollUntil(async () => {
          waited = await waiting();
          return waited || done;
        });
      } finally {
        open();
      }
      await Promise.all([deriving, releasing]);
      expect(waited).toBe(true);
      expect([await live(missed), await ended(missed)]).toEqual([false, true]);
    });

    it('is locked for a descriptor in address order, whatever the order of derivation', async () => {
      const [low, high]: string[] = (
        await owner.query(`SELECT a FROM unnest($1::text[]) a ORDER BY a`, [[next, far]])
      ).map((row: { a: string }) => row.a);
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [low, high], 1_000);
      const descriptorId = await register(THIRD);
      const request = owner.createQueryRunner();
      await request.startTransaction();
      const lock = (address: string) =>
        request.query(`SELECT 1 FROM "btc_watched_address" WHERE "address" = $1 FOR UPDATE NOWAIT`, [address]);
      let deriving: Promise<unknown> = Promise.resolve();
      try {
        await lock(low);
        deriving = syncStore().addDerived(
          descriptorId,
          [high, low].map((address, index) => ({
            address,
            scripthash: `hash-${index}`,
            walletAccountId: THIRD,
            descriptorId,
            chain: 0 as const,
            index,
          })),
          [2, 0],
        );
        deriving.catch(() => undefined);
        await pollUntil(waiting);
        // A request that holds the lower address goes on to the higher one, which the derivation must not hold yet.
        await lock(high);
        await request.commitTransaction();
      } finally {
        if (request.isTransactionActive) {
          await request.rollbackTransaction();
        }
        await request.release();
        await deriving.catch(() => undefined);
      }
      await expect(deriving).resolves.toBeUndefined();
    });
  });

  describe('a device account whose addresses another wallet of the account holds', () => {
    it('answers what its key and its proof make it, whichever wallet holds the addresses', async () => {
      const all = [0, 1].flatMap((chain) =>
        Array.from({ length: XPUB_GAP_LIMIT }, (_v, index) => deviceAddress(chain, index)),
      );
      const holder = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: all });
      const { id } = await watch();
      expect(await listed(id)).toMatchObject({
        device: { bound: false },
        watchOnly: true,
        spendableScriptTypes: [],
        readOnlyReason: 'WatchOnly',
        syncState: 'syncing',
      });
      await bind(ACCOUNT, id);
      await syncPass();
      const signals = {
        device: { bound: true },
        watchOnly: false,
        spendableScriptTypes: ['wpkh'],
        readOnlyReason: null,
        syncState: 'synced',
        blockchains: [REGTEST],
        receive: { index: 0, address: deviceAddress(0, 0) },
        receiveMissing: null,
      };
      expect(await listed(id)).toMatchObject({ ...signals, addresses: [] });
      // Its account view answers too: it has no coins, which belong to the wallet that holds the addresses.
      const view = await new ChainService(config, new ChainStore(api), allFamiliesOn()).account(ACCOUNT, REGTEST, {
        importId: id,
      });
      expect(view).toMatchObject({ balance: { total: 0 }, utxos: [], history: [] });
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'error' WHERE "address" = $1`, [all[3]]);
      expect(await listed(id)).toMatchObject({ syncState: 'error', receiveMissing: 'sync-error' });
      await syncPass();
      await service.remove(ACCOUNT, holder.id);
      const alone = await listed(id);
      expect(alone).toMatchObject(signals);
      expect(alone.addresses).toHaveLength(all.length);
    });
  });

  describe('the removal', () => {
    it('ends the payments of the wallet that were only prepared, as released, and no other one', async () => {
      // One the account prepared by address before the proof, and one of another wallet of the account.
      const other = p2wpkh(31, REGTEST_PARAMS);
      await new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, [deviceAddress(0, 0), other], 9);
      await syncPass();
      await coin(deviceAddress(0, 0), 100_000, '1');
      await coin(other, 100_000, '2');
      await send.prepare(ACCOUNT, REGTEST, fromAddress(deviceAddress(0, 0), deviceAddress(0, 0)));
      const { id } = await device();
      await fund(deviceAddress(0, 1), 100_000, '3');
      await send.prepare(ACCOUNT, REGTEST, fromAddress(other, other));
      const ends = async () =>
        (
          await owner.query(`SELECT "end_reason" AS "reason" FROM "bitcoin_prepared_payment" ORDER BY "created_at"`)
        ).map((row: { reason: string | null }) => row.reason);
      expect(await ends()).toEqual([null, null]);
      await service.remove(ACCOUNT, id);
      expect(await ends()).toEqual(['released', null]);
      expect((await prepares()).map((row) => row.live)).toEqual([false, true]);
    });

    it('is refused while a payment is queued', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0));
      const prepared = await send.prepare(ACCOUNT, REGTEST, pay(id));
      await send.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signed(prepared) });
      expect(await failure(service.remove(ACCOUNT, id))).toBe('409 WalletPaymentPending');
      expect((await listed(id)).device).toEqual({ bound: true });
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
      await service.remove(ACCOUNT, id);
    });

    it('ends the binding and the ownership and deletes the registration and its addresses', async () => {
      const { id } = await device();
      const address = await service.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [p2wpkh(31, REGTEST_PARAMS)],
      });
      await owner.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, 'own', $2), ($1, $3, $4)`,
        [REGTEST, ACCOUNT, deviceAddress(0, 0), OTHER],
      );
      expect(await spenders(deviceAddress(0, 0))).toEqual([ACCOUNT]);
      await service.remove(ACCOUNT, id);
      // What a signed spend proved before the binding counts again.
      expect(await spenders(deviceAddress(0, 0))).toEqual([OTHER]);
      expect(await owner.query(`SELECT * FROM "account_wallet_binding"`)).toEqual([]);
      expect(await owners()).toEqual(
        new Map([
          ['own', ACCOUNT],
          [deviceAddress(0, 0), OTHER],
        ]),
      );
      expect(await owner.query(`SELECT "id" FROM "account_wallet"`)).toEqual([{ id: address.id }]);
      expect(await owner.query(`SELECT DISTINCT "wallet_id" AS "id" FROM "account_wallet_address"`)).toEqual([
        { id: address.id },
      ]);
      expect(await failure(service.deviceChallenge(ACCOUNT, id))).toBe('404 WalletNotFound');
      // Registered again, it starts without a proof.
      expect((await watch()).device).toEqual({ bound: false });
    });

    it('is not held up by a payment of another wallet', async () => {
      const { id } = await device();
      await owner.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at")
         VALUES ($1, $2, $3, 'x', '[]', '[]', 1, 1, 1, now() + interval '5 minutes')`,
        [ACCOUNT, REGTEST, 'dd'.repeat(32)],
      );
      await service.remove(ACCOUNT, id);
      expect((await prepares()).map((row) => row.live)).toEqual([true]);
    });
  });

  describe('a payment of the wallet (`importId`)', () => {
    it('spends every coin of the wallet, with its change and derivations, and is signed and submitted', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0), 30_000, '1');
      await fund(deviceAddress(1, 2), 30_000, '2');
      const prepared = await send.prepare(ACCOUNT, REGTEST, pay(id));
      expect(prepared.inputs.map((input) => input.address).sort()).toEqual(
        [deviceAddress(0, 0), deviceAddress(1, 2)].sort(),
      );
      expect(prepared.changeAddress).toBe(deviceAddress(1, 0));
      const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
      for (let index = 0; index < 2; index++) {
        const [[key, { fingerprint: master, path }]] = tx.getInput(index).bip32Derivation as [
          [Uint8Array, { fingerprint: number; path: number[] }],
        ];
        const [chain, position] = path.slice(-2);
        expect(master.toString(16)).toBe(fingerprint());
        expect(path.slice(0, 3)).toEqual([84, 1, 0].map((level) => level + 0x80000000));
        expect(Buffer.from(key)).toEqual(Buffer.from(deviceKey(chain, position).publicKey));
      }
      await expect(
        send.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signed(prepared) }),
      ).resolves.toMatchObject({ httpStatus: 202 });
      expect((await prepares()).map((row) => row.wallet)).toEqual([id]);
      // The binding is the ownership: the signed spend adds none that would outlive the wallet.
      expect(await owners()).toEqual(new Map());
    });

    it('selects from the coins `addresses` would, in the same order, without naming an address', async () => {
      const { id } = await device();
      const [reserved, queued, spent, open, stale] = [
        await coin(deviceAddress(0, 0), 90_000, '1'),
        await coin(deviceAddress(0, 1), 80_000, '2'),
        await coin(deviceAddress(0, 2), 70_000, '3'),
        await coin(deviceAddress(0, 3), 95_000, '4'),
        await coin(deviceAddress(0, 4), 96_000, '5'),
      ];
      await coin(deviceAddress(1, 0), 20_000, '6');
      await coin(deviceAddress(0, 5), 60_000, '7');
      await coin(deviceAddress(0, 5), 60_000, '8');
      await owner.query(`UPDATE "btc_utxo" SET "spent_by_txid" = $1 WHERE "txid" = $2`, ['ee'.repeat(32), spent]);
      await owner.query(`UPDATE "btc_utxo" SET "block_height" = NULL WHERE "txid" = ANY($1)`, [[open, stale]]);
      await owner.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at")
         VALUES ($1, $2, $3, 'x', $4, '[]', 1, 1, 1, now() + interval '5 minutes')`,
        [ACCOUNT, REGTEST, 'd1'.repeat(32), JSON.stringify([{ txid: reserved, vout: 0 }])],
      );
      for (const [txid, status, inputs] of [
        ['d2'.repeat(32), 'queued', [{ txid: queued, vout: 0 }]],
        [stale, 'replaced', []],
      ]) {
        await owner.query(
          `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
             "amount", "fee", "destination", "status") VALUES ($1, $2, $3, '00', $4, 1, 1, 'x', $5)`,
          [REGTEST, txid, OTHER, JSON.stringify(inputs), status],
        );
      }
      await settle();
      const addresses = (await listed(id)).addresses.map((row) => row.address);
      const [{ keyId }] = await owner.query(`SELECT "key_id" AS "keyId" FROM "account_wallet_binding"`);
      for (const [unconfirmed, limit, count] of [
        [true, 1_000, 4],
        [false, 1_000, 3],
        [true, 2, 2],
      ] as const) {
        const [named, keyed] = await new BitcoinSendStore(api).underSpendLock(REGTEST, null, async (tx) => [
          await tx.spendableOutputs(ACCOUNT, addresses, unconfirmed, limit),
          await tx.walletOutputs(ACCOUNT, id, keyId, unconfirmed, limit),
        ]);
        expect(named).toHaveLength(count);
        expect(keyed).toEqual(named.map((output) => expect.objectContaining(output)));
      }
    });

    it('spends no coin of an address another wallet of the account holds', async () => {
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [deviceAddress(0, 3)] });
      const { id } = await device();
      await fund(deviceAddress(0, 3), 100_000, '1');
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('422 InsufficientFunds');
      await fund(deviceAddress(0, 1), 100_000, '2');
      expect((await send.prepare(ACCOUNT, REGTEST, pay(id))).inputs).toMatchObject([{ address: deviceAddress(0, 1) }]);
    });

    it('waits until coins synced before the wallet carry its key, which the sync service gives them', async () => {
      // Another account watches the address, so its coin is stored before the wallet knows the address.
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [deviceAddress(0, 0)], 1_000);
      await syncPass();
      await coin(deviceAddress(0, 0));
      const { id } = await device();
      const keyless = async () =>
        (await owner.query(`SELECT "address" FROM "account_wallet_address" WHERE "public_key" IS NULL`)).map(
          (row: { address: string }) => row.address,
        );
      expect(await keyless()).toEqual([deviceAddress(0, 0)]);
      await settle();
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('409 AccountSyncPending');
      await fillAddressKeys(owner, BITCOIN_NETWORKS.BitcoinRegtest);
      expect(await keyless()).toEqual([]);
      expect((await send.prepare(ACCOUNT, REGTEST, pay(id))).inputs).toMatchObject([{ address: deviceAddress(0, 0) }]);
    });

    it('waits after a pass of an earlier image of the sync service, whose coins carry no key, until they do', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0), 30_000, '1');
      await fund(deviceAddress(0, 1), 30_000, '2');
      // It writes a coin without the key and ends with its watch row, without the note of who wrote the rows.
      const late = await coin(deviceAddress(0, 1), 30_000, '3');
      for (const table of ['btc_utxo', 'btc_address_transaction']) {
        await owner.query(`UPDATE "${table}" SET "key_id" = NULL WHERE "txid" = $1`, [late]);
      }
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = clock_timestamp() + interval '1 second'
         WHERE "address" = $1`,
        [deviceAddress(0, 1)],
      );
      expect(
        await owner.query(`SELECT "address", "used" FROM "account_wallet_address" WHERE "public_key" IS NULL`),
      ).toEqual([{ address: deviceAddress(0, 1), used: true }]);
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id, { amount: '80000' })))).toBe(
        '409 AccountSyncPending',
      );
      const chain = new ChainService(config, new ChainStore(api), allFamiliesOn());
      const seen = async () => (await chain.account(ACCOUNT, REGTEST, { importId: id })).utxos.length;
      expect(await seen()).toBe(3);
      await fillAddressKeys(owner, BITCOIN_NETWORKS.BitcoinRegtest);
      expect(await seen()).toBe(3);
      expect((await send.prepare(ACCOUNT, REGTEST, pay(id, { amount: '80000' }))).inputs).toHaveLength(3);
    });

    it('is listed as outgoing with the wallet from its prepare on, once', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0), 100_000, '1');
      await fund(deviceAddress(0, 1), 100_000, '2');
      const sending = (speedUp: boolean, swap = false) =>
        new BitcoinSendService(
          config,
          new BitcoinSendStore(api),
          featuresWith({ bitcoinSpeedUp: speedUp, dfxSwap: swap, transactionPasskeyConfirmation: false }),
        );
      const routes = (speedUp = false, swap = false) =>
        new BitcoinController(
          new ChainService(config, new ChainStore(api), allFamiliesOn()),
          sending(speedUp, swap),
          { take: () => undefined } as unknown as AccountLimiter,
          new HistoryIds(api, featuresWith({})),
        );
      const request = (account: string) => ({ walletAccountId: account }) as AuthenticatedRequest;
      const outgoing = async (importId: string | undefined = id, account = ACCOUNT, speedUp = false, swap = false) =>
        (await routes(speedUp, swap).account(request(account), REGTEST, { importId })).outgoing;

      const prepared = await send.prepare(ACCOUNT, REGTEST, pay(id));
      const row = {
        txid: prepared.txid,
        prepareId: prepared.prepareId,
        status: 'prepared',
        amount: 40_000,
        fee: prepared.fee,
        destination: DESTINATION,
        createdAt: expect.any(String),
        expiresAt: prepared.expiresAt,
        broadcastAt: null,
        confirmedAt: null,
        blockHeight: null,
        attempts: 0,
        reason: null,
        replacesTxid: null,
        cancellable: false,
        cancellation: null,
        sale: null,
      };
      const [listed, ...others] = await outgoing();
      expect(listed).toEqual(row);
      expect(others).toEqual([]);
      // `swap` is there with the feature `dfxSwap` alone, null for a payment that is no swap.
      expect(listed).not.toHaveProperty('swap');
      expect(await outgoing(id, ACCOUNT, false, true)).toEqual([{ ...row, swap: null }]);
      // The same without the read snapshot of `account`.
      expect(await sending(false).outgoing(ACCOUNT, REGTEST, id)).toEqual([row]);
      expect(await sending(false, true).outgoing(ACCOUNT, REGTEST, id)).toEqual([{ ...row, swap: null }]);
      expect(await outgoing(id, ACCOUNT, true)).toEqual([
        {
          ...row,
          speedUp: { possible: false, reason: 'PaymentNotBroadcast' },
          replacementKind: null,
          currentTxid: prepared.txid,
          parentTxid: null,
        },
      ]);
      // Neither the other wallets of the account nor another account's wallet of the key list it.
      const other = await service.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [p2wpkh(31, REGTEST_PARAMS)],
      });
      expect(await outgoing(other.id)).toEqual([]);
      expect(await send.outgoing(ACCOUNT, REGTEST, null)).toEqual([]);
      expect(await outgoing((await watch(OTHER)).id, OTHER)).toEqual([]);

      await send.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signed(prepared) });
      const queued = { txid: prepared.txid, prepareId: prepared.prepareId, status: 'queued' };
      const [submitted, ...rest] = await outgoing();
      expect(rest).toEqual([]);
      expect(submitted).toMatchObject({ ...queued, historyId: expect.any(String) });
      expect(submitted).not.toHaveProperty('expiresAt');

      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
      const second = await send.prepare(ACCOUNT, REGTEST, pay(id));
      expect((await outgoing()).map((each) => [each.prepareId, each.status])).toEqual([
        [second.prepareId, 'prepared'],
        [prepared.prepareId, 'broadcast'],
      ]);
      // One that pays an OpenCryptoPay payment names it: only the routes of that payment submit it.
      const [{ id: openCryptoPayId }] = await owner.query(
        `INSERT INTO "open_crypto_pay_payment" ("wallet_account_id", "link") VALUES ($1, 'https://example.test') RETURNING "id"`,
        [ACCOUNT],
      );
      await owner.query(`UPDATE "bitcoin_prepared_payment" SET "open_crypto_pay_id" = $1 WHERE "id" = $2`, [
        openCryptoPayId,
        second.prepareId,
      ]);
      expect((await outgoing()).map((each) => each.openCryptoPayId)).toEqual([openCryptoPayId, undefined]);
      await owner.query(`DELETE FROM "open_crypto_pay_payment"`);
      await owner.query(`UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() WHERE "id" = $1`, [
        second.prepareId,
      ]);
      expect((await outgoing()).map((each) => each.prepareId)).toEqual([prepared.prepareId]);
    });

    it('offers the coins of a payment the node refuses for its fee alone, in the view and to the next payment', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0));
      const view = async () =>
        new ChainService(config, new ChainStore(api), allFamiliesOn()).account(ACCOUNT, REGTEST, { importId: id });
      const prepared = await send.prepare(ACCOUNT, REGTEST, pay(id));
      await send.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signed(prepared) });
      const state = (error: string | null) =>
        owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast', "last_error" = $1`, [error]);
      await state(null);
      expect((await view()).utxos).toEqual([]);
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('422 InsufficientFunds');
      await state('min relay fee not met');
      expect((await view()).utxos).toMatchObject([{ address: deviceAddress(0, 0), value: 100_000 }]);
      await expect(send.prepare(ACCOUNT, REGTEST, pay(id, { feeRateSatPerVb: 5 }))).resolves.toMatchObject({
        inputs: prepared.inputs,
      });
    });

    it('derives no key in the request, neither for the payment nor for its cancellation', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0), 30_000, '1');
      await fund(deviceAddress(0, 1), 30_000, '2');
      const derive = jest.spyOn(walletDescriptor, 'deriveAddress');
      const prepared = await send.prepare(ACCOUNT, REGTEST, pay(id));
      expect(prepared.inputs).toHaveLength(2);
      expect(derive).not.toHaveBeenCalled();
      await send.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signed(prepared) });
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
      await owner.query(
        `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "synced_at")
         VALUES ($1, '{"1": 8, "6": 5, "144": 1}', now())
         ON CONFLICT ("blockchain") DO UPDATE SET "estimates" = excluded."estimates", "synced_at" = now()`,
        [REGTEST],
      );
      const cancel = await new BitcoinSendService(
        config,
        new BitcoinSendStore(api),
        featuresWith({ hardwareWallets: true, bitcoinCancel: true, transactionPasskeyConfirmation: false }),
      ).prepareCancel(ACCOUNT, REGTEST, prepared.txid, { bip32Derivation: true });
      expect(derive).not.toHaveBeenCalled();
      derive.mockRestore();
      const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(cancel.psbt, 'base64')));
      expect([0, 1].map((index) => tx.getInput(index).bip32Derivation?.length)).toEqual([1, 1]);
      expect(cancel.refundAddress).toBe(prepared.changeAddress);
    });

    it('waits for the public key of an address stored without one, which the sync service adds', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0));
      const forget = (address: string) =>
        owner.query(`UPDATE "account_wallet_address" SET "public_key" = NULL WHERE "address" = $1`, [address]);
      await forget(deviceAddress(0, 0));
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('409 AccountSyncPending');
      await fillAddressKeys(owner, BITCOIN_NETWORKS.BitcoinRegtest);
      await expect(send.prepare(ACCOUNT, REGTEST, pay(id))).resolves.toMatchObject({ amount: 40_000 });
      // One read no more for its long history is in no payment, with or without its key.
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'history too long' WHERE "address" = $1`,
        [deviceAddress(0, 9)],
      );
      await forget(deviceAddress(0, 9));
      await expect(send.prepare(ACCOUNT, REGTEST, pay(id))).resolves.toMatchObject({ amount: 40_000 });
    });

    it('refuses a stored public key that is not the one of the address', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0));
      await owner.query(`UPDATE "account_wallet_address" SET "public_key" = $1 WHERE "address" = $2`, [
        COMPRESSED_G,
        deviceAddress(0, 0),
      ]);
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('422 DerivationUnknown');
      expect(await prepares()).toEqual([]);
    });

    it('reads the stored public key also of an address a registered descriptor of the account derives', async () => {
      const { id } = await device();
      const [address, loose] = [deviceAddress(0, 0), p2wpkh(53, REGTEST_PARAMS)];
      const [{ id: descriptorId }] = await owner.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
         VALUES ($1, $2, $3, $4) RETURNING "id"`,
        [REGTEST, ACCOUNT, CORE.descriptor, CORE_KEY],
      );
      await owner.query(
        `UPDATE "btc_watched_address" SET "descriptor_id" = $1, "chain" = 0, "derivation_index" = 0 WHERE "address" = $2`,
        [descriptorId, address],
      );
      const read = async () => {
        const rows = await new BitcoinSendStore(api).underSpendLock(REGTEST, ACCOUNT, (tx) =>
          tx.derivations(ACCOUNT, [address, deviceAddress(0, 1), loose]),
        );
        return rows.map((row) => [row.address, row.descriptorId, row.publicKey, row.keyMissing]);
      };
      const key = (index: number) => Buffer.from(deviceKey(0, index).publicKey).toString('hex');
      const bothWith = (first: string | null, second: string | null) =>
        [
          [address, descriptorId, first, first === null],
          [deviceAddress(0, 1), id, second, second === null],
        ].sort((a, b) => ((a[0] as string) < (b[0] as string) ? -1 : 1));
      expect(await read()).toEqual(bothWith(key(0), key(1)));
      await owner.query(`UPDATE "account_wallet_address" SET "public_key" = NULL`);
      expect(await read()).toEqual(bothWith(null, null));
    });

    it('uses the first change address no transaction, no live and no queued payment has', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0), 100_000, '1');
      await transaction(deviceAddress(1, 0), 'c0'.repeat(32));
      await settle();
      const first = await send.prepare(ACCOUNT, REGTEST, pay(id));
      expect(first.changeAddress).toBe(deviceAddress(1, 1));
      // Prepared again, the earlier payment is released with its change address.
      const second = await send.prepare(ACCOUNT, REGTEST, pay(id));
      expect(second.changeAddress).toBe(deviceAddress(1, 1));
      expect((await prepares()).map((row) => row.live)).toEqual([false, true]);
      await send.submit(ACCOUNT, REGTEST, { prepareId: second.prepareId, transactionHex: signed(second) });
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
      // The coins of a queued or broadcast payment are taken as well; others stay.
      await fund(deviceAddress(0, 1), 100_000, '2');
      expect((await send.prepare(ACCOUNT, REGTEST, pay(id))).changeAddress).toBe(deviceAddress(1, 2));
      // One read no more for its long history is no change address.
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'history too long' WHERE "address" = $1`,
        [deviceAddress(1, 2)],
      );
      expect((await send.prepare(ACCOUNT, REGTEST, pay(id))).changeAddress).toBe(deviceAddress(1, 3));
    });

    it.each(['queued', 'broadcast'])(
      'leaves out the change address of a %s payment the key signed for the account it was bound to before',
      async (status) => {
        const { id } = await device();
        const { id: theirs } = await watch(OTHER);
        const [one, two] = [deviceAddress(0, 0), deviceAddress(0, 1)];
        await fund(one, 100_000, '1');
        await fund(two, 90_000, '2');
        const submitted = await send.prepare(ACCOUNT, REGTEST, pay(id));
        expect(submitted.inputs.map((input) => input.address)).toEqual([one]);
        expect(submitted.changeAddress).toBe(deviceAddress(1, 0));
        await send.submit(ACCOUNT, REGTEST, { prepareId: submitted.prepareId, transactionHex: signed(submitted) });
        await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = $1`, [status]);
        // Before a sync sees the change, the key moves and the new account pays with the other coin.
        await bind(OTHER, theirs);
        const next = await send.prepare(OTHER, REGTEST, pay(theirs));
        expect(next.inputs.map((input) => input.address)).toEqual([two]);
        expect(next.changeAddress).toBe(deviceAddress(1, 1));
      },
    );

    it('goes on with its change address when another wallet pays to it, prepared, queued or broadcast', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0), 100_000, '1');
      const next = deviceAddress(1, 0);
      const [foreign, foreignChange, own] = [50, 51, 52].map((n) => p2wpkh(n, REGTEST_PARAMS));
      const chain = new ChainStore(api);
      await chain.requestAddresses(REGTEST, OTHER, [foreign, foreignChange], 1_000);
      await chain.requestAddresses(REGTEST, ACCOUNT, [own, foreignChange], 1_000);
      await coin(foreign, 100_000, '2');
      await coin(own, 100_000, '3');
      await syncPass();
      // Whoever knows the key names every free change address of its holder.
      const paid = await send.prepare(OTHER, REGTEST, { ...fromAddress(foreign, foreignChange), destination: next });
      await send.prepare(ACCOUNT, REGTEST, { ...fromAddress(own, foreignChange), destination: next });
      expect((await send.prepare(ACCOUNT, REGTEST, pay(id))).changeAddress).toBe(next);
      for (const status of ['queued', 'broadcast']) {
        await owner.query(`DELETE FROM "btc_outgoing_transaction"`);
        await owner.query(
          `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "prepare_id", "wallet_account_id", "raw_hex",
             "inputs", "amount", "fee", "destination", "status") VALUES ($1, $2, $3, $4, '00', '[]', 1, 1, $5, $6)`,
          [REGTEST, paid.txid, paid.prepareId, OTHER, next, status],
        );
        expect((await send.prepare(ACCOUNT, REGTEST, pay(id))).changeAddress).toBe(next);
      }
      // Seen in the mempool, the payment has used the address.
      await transaction(next, 'c0'.repeat(32), null);
      await settle();
      expect((await send.prepare(ACCOUNT, REGTEST, pay(id))).changeAddress).toBe(deviceAddress(1, 1));
    });

    it('has no change address while every one of the wallet is read no more', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0));
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'history too long' WHERE "address" = ANY($1)`,
        [Array.from({ length: XPUB_GAP_LIMIT }, (_v, index) => deviceAddress(1, index))],
      );
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('409 AccountSyncPending');
    });

    it('leaves an address read no more out and pays from the others', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0), 100_000, '1');
      await fund(deviceAddress(0, 1), 100_000, '2');
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'history too long' WHERE "address" = $1`,
        [deviceAddress(0, 0)],
      );
      const prepared = await send.prepare(ACCOUNT, REGTEST, pay(id));
      expect(prepared.inputs.map((input) => input.address)).toEqual([deviceAddress(0, 1)]);
      // Its own address stays its own, also as a destination.
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id, { destination: deviceAddress(0, 0) })))).toBe(
        '422 DestinationIsOwnAddress',
      );
      await expect(
        send.prepare(ACCOUNT, REGTEST, pay(id, { destination: deviceAddress(0, 0), allowOwnDestination: true })),
      ).resolves.toMatchObject({ destination: deviceAddress(0, 0) });
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'history too long'`);
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('409 AccountSyncPending');
    });

    it('waits until every address of the wallet is synced, also those the gap adds', async () => {
      const { id } = await watch();
      await bind(ACCOUNT, id);
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('409 AccountSyncPending');
      await syncPass();
      await coin(deviceAddress(0, 0));
      // The used address moves the gap on: a new address, not read yet.
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('409 AccountSyncPending');
      await syncPass();
      await expect(send.prepare(ACCOUNT, REGTEST, pay(id))).resolves.toMatchObject({ amount: 40_000 });
      // An address that failed since, or that none is left of, under the lock.
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'error' WHERE "address" = $1`, [
        deviceAddress(1, 0),
      ]);
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('409 AccountSyncPending');
    });

    it('judges the change address and the binding under the lock again', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0));
      const underLock = async (sql: string, params: unknown[]) => {
        const sends = new BitcoinSendStore(api);
        const lock = sends.underSpendLock.bind(sends);
        jest.spyOn(sends, 'underSpendLock').mockImplementation(async (...args: Parameters<typeof lock>) => {
          await owner.query(sql, params);
          return lock(...args);
        });
        const racing = new BitcoinSendService(config, sends, paying());
        return failure(racing.prepare(ACCOUNT, REGTEST, pay(id)));
      };
      expect(
        await underLock(`UPDATE "btc_watched_address" SET "status" = 'pending' WHERE "address" = $1`, [
          deviceAddress(1, 0),
        ]),
      ).toBe('409 AccountSyncPending');
      await syncPass();
      expect(
        await underLock(`UPDATE "account_wallet_address" SET "public_key" = NULL WHERE "address" = $1`, [
          deviceAddress(1, 0),
        ]),
      ).toBe('409 AccountSyncPending');
      await fillAddressKeys(owner, BITCOIN_NETWORKS.BitcoinRegtest);
      expect(await underLock(`DELETE FROM "account_wallet_binding" WHERE "wallet_id" = $1`, [id])).toBe(
        '409 ProofRequired',
      );
    });

    it('refuses addresses next to the wallet and a request without the derivation', async () => {
      const { id } = await device();
      const wrong = [
        { addresses: [deviceAddress(0, 0)] },
        { changeAddress: deviceAddress(1, 0) },
        { bip32Derivation: false },
        { bip32Derivation: undefined },
      ];
      for (const overrides of wrong) {
        expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id, overrides)))).toBe('400 WalletSelectorInvalid');
      }
    });

    it('needs a bound wallet of the account on the blockchain', async () => {
      const { id } = await watch();
      expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(id)))).toBe('409 ProofRequired');
      expect(await failure(send.prepare(ACCOUNT, 'Bitcoin', pay(id)))).toBe('404 WalletNotFound');
      expect(await failure(send.prepare(OTHER, REGTEST, pay(id)))).toBe('404 WalletNotFound');
      const address = await service.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [p2wpkh(31, REGTEST_PARAMS)],
      });
      for (const other of [address.id, randomUUID()]) {
        expect(await failure(send.prepare(ACCOUNT, REGTEST, pay(other)))).toBe('404 WalletNotFound');
      }
    });

    it('answers 403 with the feature hardwareWallets off, before anything is read', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0));
      expect(await failure(payments(false).prepare(ACCOUNT, REGTEST, pay(id)))).toBe('403 WalletFeatureDisabled');
      expect(await failure(payments(false).prepare(ACCOUNT, REGTEST, pay(id, { bip32Derivation: undefined })))).toBe(
        '403 WalletFeatureDisabled',
      );
    });

    it('ends the oldest live payment of the account at the limit, and refuses none', async () => {
      const { id } = await device();
      await fund(deviceAddress(0, 0));
      for (let n = 0; n < MAX_LIVE_PREPARES; n++) {
        await owner.query(
          `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
             "amount", "fee", "fee_rate", "expires_at")
           VALUES ($1, $2, $3, 'x', '[]', '[]', 1, 1, 1, now() + interval '5 minutes')`,
          [ACCOUNT, REGTEST, n.toString(16).padStart(64, '0')],
        );
      }
      await expect(send.prepare(ACCOUNT, REGTEST, pay(id))).resolves.toMatchObject({
        amount: 40_000,
        expiresAt: PREPARE_EXPIRES_AT,
      });
      expect((await prepares()).map((row) => row.live)).toEqual([false, ...Array(MAX_LIVE_PREPARES).fill(true)]);
    });
  });

  describe('the account view and the balance history (`importId`)', () => {
    const chain = () => new ChainService(config, new ChainStore(api), allFamiliesOn());
    const history = (request: Record<string, unknown>, now?: number) =>
      new ChainBalanceHistoryService(config, new ChainStore(api)).balanceHistory(
        ACCOUNT,
        REGTEST,
        { currency: 'chf', period: '1w', ...request },
        now,
      );

    beforeEach(async () => {
      await owner.query(`DELETE FROM "price_point"`);
      await owner.query(
        `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
         VALUES ('btc', 'chf', '1w', now() - interval '1 hour', 50000, now())`,
      );
    });

    /** Wallets, coins and transactions of every kind; answers the id of the device account. */
    const everything = async (): Promise<string> => {
      // Watched by another account first, so it waits for the key of its coins.
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [deviceAddress(0, 0)], 1_000);
      await syncPass();
      const early = await coin(deviceAddress(0, 0), 30_000, '1');
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [deviceAddress(0, 3)] });
      const { id } = await device();
      const paid = await coin(deviceAddress(0, 1), 90_000, '2');
      await coin(deviceAddress(0, 3), 95_000, '3');
      const queued = await coin(deviceAddress(0, 2), 80_000, '4');
      const open = await coin(deviceAddress(1, 0), 20_000, '5');
      // One transaction of two addresses of the wallet, of which one waits for its key.
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 0, 400, 100)`,
        [REGTEST, deviceAddress(0, 0), paid],
      );
      await owner.query(`UPDATE "btc_address_transaction" SET "block_time" = now() - interval '1 day'`);
      for (const table of ['btc_utxo', 'btc_address_transaction']) {
        await owner.query(`UPDATE "${table}" SET "block_height" = NULL WHERE "txid" = $1`, [open]);
      }
      await owner.query(`UPDATE "btc_transaction" SET "block_height" = 100 WHERE "txid" <> $1`, [open]);
      await owner.query(`UPDATE "btc_transaction" SET "block_height" = 99 WHERE "txid" = $1`, [early]);
      await owner.query(`UPDATE "btc_address_transaction" SET "block_height" = 99 WHERE "txid" = $1`, [early]);
      await owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
           "amount", "fee", "destination", "status") VALUES ($1, $2, $3, '00', $4, 1, 1, 'x', 'queued')`,
        [REGTEST, 'd2'.repeat(32), OTHER, JSON.stringify([{ txid: queued, vout: 0 }])],
      );
      await owner.query(
        `UPDATE "btc_watched_address" w SET "unconfirmed_balance" = 5, "confirmed_balance" = COALESCE(
           (SELECT sum(u."value") FROM "btc_utxo" u WHERE u."address" = w."address" AND u."block_height" IS NOT NULL), 0)`,
      );
      await syncPass();
      // The gap grows by addresses no sync has read yet, and one is refused.
      await service.list(ACCOUNT);
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'history too long' WHERE "address" = $1`,
        [deviceAddress(0, 6)],
      );
      return id;
    };

    it('answer what they answer for the addresses of the wallet', async () => {
      const id = await everything();
      const addresses = (await listed(id)).addresses.map((row) => row.address);
      expect(addresses).not.toContain(deviceAddress(0, 3));
      const now = Date.now();
      for (const historyLimit of [1, 2, 100]) {
        const view = await chain().account(ACCOUNT, REGTEST, { importId: id, historyLimit }, undefined, now);
        expect(view).toEqual(await chain().account(ACCOUNT, REGTEST, { addresses, historyLimit }, undefined, now));
        expect(view.historyComplete).toBe(historyLimit === 100);
      }
      const view = await chain().account(ACCOUNT, REGTEST, { importId: id }, undefined, now);
      // Of every address but those the gap added, which no sync has read yet.
      expect(view.balance).toEqual({ confirmed: 200_000, unconfirmed: 200, total: 200_200 });
      expect(view.utxos.map((output) => output.value)).toEqual([20_000, 90_000, 30_000]);
      expect(view.history.map((entry) => entry.confirmed)).toEqual([false, true, true, true]);
      expect(view.history.map((entry) => entry.netAmount).sort()).toEqual([1_000, 1_000, 1_000, 600]);
      // At one moment: a point of the series one second later can be on the other side of a payment.
      expect(await history({ importId: id }, now)).toEqual(await history({ addresses }, now));
      // The same for a wallet with every key.
      await fillAddressKeys(owner, BITCOIN_NETWORKS.BitcoinRegtest);
      expect(await chain().account(ACCOUNT, REGTEST, { importId: id }, undefined, now)).toEqual(
        await chain().account(ACCOUNT, REGTEST, { addresses }, undefined, now),
      );
    });

    it('count a transaction once whatever height each of its addresses shows', async () => {
      const id = await everything();
      await fillAddressKeys(owner, BITCOIN_NETWORKS.BitcoinRegtest);
      const addresses = (await listed(id)).addresses.map((row) => row.address);
      const txidOf = async (address: string, except: string[] = []): Promise<string> => {
        const rows: { txid: string }[] = await owner.query(
          `SELECT "txid" FROM "btc_address_transaction" WHERE "address" = $1 AND "txid" <> ALL($2::text[])`,
          [address, except],
        );
        expect(rows).toHaveLength(1);
        return rows[0].txid;
      };
      const paid = await txidOf(deviceAddress(0, 1));
      const early = await txidOf(deviceAddress(0, 0), [paid]);
      const queued = await txidOf(deviceAddress(0, 2));
      const open = await txidOf(deviceAddress(1, 0));

      type Height = number | null;
      /** The height of a transaction, and the one each of its addresses shows. */
      type Heights = { tx: Height; rows: Height[] };
      const show = async (txid: string, at: string[], { tx, rows }: Heights) => {
        await owner.query(`UPDATE "btc_transaction" SET "block_height" = $2 WHERE "txid" = $1`, [txid, tx]);
        for (const [index, height] of rows.entries()) {
          await owner.query(
            `UPDATE "btc_address_transaction" SET "block_height" = $3 WHERE "txid" = $1 AND "address" = $2`,
            [txid, at[index], height],
          );
        }
      };
      const settled = (height: Height): Heights => ({ tx: height, rows: [height] });
      const cases: { paid: Heights; early?: Heights; queued?: Heights }[] = [
        // One address is read again, the other one is not yet, or neither is.
        { paid: { tx: 100, rows: [null, 100] } },
        { paid: { tx: 100, rows: [100, null] } },
        { paid: { tx: 98, rows: [98, null] } },
        { paid: { tx: 100, rows: [null, null] } },
        { paid: { tx: 100, rows: [null, 100] }, early: { tx: 99, rows: [null] } },
        // A reorg moved the transaction to another block, and only one address shows it there.
        ...[98, 101].flatMap((other) =>
          [100, other].flatMap((tx) => [{ paid: { tx, rows: [100, other] } }, { paid: { tx, rows: [other, 100] } }]),
        ),
        // It took the transaction out of its block.
        { paid: { tx: null, rows: [null, 100] } },
        { paid: { tx: null, rows: [101, 100] } },
        // Only an address of another wallet shows the block the transaction is in now.
        { paid: { tx: 100, rows: [100, 100] }, early: { tx: 101, rows: [99] } },
        { paid: { tx: 102, rows: [101, 100] }, early: { tx: 103, rows: [98] }, queued: { tx: 99, rows: [100] } },
        // More unconfirmed transactions than the limit.
        { paid: { tx: null, rows: [null, null] }, early: settled(null), queued: settled(null) },
      ];
      // The second tip is the highest one a reorg can still take block 98 away from.
      for (const tip of [105, 98 + MAX_REORG_DEPTH_BLOCKS - 1]) {
        await owner.query(`UPDATE "btc_chain_tip" SET "height" = $1, "node_height" = $1`, [tip]);
        for (const oldest of [null, 97]) {
          await show(open, [deviceAddress(1, 0)], settled(oldest));
          for (const heights of cases) {
            await show(paid, [deviceAddress(0, 1), deviceAddress(0, 0)], heights.paid);
            await show(early, [deviceAddress(0, 0)], heights.early ?? settled(99));
            await show(queued, [deviceAddress(0, 2)], heights.queued ?? settled(100));
            const now = Date.now();
            for (const historyLimit of [1, 2, 3, 4]) {
              const view = await chain().account(ACCOUNT, REGTEST, { importId: id, historyLimit }, undefined, now);
              const byAddress = await chain().account(ACCOUNT, REGTEST, { addresses, historyLimit }, undefined, now);
              const shape = { tip, oldest, heights, historyLimit };
              expect({ ...shape, view }).toEqual({ ...shape, view: byAddress });
              expect({ ...shape, entries: view.history.length, complete: view.historyComplete }).toEqual({
                ...shape,
                entries: historyLimit,
                complete: historyLimit === 4,
              });
            }
          }
        }
      }

      // The unconfirmed one comes after many rows without a height whose transactions are in a block by now.
      await show(open, [deviceAddress(1, 0)], settled(null));
      await show(paid, [deviceAddress(0, 1), deviceAddress(0, 0)], { tx: 100, rows: [100, 100] });
      await show(early, [deviceAddress(0, 0)], settled(99));
      await show(queued, [deviceAddress(0, 2)], settled(100));
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
           "synced_at", "unconfirmed_parents")
         SELECT $1, lpad(i::text, 64, '0'), '00', 1, 200, 150, 'confirmed', now(), false FROM generate_series(1, 50) i`,
        [REGTEST],
      );
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "key_id")
         SELECT a."blockchain", a."address", lpad(i::text, 64, '0'), 1000, 0, a."key_id"
         FROM "btc_address_transaction" a, generate_series(1, 50) i WHERE a."txid" = $1 AND a."address" = $2`,
        [queued, deviceAddress(0, 2)],
      );
      await owner.query(`UPDATE "account_wallet_address" SET "tx_count" = "tx_count" + 50 WHERE "address" = $1`, [
        deviceAddress(0, 2),
      ]);
      for (const historyLimit of [1, 2, 3]) {
        const now = Date.now();
        const view = await chain().account(ACCOUNT, REGTEST, { importId: id, historyLimit }, undefined, now);
        const byAddress = await chain().account(ACCOUNT, REGTEST, { addresses, historyLimit }, undefined, now);
        expect({ historyLimit, view }).toEqual({ historyLimit, view: byAddress });
        expect(view.history.map((entry) => entry.txid)).toContain(open);
        expect(view.history).toHaveLength(historyLimit);
      }
    }, 120_000);

    it('see nothing another account’s watch brought before the account sees the address', async () => {
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [deviceAddress(0, 0)], 1_000);
      await syncPass();
      await coin(deviceAddress(0, 0));
      await owner.query(`UPDATE "btc_watched_address" SET "confirmed_balance" = 100000`);
      const { id } = await watch();
      expect(await chain().account(ACCOUNT, REGTEST, { importId: id })).toMatchObject({
        balance: { total: 0 },
        utxos: [],
        history: [],
        complete: false,
      });
      expect((await history({ importId: id })).complete).toBe(false);
    });

    it('renew no request, which does not expire while the wallet exists', async () => {
      const id = await everything();
      await owner.query(`UPDATE "btc_address_request" SET "last_requested_at" = now() - interval '1 year'`);
      const before = await chain().account(ACCOUNT, REGTEST, { importId: id }, undefined, 0);
      expect(before.balance.confirmed).toBe(200_000);
      expect(
        await owner.query(
          `SELECT count(*)::int AS "renewed" FROM "btc_address_request"
           WHERE "last_requested_at" > now() - interval '1 day'`,
        ),
      ).toEqual([{ renewed: 0 }]);
    });

    it('know no other script type, no other blockchain and no wallet deleted meanwhile', async () => {
      const { id } = await device();
      const missing = '404 DescriptorNotRegistered';
      expect(await failure(chain().account(ACCOUNT, REGTEST, { importId: id, scriptType: 'tr' }))).toBe(missing);
      expect(await failure(chain().account(ACCOUNT, 'BitcoinTestnet4', { importId: id }))).toBe(missing);
      expect((await chain().account(ACCOUNT, REGTEST, { importId: id, scriptType: 'wpkh' })).complete).toBe(true);
      const xpub = { id: randomUUID(), blockchain: REGTEST, scriptType: 'wpkh' as const, keyId: randomUUID() };
      expect(
        await failure(
          walletReads(new ChainStore(api), REGTEST, ACCOUNT, PASSKEY_WALLET, {
            stored: { xpub },
            given: null,
            fresh: new Set(),
          }),
        ),
      ).toBe(missing);
    });
  });

  describe('the answer of a proof, before the jobs of the sync service ran', () => {
    const used = 130;

    it('derives no more than its bound, tells that the wallet is read, and is completed by the job', async () => {
      const held = Array.from({ length: used }, (_v, index) => deviceAddress(0, index));
      const { id } = await watch();
      await owner.query(`DELETE FROM "account_wallet_address"`);
      for (let start = 0; start < used; start += 50) {
        await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: held.slice(start, start + 50) });
      }
      for (const [index, address] of held.entries()) {
        await owner.query(
          `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
           VALUES ($1, $2, $3, 1000, 0, 100)`,
          [REGTEST, address, index.toString(16).padStart(64, 'a')],
        );
      }
      await syncPass();
      const body = await proof(ACCOUNT, id);
      const topUp = jest.spyOn(store, 'topUpXpubWallets');
      const derive = jest.spyOn(walletDescriptor, 'deriveAddress');
      const answer = await service.bindDevice(ACCOUNT, id, body);
      expect(topUp).not.toHaveBeenCalled();
      // The key of the proof is one of them.
      expect(derive.mock.calls.length).toBeLessThanOrEqual(MOST_LACKING + 1);
      topUp.mockRestore();
      derive.mockRestore();
      expect(answer).toMatchObject({
        id,
        device: { bound: true },
        watchOnly: false,
        spendableScriptTypes: ['wpkh'],
        syncState: 'syncing',
        receive: null,
        receiveMissing: 'scanning',
      });
      await extendWalletGaps(syncDb, REGTEST);
      await syncPass();
      const complete = await listed(id);
      expect(complete).toMatchObject({
        syncState: 'synced',
        receive: { index: used, address: deviceAddress(0, used) },
        receiveMissing: null,
      });
      expect(Object.keys(answer).sort()).toEqual(Object.keys(complete).sort());
    }, 60_000);

    it('is syncing while the wallet lacks an address, and names the address a list would', async () => {
      const { id } = await watch();
      await syncPass();
      const { receive } = await listed(id);
      await transaction(deviceAddress(0, 0), 'a0'.repeat(32));
      const answer = await bind(ACCOUNT, id);
      expect(receive).toMatchObject({ index: 0 });
      expect(answer).toMatchObject({ syncState: 'syncing', receive: { index: 1, address: deviceAddress(0, 1) } });
      expect(answer.addresses).toHaveLength(2 * XPUB_GAP_LIMIT);
      await extendWalletGaps(syncDb, REGTEST);
      await syncPass();
      const complete = await listed(id);
      expect(complete).toMatchObject({ syncState: 'synced', receive: answer.receive });
      expect(complete.addresses).toHaveLength(2 * XPUB_GAP_LIMIT + 1);
    });
  });

  describe('the receive address of the list', () => {
    const receive = async (id: string) => {
      const { receive: address, receiveMissing } = await listed(id);
      return address ? address.index : receiveMissing;
    };

    it('is named once the first scan ended and stays named while a grown gap syncs', async () => {
      const { id } = await watch();
      expect(await receive(id)).toBe('scanning');
      await syncPass();
      expect((await listed(id)).receive).toEqual({ index: 0, address: CORE.addresses[0][0] });
      const [{ scannedAt }] = await owner.query(`SELECT "scanned_at" AS "scannedAt" FROM "account_wallet"`);
      expect(scannedAt).toBeInstanceOf(Date);
      await transaction(deviceAddress(0, 0), 'a0'.repeat(32));
      const grown = await listed(id);
      expect(grown.syncState).toBe('syncing');
      expect(grown.receive).toEqual({ index: 1, address: CORE.addresses[0][1] });
      expect(grown.addresses.filter((row) => row.used).map((row) => row.address)).toEqual([deviceAddress(0, 0)]);
      expect((await owner.query(`SELECT "scanned_at" AS "scannedAt" FROM "account_wallet"`))[0].scannedAt).toEqual(
        scannedAt,
      );
    });

    it('is not named for a wallet that was used before while its first scan runs', async () => {
      const { id } = await watch();
      await syncPass();
      await transaction(deviceAddress(0, 5), 'a5'.repeat(32));
      expect(await receive(id)).toBe('scanning');
      await syncPass();
      expect(await receive(id)).toBe(6);
    });

    it('moves past transactions in the mempool and out of order, and back after a replaced payment', async () => {
      const { id } = await watch();
      await syncPass();
      await listed(id);
      await transaction(deviceAddress(0, 3), 'a3'.repeat(32), null);
      expect(await receive(id)).toBe(4);
      await transaction(deviceAddress(0, 1), 'a1'.repeat(32));
      expect(await receive(id)).toBe(4);
      // The payment in the mempool was replaced: the sync service deletes its row.
      await owner.query(`DELETE FROM "btc_address_transaction" WHERE "address" = $1`, [deviceAddress(0, 3)]);
      await written(deviceAddress(0, 3));
      expect(await receive(id)).toBe(2);
    });

    it('counts an address another wallet of the account holds', async () => {
      await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: [deviceAddress(0, 0)] });
      const { id } = await watch();
      await syncPass();
      const view = await listed(id);
      expect(view.addresses.some((row) => row.address === deviceAddress(0, 0))).toBe(false);
      expect(view.receive).toEqual({ index: 0, address: deviceAddress(0, 0) });
      await transaction(deviceAddress(0, 0), 'a0'.repeat(32));
      expect(await receive(id)).toBe(1);
    });

    it('names no address the cap of requested addresses stops', async () => {
      const { id } = await watch();
      await syncPass();
      await listed(id);
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT $1, $2, 'filler-' || n FROM generate_series(1, $3::int) AS n`,
        [REGTEST, ACCOUNT, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 2 * XPUB_GAP_LIMIT],
      );
      await transaction(deviceAddress(0, 18), 'b8'.repeat(32));
      expect(await listed(id)).toMatchObject({ receive: { index: 19 }, syncState: 'error' });
      await transaction(deviceAddress(0, 19), 'b9'.repeat(32));
      expect(await receive(id)).toBe('address-cap');
      // A proof lifts the cap for the wallet.
      await bind(ACCOUNT, id);
      expect(await receive(id)).toBe(20);
    });

    it('answers sync-error for a failed read, of a bound wallet also before its first sync', async () => {
      const { id } = await watch();
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'timeout'`);
      expect(await receive(id)).toBe('scanning');
      await bind(ACCOUNT, id);
      expect(await receive(id)).toBe('sync-error');
      await syncPass();
      expect(await receive(id)).toBe(0);
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'error' WHERE "address" = $1`, [
        deviceAddress(0, 7),
      ]);
      expect(await receive(id)).toBe('sync-error');
    });

    /** The payment to `address` was replaced or dropped: the sync service deletes its row. */
    const gone = async (address: string) => {
      await owner.query(`DELETE FROM "btc_address_transaction" WHERE "address" = $1`, [address]);
      await written(address);
    };

    const failed = (address: string, reason = 'timeout') =>
      owner.query(`UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = $2 WHERE "address" = $1`, [
        address,
        reason,
      ]);

    const holding = (account: string, ...addresses: string[]) =>
      service.createAddressWallet(account, { blockchain: REGTEST, addresses });

    it('goes on counting an address of another wallet behind the gap a replaced payment leaves', async () => {
      const [replaced, elsewhere] = [deviceAddress(0, XPUB_GAP_LIMIT - 1), deviceAddress(0, XPUB_GAP_LIMIT)];
      const other = await holding(ACCOUNT, elsewhere);
      const { id } = await device();
      await transaction(elsewhere, 'b0'.repeat(32));
      // Beyond the 20 addresses after the last used one no address is looked for.
      expect(await receive(id)).toBe(0);
      await transaction(replaced, 'b9'.repeat(32), null);
      expect(await receive(id)).toBe(21);
      await syncPass();
      await gone(replaced);
      expect(await receive(id)).toBe(21);
      await syncPass();
      expect(await receive(id)).toBe(21);
      // Once the other wallet is gone, the address comes to this one, though it lies behind the gap.
      await service.remove(ACCOUNT, other.id);
      const alone = await listed(id);
      expect(alone.receive).toEqual({ index: 21, address: deviceAddress(0, 21) });
      expect(alone.addresses.find((row) => row.address === elsewhere)).toMatchObject({ index: 20, used: true });
      const indexes = alone.addresses.filter((row) => row.chain === 0).map((row) => row.index);
      expect(indexes).toEqual(Array.from({ length: 2 * XPUB_GAP_LIMIT + 1 }, (_v, index) => index));
    });

    it('counts an address of another wallet at the last index of the gap', async () => {
      const last = deviceAddress(0, XPUB_GAP_LIMIT - 1);
      await holding(ACCOUNT, last);
      const { id } = await device();
      await transaction(last, 'b9'.repeat(32));
      expect(await receive(id)).toBe(20);
      await gone(last);
      expect(await receive(id)).toBe(0);
    });

    it('goes back with a replacement at the highest index alone, and with a transaction a reorg removes', async () => {
      const { id } = await device();
      await transaction(deviceAddress(0, 2), 'a2'.repeat(32), null);
      await transaction(deviceAddress(0, 4), 'a4'.repeat(32));
      await transaction(deviceAddress(0, 7), 'a7'.repeat(32));
      await syncPass();
      expect(await receive(id)).toBe(8);
      await gone(deviceAddress(0, 2));
      expect(await receive(id)).toBe(8);
      // Back in the mempool after the reorg it still counts, until it is dropped.
      await owner.query(`UPDATE "btc_address_transaction" SET "block_height" = NULL WHERE "address" = $1`, [
        deviceAddress(0, 7),
      ]);
      await written(deviceAddress(0, 7));
      expect(await receive(id)).toBe(8);
      await gone(deviceAddress(0, 7));
      expect(await receive(id)).toBe(5);
    });

    it('does not count an address another account uses until this one sees the transaction', async () => {
      const far = deviceAddress(0, XPUB_GAP_LIMIT + 4);
      await holding(OTHER, far, deviceAddress(0, 3));
      await syncPass();
      await transaction(far, 'b4'.repeat(32));
      await transaction(deviceAddress(0, 3), 'a3'.repeat(32));
      const { id } = await watch();
      expect(await receive(id)).toBe('scanning');
      await syncPass();
      // It asked for the address 3 itself and sees it now; the far one stays the other account's alone.
      expect(await receive(id)).toBe('scanning');
      await syncPass();
      expect(await receive(id)).toBe(4);
      await gone(deviceAddress(0, 3));
      expect(await receive(id)).toBe(0);
    });

    it('answers sync-error for a failed read at any index and of the change chain, until it is read again', async () => {
      const { id } = await device();
      await transaction(deviceAddress(0, 6), 'a6'.repeat(32));
      await syncPass();
      expect(await receive(id)).toBe(7);
      for (const address of [deviceAddress(0, 5), deviceAddress(0, 6), deviceAddress(1, 3)]) {
        await failed(address);
        expect(await listed(id)).toMatchObject({ receive: null, receiveMissing: 'sync-error', syncState: 'error' });
        await syncPass();
        expect(await receive(id)).toBe(7);
      }
      // One refused for its long history is read no more.
      await failed(deviceAddress(0, 1), 'history too long');
      expect(await receive(id)).toBe('sync-error');
    });

    it('answers sync-error also where the cap stops the wallet, and the cap once the address is read', async () => {
      const { id } = await watch();
      await syncPass();
      await listed(id);
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT $1, $2, 'filler-' || n FROM generate_series(1, $3::int) AS n`,
        [REGTEST, ACCOUNT, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 2 * XPUB_GAP_LIMIT],
      );
      await transaction(deviceAddress(0, 19), 'b9'.repeat(32));
      expect(await receive(id)).toBe('address-cap');
      await failed(deviceAddress(0, 5));
      expect(await receive(id)).toBe('sync-error');
      await syncPass();
      expect(await receive(id)).toBe('address-cap');
      await owner.query(`DELETE FROM "btc_address_request" WHERE "address" LIKE 'filler-%'`);
      expect(await receive(id)).toBe(20);
    });

    it('answers sync-error for a failed read of a change address another wallet of the account holds', async () => {
      const [change, foreign] = [deviceAddress(1, 3), deviceAddress(1, 4)];
      await holding(ACCOUNT, change);
      await holding(OTHER, foreign);
      const { id } = await device();
      expect(await receive(id)).toBe(0);
      await failed(change);
      expect(await receive(id)).toBe('sync-error');
      await syncPass();
      expect(await receive(id)).toBe(0);
    });

    it('derives each address once per request, also where other wallets of the account hold them', async () => {
      const held = Array.from({ length: 60 }, (_v, index) => deviceAddress(0, index));
      await holding(ACCOUNT, ...held.slice(0, 50));
      await holding(ACCOUNT, ...held.slice(50), deviceAddress(1, 3));
      for (const [index, address] of held.entries()) {
        await transaction(address, index.toString(16).padStart(64, 'a'));
      }
      await syncPass();
      await owner.query(
        `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
         VALUES ('btc', 'chf', '1w', now() - interval '1 hour', 50000, now()) ON CONFLICT DO NOTHING`,
      );
      const derived = async (work: () => Promise<unknown>): Promise<string[]> => {
        const derive = jest.spyOn(walletDescriptor, 'deriveAddress');
        await work();
        const calls = derive.mock.calls.map(([, chain, index]) => `${chain}/${index}`);
        derive.mockRestore();
        return calls.sort();
      };
      const indexes = (chain: number, length: number) => Array.from({ length }, (_v, index) => `${chain}/${index}`);

      let id = '';
      const added = await derived(async () => ({ id } = await watch()));
      expect(added).toEqual([...indexes(0, 80), ...indexes(1, 20)].sort());
      const body = await proof(ACCOUNT, id);
      const accounts = new ChainService(config, new ChainStore(api), allFamiliesOn());
      const balances = new ChainBalanceHistoryService(config, new ChainStore(api));
      const history = { importId: id, currency: 'chf', period: '1w' };
      const requests: [string, () => Promise<unknown>][] = [
        ['GET wallets', () => service.list(ACCOUNT)],
        ['POST device', () => service.bindDevice(ACCOUNT, id, body)],
        ['GET wallets, bound', () => service.list(ACCOUNT)],
        ['POST account', () => accounts.account(ACCOUNT, REGTEST, { importId: id })],
        ['POST balance-history', () => balances.balanceHistory(ACCOUNT, REGTEST, history)],
        ['the top-up of POST prepare', () => new BitcoinSendStore(api).deviceState(ACCOUNT, id, DESTINATION)],
      ];
      const lacking = [...indexes(0, 60), '1/3'].sort();
      for (const [name, request] of requests) {
        expect([name, await derived(request)]).toEqual([name, lacking]);
      }
      await syncPass();
      expect((await listed(id)).receive).toEqual({ index: 60, address: deviceAddress(0, 60) });
    });

    it('is a part of an xpub wallet alone', async () => {
      const address = await service.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [p2wpkh(31, REGTEST_PARAMS)],
      });
      for (const item of (await service.list(ACCOUNT)).items) {
        expect(item).not.toHaveProperty('receive');
        expect(item).not.toHaveProperty('receiveMissing');
        expect(item).not.toHaveProperty('device');
      }
      expect(address.addresses[0]).not.toHaveProperty('used');
    });
  });
});
