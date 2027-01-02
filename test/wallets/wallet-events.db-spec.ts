import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../../src/bitcoin/bitcoin-limits';
import { BITCOIN_NETWORKS, REGTEST_PARAMS, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { BitcoinPrepareRequestDto } from '../../src/bitcoin/bitcoin-prepare.dto';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { ChainService } from '../../src/bitcoin/chain/chain.service';
import { ChainStore, XpubWallet } from '../../src/bitcoin/chain/chain.store';
import { txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { WALLET_FEATURES, WalletFeature, WalletFeatures } from '../../src/config/wallet-features';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { EncryptedSecretStore } from '../../src/encrypted-secret/encrypted-secret.store';
import { WALLETS_AT_ONCE } from '../../src/migrations/1799470000000-DeviceAccounts';
import { presentKeyWork, syncAddressKeys } from '../../src/sync/bitcoin/address-keys';
import { CONTROL_SCRIPTHASH } from '../../src/sync/bitcoin/bitcoin-chain-sync';
import { bitcoinModule } from '../../src/sync/bitcoin/bitcoin-module';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { HistoryItem, electrumStatus, parseHeader, scripthash } from '../../src/sync/bitcoin/chain-data';
import { socketConnector } from '../../src/sync/bitcoin/electrum-client';
import { presentReleaseWork, releaseBoundKeys } from '../../src/sync/bitcoin/key-releases';
import { extendWalletGaps, presentGapWork } from '../../src/sync/bitcoin/wallet-gaps';
import { readSyncConfig } from '../../src/sync/config';
import { SyncDatabase } from '../../src/sync/database';
import { ListenClientFactory } from '../../src/sync/database-listener';
import { JobRunner } from '../../src/sync/job-runner';
import { JobStateStore } from '../../src/sync/job-state.store';
import { SyncMetrics } from '../../src/sync/metrics';
import { WalletView, WalletsService } from '../../src/wallets/wallets.service';
import { WalletsStore } from '../../src/wallets/wallets.store';
import { p2wpkh } from '../bitcoin-fixtures';
import { DESTINATION, previousTransaction } from '../bitcoin-service.fixtures';
import { b64, payload, slot, uuid } from '../encrypted-secret/fixtures';
import { pollUntil } from '../support/poll';
import { fundingTx, makeChain } from '../sync/support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { ElectrumMock } from '../sync/support/electrum-mock';
import { FakeListenClient, MemoryLogger } from '../sync/support/fakes';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { lifetimesWith } from '../wallet-lifetimes.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';
import { CORE, deviceAddress, deviceKey, signMessage, syncWrites } from './device.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const OTHER = '00000000-0000-4000-8000-0000000000e2';
const THIRD = '00000000-0000-4000-8000-0000000000e3';
const REGTEST = 'BitcoinRegtest';
const network = BITCOIN_NETWORKS.BitcoinRegtest;
/** The genesis block header of Bitcoin Core's regtest. */
const REGTEST_GENESIS_HEX =
  '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4adae5494dffff7f2002000000';

const LIVE = 'wallet_account_changed';
const MARKERS = 'wallet_events_test_marker';
/** The channels that wake the jobs of the sync service. */
const WORK = ['btc_address_requested', 'btc_outgoing', 'btc_wallet_keys', 'btc_wallet_gaps', 'btc_key_releases'];

const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

/**
 * CONTRIBUTING.md, "Hard rule": what an answer about a wallet shows changes with an event for every account that sees it,
 * sent by the transaction that changes it, and what leaves work for the sync service wakes the job that does it. Written
 * with the real services, stores and jobs under their database roles; a second connection listens.
 */
describe('the events of the wallets (Postgres)', () => {
  let owner: DataSource;
  let api: DataSource;
  let syncDb: SyncDatabase;
  let listen: Client;
  let service: WalletsService;
  let send: BitcoinSendService;
  let received: { channel: string; payload: string }[] = [];
  let markersSent = 0;
  let lastMarker = 0;
  /** Called for every live event, as an app would. */
  let onLive: (account: string) => void = () => undefined;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    syncDb = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    service = new WalletsService(
      config,
      allFamiliesOn(),
      new WalletsStore(api),
      new EncryptedSecretStore(api),
      featuresWith({ walletNames: false }),
      allNetworksOn(),
      lifetimesWith({}),
    );
    const off = Object.fromEntries(WALLET_FEATURES.map((feature) => [feature, false]));
    send = new BitcoinSendService(
      config,
      new BitcoinSendStore(api),
      new WalletFeatures({ ...(off as Record<WalletFeature, boolean>), hardwareWallets: true }),
    );
    listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ channel, payload = '' }) => {
      if (channel === MARKERS) {
        lastMarker = Number(payload);
        return;
      }
      received.push({ channel, payload });
      if (channel === LIVE) {
        onLive(payload.split(':')[0]);
      }
    });
    for (const channel of [LIVE, MARKERS, ...WORK]) {
      await listen.query(`LISTEN "${channel}"`);
    }
  }, 60_000);

  afterAll(async () => {
    await listen?.end();
    await syncDb?.close();
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    onLive = () => undefined;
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
      'btc_block',
      'btc_chain_tip',
      'account_key_address',
      'account_gap_work',
      'address_request_work',
      'key_release_work',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2), ($3)`, [ACCOUNT, OTHER, THIRD]);
    await owner.query(`INSERT INTO "btc_chain_tip" VALUES ($1, 105, 'h', 105, now())`, [REGTEST]);
  });

  /** Waits until the notifications of every committed write arrived: Postgres delivers them in the order of the commits. */
  async function settle(): Promise<void> {
    const marker = ++markersSent;
    await listen.query('SELECT pg_notify($1, $2)', [MARKERS, String(marker)]);
    await pollUntil(() => lastMarker >= marker);
  }

  /** The notifications `write` caused, in order; each of a job once per channel and blockchain. */
  async function notified(write: () => Promise<unknown>): Promise<{ live: string[]; work: string[] }> {
    await settle();
    received = [];
    await write();
    await settle();
    return {
      live: received.filter(({ channel }) => channel === LIVE).map(({ payload }) => payload),
      work: [
        ...new Set(
          received
            .filter(({ channel }) => channel !== LIVE)
            .map(({ channel, payload }) => `${channel} ${payload.split(':')[0]}`),
        ),
      ],
    };
  }

  /** The ids of the work there is, per channel, as the notification of its transaction has to name it. */
  async function present(): Promise<Record<string, string[]>> {
    const requests = await owner.query(`SELECT "id" FROM "address_request_work" WHERE "blockchain" = $1`, [REGTEST]);
    return {
      btc_address_requested: requests.map(({ id }: { id: string }) => id).sort(),
      btc_wallet_keys: (await presentKeyWork(syncDb, REGTEST)).sort(),
      btc_wallet_gaps: (await presentGapWork(syncDb, REGTEST)).sort(),
      btc_key_releases: (await presentReleaseWork(syncDb, REGTEST)).sort(),
    };
  }

  /** The ids the last {@link notified} write named on a channel. */
  const named = (channel: string): string[] =>
    received.filter((each) => each.channel === channel).map(({ payload }) => payload.slice(REGTEST.length + 1));

  const chain = (...accounts: string[]) => accounts.map((account) => `${account}:chain`);

  const watch = async (account = ACCOUNT): Promise<string> =>
    (await service.createDescriptorWallet(account, { blockchain: REGTEST, descriptor: CORE.descriptor })).wallet.id;

  const listed = async (id: string, account = ACCOUNT): Promise<WalletView> =>
    (await service.list(account)).items.find((item) => item.id === id) as WalletView;

  const proof = async (account: string, id: string) => {
    const { challengeId, message } = await service.deviceChallenge(account, id);
    return { challengeId, signature: signMessage(deviceKey(0, 0).privateKey, message) };
  };

  /** One coin on the address, and a sync of every watched address after it. */
  const fund = async (address: string, value = 100_000): Promise<void> => {
    const raw = previousTransaction(value, '4', address);
    const txid = txidFromSerialization(raw);
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at")
       VALUES ($1, $2, $3, 1, 'confirmed', now())`,
      [REGTEST, txid, raw.toString('hex')],
    );
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
       VALUES ($1, $2, 0, $3, $4, $5, 100, now())`,
      [REGTEST, txid, address, value, Buffer.from(decodeWalletAddress(network, address).script).toString('hex')],
    );
    await owner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
       VALUES ($1, $2, $3, $4, 0, 100)`,
      [REGTEST, address, txid, value],
    );
    await syncWrites(owner, true);
    // The gap behind the used address, synced as well.
    await service.list(ACCOUNT);
    await service.list(OTHER);
    await syncWrites(owner, true);
  };

  const payment = (from: Record<string, unknown>) =>
    ({ destination: DESTINATION, amount: '40000', feeRateSatPerVb: 2, ...from }) as unknown as BitcoinPrepareRequestDto;

  const ofWallet = (importId: string) => payment({ importId, bip32Derivation: true });

  const ofAddress = (address: string) => payment({ addresses: [address], changeAddress: p2wpkh(40, REGTEST_PARAMS) });

  /** A watched, bound, funded and synced device account. */
  const funded = async (): Promise<string> => {
    const id = await watch();
    await service.bindDevice(ACCOUNT, id, await proof(ACCOUNT, id));
    await fund(deviceAddress(0, 0));
    return id;
  };

  describe('of a wallet and its binding', () => {
    it('tell the account of a wallet that comes and wake the jobs that read its addresses and look at its gap', async () => {
      const { live, work } = await notified(() => watch());
      expect(new Set(live)).toEqual(new Set(chain(ACCOUNT)));
      expect(new Set(work)).toEqual(new Set([`btc_address_requested ${REGTEST}`, `btc_wallet_gaps ${REGTEST}`]));
    });

    it('tell the account of its proof, once, and nobody of a refused one', async () => {
      const id = await watch();
      await syncWrites(owner, true);
      const body = await proof(ACCOUNT, id);
      const refused = await notified(() =>
        service.bindDevice(ACCOUNT, id, { ...body, signature: 'nothing' }).catch(() => undefined),
      );
      expect(refused).toEqual({ live: [], work: [] });
      expect(await listed(id)).toMatchObject({ device: { bound: false }, spendableScriptTypes: [] });
      const bound = await notified(() => service.bindDevice(ACCOUNT, id, body));
      // Its addresses leave the count of the cap, so the wallets of the account may have room.
      // And the payments others prepared from its key end.
      expect(bound).toEqual({
        live: chain(ACCOUNT),
        work: [`btc_key_releases ${REGTEST}`, `btc_wallet_gaps ${REGTEST}`],
      });
      expect(await listed(id)).toMatchObject({ device: { bound: true }, spendableScriptTypes: ['wpkh'] });
    });

    it('tell the old and the new holder of a move, once each, whatever else it ends', async () => {
      const id = await funded();
      await send.prepare(ACCOUNT, REGTEST, ofWallet(id));
      const other = await watch(OTHER);
      await syncWrites(owner, true);
      // The gap behind the used address is there already, so the proof adds no window with an event of its own.
      await listed(other, OTHER);
      await syncWrites(owner, true);
      const body = await proof(OTHER, other);
      const { live } = await notified(() => service.bindDevice(OTHER, other, body));
      expect([...live].sort()).toEqual(chain(ACCOUNT, OTHER));
      expect((await listed(id)).device).toEqual({ bound: false });
    });

    it('tell the account of the removal of a bound wallet, once, and wake the job that ends what it blocked', async () => {
      const id = await watch();
      await service.bindDevice(ACCOUNT, id, await proof(ACCOUNT, id));
      const { live, work } = await notified(() => service.remove(ACCOUNT, id));
      expect(live).toEqual(chain(ACCOUNT));
      expect(work).toContain(`btc_key_releases ${REGTEST}`);
      // A wallet without a binding blocked nothing.
      const other = await watch(OTHER);
      expect((await notified(() => service.remove(OTHER, other))).work).not.toContain(`btc_key_releases ${REGTEST}`);
    });

    it('come with the address a removed wallet leaves to the key, without a read, in the transaction that removes it', async () => {
      const first = await service.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [deviceAddress(0, 3)],
      });
      await owner.query(
        `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
         VALUES ($1, 'Y3JlZGVudGlhbA', 'pk', 'handle')`,
        [ACCOUNT],
      );
      const second = uuid('d', 4);
      await service.createPrivateKeyWallet(ACCOUNT, {
        id: second,
        payload: payload({ ciphertext: b64(40, 1) }),
        slots: [slot({ id: uuid('e', 4) })],
        blockchain: REGTEST,
        publicKey: Buffer.from(deviceKey(0, 4).publicKey).toString('hex'),
      });
      const id = await watch();
      const indexes = async () =>
        (
          await owner.query(
            `SELECT "derivation_index" AS "index" FROM "account_wallet_address"
             WHERE "wallet_id" = $1 AND "chain" = 0 AND "derivation_index" IN (3, 4) ORDER BY 1`,
            [id],
          )
        ).map((row: { index: number }) => row.index);
      expect(await indexes()).toEqual([]);
      /** The removal by a wallet-api that stops right after the commit: no statement of its own comes after it. */
      const stopped = async (wallet: string) => {
        const [transaction, query] = [api.transaction.bind(api), api.query.bind(api)];
        let ended = false;
        const spies = [
          jest.spyOn(api, 'transaction').mockImplementation((async (work: never) => {
            const result = await transaction(work);
            ended = true;
            return result;
          }) as never),
          jest.spyOn(api, 'query').mockImplementation(async (sql: string, params?: unknown[]) => {
            if (ended) {
              throw new Error('stopped');
            }
            return query(sql, params);
          }),
        ];
        await service.remove(ACCOUNT, wallet).catch(() => undefined);
        spies.forEach((spy) => spy.mockRestore());
      };
      for (const [wallet, expected] of [
        [first.id, [3]],
        [second, [3, 4]],
      ] as const) {
        expect(await notified(() => stopped(wallet))).toEqual({
          live: chain(ACCOUNT),
          work: [`btc_wallet_gaps ${REGTEST}`],
        });
        expect((await notified(() => extendWalletGaps(syncDb, REGTEST))).live).toEqual(chain(ACCOUNT));
        expect(await indexes()).toEqual(expected);
      }
      expect((await listed(id)).addresses).toHaveLength(40);
      // A wallet whose addresses no key of the account derives leaves nothing to add.
      const strange = await service.createAddressWallet(ACCOUNT, {
        blockchain: REGTEST,
        addresses: [p2wpkh(41, REGTEST_PARAMS)],
      });
      await service.remove(ACCOUNT, strange.id);
      expect(await notified(() => extendWalletGaps(syncDb, REGTEST))).toEqual({ live: [], work: [] });
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });

    it('come with the addresses a removed wallet leaves to a key that held none itself', async () => {
      const all = [0, 1].flatMap((side) => Array.from({ length: 20 }, (_v, index) => deviceAddress(side, index)));
      const held = await service.createAddressWallet(ACCOUNT, { blockchain: REGTEST, addresses: all });
      const id = await watch();
      const own = () => owner.query(`SELECT 1 FROM "account_wallet_address" WHERE "wallet_id" = $1`, [id]);
      expect(await own()).toHaveLength(0);
      expect((await notified(() => service.remove(ACCOUNT, held.id))).live).toEqual(chain(ACCOUNT));
      expect((await notified(() => extendWalletGaps(syncDb, REGTEST))).live).toEqual(chain(ACCOUNT));
      expect(await own()).toHaveLength(40);
    });

    it('tell nobody of a change that rolls back', async () => {
      const id = await funded();
      const change = (end: 'commit' | 'rollback') =>
        api
          .transaction(async (tx) => {
            await tx.query(`UPDATE "account_wallet_binding" SET "bound_at" = now() WHERE "wallet_id" = $1`, [id]);
            if (end === 'rollback') {
              throw new Error('abort');
            }
          })
          .catch(() => undefined);
      expect((await notified(() => change('rollback'))).live).toEqual([]);
      expect((await notified(() => change('commit'))).live).toEqual(chain(ACCOUNT));
    });
  });

  describe('of the work of the jobs', () => {
    it('name every single row of it, whichever change left it', async () => {
      const follow = async () => {
        await owner.query(`DELETE FROM "address_request_work"`);
        await syncAddressKeys(syncDb, network);
        await extendWalletGaps(syncDb, REGTEST);
        // The requests the job of the gaps made.
        await owner.query(`DELETE FROM "address_request_work"`);
        await extendWalletGaps(syncDb, REGTEST);
        await releaseBoundKeys(syncDb, REGTEST);
        expect(await present()).toEqual({
          btc_address_requested: [],
          btc_wallet_keys: [],
          btc_wallet_gaps: [],
          btc_key_releases: [],
        });
      };
      /** Every row `write` left is named; answers how many there are per channel. */
      const left = async (write: () => Promise<unknown>): Promise<number[]> => {
        await notified(write);
        const rows = await present();
        for (const [channel, ids] of Object.entries(rows)) {
          expect(named(channel)).toEqual(expect.arrayContaining(ids));
        }
        await follow();
        return Object.values(rows).map((ids) => ids.length);
      };
      let id = '';
      // A request, and the new wallet.
      expect(
        await left(async () => {
          id = await watch();
        }),
      ).toEqual([expect.any(Number), 0, 1, 0]);
      await syncWrites(owner, true);
      await follow();
      // The proof leaves work for the account and for the key.
      const body = await proof(ACCOUNT, id);
      const [, , gaps, releases] = await left(() => service.bindDevice(ACCOUNT, id, body));
      expect(gaps).toBeGreaterThan(0);
      expect(releases).toBe(1);
      // An address gets its first transaction, and a sync of an earlier image takes the keys of two.
      await notified(() => fund(deviceAddress(0, 0)));
      const marks = await owner.query(
        `SELECT "gaps_left" AS "id" FROM "btc_watched_address" WHERE "gaps_left" IS NOT NULL`,
      );
      expect(marks.length).toBeGreaterThan(0);
      expect(named('btc_wallet_gaps')).toEqual(expect.arrayContaining(marks.map((row: { id: string }) => row.id)));
      await follow();
      const [, keys] = await left(() =>
        owner.query(
          `UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = clock_timestamp() + interval '1 second'
           WHERE "address" = ANY($1)`,
          [[deviceAddress(0, 0), deviceAddress(0, 1)]],
        ),
      );
      expect(keys).toBeGreaterThan(0);
      // An expired request that starts again.
      const again = () =>
        api.query(`UPDATE "btc_address_request" SET "first_requested_at" = clock_timestamp() WHERE "address" = $1`, [
          deviceAddress(0, 0),
        ]);
      expect((await left(again))[0]).toBe(1);
      // The removal of the binding, as the proof.
      expect((await left(() => service.remove(ACCOUNT, id)))[3]).toBe(1);
    }, 60_000);
  });

  describe('of a prepared payment', () => {
    it('tell the account when it is prepared, replaced and cancelled', async () => {
      const id = await funded();
      expect((await notified(() => send.prepare(ACCOUNT, REGTEST, ofWallet(id)))).live).toEqual(chain(ACCOUNT));
      const [{ prepareId }] = await owner.query(
        `SELECT "id" AS "prepareId" FROM "bitcoin_prepared_payment" WHERE "expires_at" > now()`,
      );
      expect((await notified(() => send.cancel(ACCOUNT, REGTEST, prepareId))).live).toEqual(chain(ACCOUNT));
      expect((await notified(() => send.cancel(ACCOUNT, REGTEST, prepareId).catch(() => undefined))).live).toEqual([]);
    });

    it('tell every account whose payment the job ends that a proof wakes', async () => {
      const address = deviceAddress(0, 0);
      const id = await watch();
      await service.createAddressWallet(THIRD, { blockchain: REGTEST, addresses: [address] });
      await fund(address);
      await send.prepare(THIRD, REGTEST, ofAddress(address));
      const body = await proof(ACCOUNT, id);
      const bound = await notified(() => service.bindDevice(ACCOUNT, id, body));
      expect(bound.live).toEqual(chain(ACCOUNT));
      expect(bound.work).toContain(`btc_key_releases ${REGTEST}`);
      expect((await notified(() => releaseBoundKeys(syncDb, REGTEST))).live).toEqual(chain(THIRD));
      expect((await notified(() => releaseBoundKeys(syncDb, REGTEST))).live).toEqual([]);
    });
  });

  describe('of an address many wallets hold', () => {
    it('tell the account whose copy waited once its copy is written, after a reload in between', async () => {
      const accounts: string[] = (
        await owner.query(
          `INSERT INTO "wallet_account" ("id") SELECT gen_random_uuid() FROM generate_series(0, $1::int) RETURNING "id"`,
          [WALLETS_AT_ONCE],
        )
      ).map((row: { id: string }) => row.id);
      const wallets = new Map<string, string>();
      for (const account of accounts) {
        wallets.set(account, await watch(account));
      }
      await syncWrites(owner, true);
      await syncAddressKeys(syncDb, network);
      const waiting = async (): Promise<string[]> =>
        (
          await owner.query(
            `SELECT "wallet_account_id" AS "id" FROM "account_wallet_address"
             WHERE "address" = $1 AND ("sync_state" <> 'synced' OR "used" IS DISTINCT FROM $2)`,
            [deviceAddress(0, 0), true],
          )
        ).map((row: { id: string }) => row.id);
      // Every copy is synced, so what comes now is a change of all of them.
      expect(
        await owner.query(`SELECT 1 FROM "account_wallet_address" WHERE "sync_state" <> 'synced' LIMIT 1`),
      ).toEqual([]);
      expect(await waiting()).toHaveLength(accounts.length);

      const txid = 'ab'.repeat(32);
      const block = { blockHeight: 100, blockTime: new Date(0) };
      const change = await notified(() =>
        new BitcoinStore(syncDb, REGTEST).saveAddressSync({
          address: deviceAddress(0, 0),
          electrumStatus: 'changed',
          tipHeight: 105,
          confirmedBalance: 1_000n,
          unconfirmedBalance: 0n,
          transactions: [{ ...block, txid, rawHex: '00', blockHash: 'h', fee: 1n, vsize: 1 }],
          addressTransactions: [{ ...block, txid, received: 1_000n, sent: 0n }],
          utxos: [{ txid, vout: 0, value: 1_000n, script: '00', blockHeight: 100, spentByTxid: null }],
        }),
      );
      expect(change.live).toEqual(expect.arrayContaining(chain(...accounts)));
      const [late, ...others] = await waiting();
      expect(others).toEqual([]);
      // The app reloads on the event of the sync, before the job wrote the copy: it gets the earlier state.
      const reload = () => listed(wallets.get(late) as string, late);
      expect((await reload()).receive).toMatchObject({ index: 0 });
      // Its account view does not mix the two: balance, coins and history are all those of the sync.
      const chainStore = new ChainStore(api);
      const importId = wallets.get(late) as string;
      const account = new ChainService(config, chainStore, allFamiliesOn());
      const view = await account.account(late, REGTEST, { importId }, undefined, 0);
      expect(view).toMatchObject({ balance: { confirmed: 1_000, unconfirmed: 0, total: 1_000 }, complete: true });
      expect(view.addresses).toHaveLength(40);
      expect(view.addresses[0]).toMatchObject({
        address: deviceAddress(0, 0),
        confirmed: 1_000,
        txCount: 1,
        used: true,
      });
      expect(view.utxos.map(({ value }) => value)).toEqual([1_000]);
      expect(view.history.map(({ netAmount }) => netAmount)).toEqual([1_000]);
      const reads = await chainStore.xpubReads(late, (await chainStore.xpubWallet(late, importId)) as XpubWallet);
      expect((await reads.confirmedNets()).map(({ net }) => net)).toEqual([1_000]);
      // So the job is woken with the sync, and the end of its work is an event of its own.
      expect(change.work).toContain(`btc_wallet_keys ${REGTEST}`);
      const [{ mark }] = await owner.query(
        `SELECT "wallets_left" AS "mark" FROM "btc_watched_address" WHERE "wallets_left" IS NOT NULL`,
      );
      expect(named('btc_wallet_keys')).toContain(mark);
      const completion = await notified(() => syncAddressKeys(syncDb, network));
      expect(completion.live).toEqual(chain(late));
      expect((await reload()).receive).toMatchObject({ index: 1 });
      expect(await waiting()).toEqual([]);
    }, 60_000);

    it('tell the accounts whose addresses got their public keys, also when the job stops right after the commit', async () => {
      const id = await watch();
      await syncWrites(owner, true);
      const forget = () =>
        owner.query(`UPDATE "account_wallet_address" SET "public_key" = NULL WHERE "wallet_id" = $1`, [id]);
      await forget();
      expect((await notified(() => syncAddressKeys(syncDb, network))).live).toContain(`${ACCOUNT}:chain`);
      await forget();
      const stopping: Parameters<typeof syncAddressKeys>[0] = {
        query: syncDb.query.bind(syncDb) as never,
        transaction: async (work) => {
          await syncDb.transaction(work);
          throw new Error('stopped');
        },
      };
      const { live } = await notified(() => syncAddressKeys(stopping, network).catch(() => undefined));
      const keyed = await owner.query(`SELECT 1 FROM "account_wallet_address" WHERE "public_key" IS NOT NULL`);
      expect(keyed).toHaveLength(1);
      expect(live).toEqual(chain(ACCOUNT));
    });
  });

  describe('of a request for an address', () => {
    it('wake the jobs of the addresses and of the gaps when an expired request starts anew, not for a renewed one', async () => {
      await watch();
      const renew = () => service.createAddressWallet(OTHER, { blockchain: REGTEST, addresses: [deviceAddress(0, 0)] });
      expect((await notified(renew)).work).toContain(`btc_address_requested ${REGTEST}`);
      const set = (column: string) =>
        notified(() => api.query(`UPDATE "btc_address_request" SET "${column}" = clock_timestamp()`));
      expect((await set('last_requested_at')).work).toEqual([]);
      expect((await set('first_requested_at')).work).toEqual([
        `btc_address_requested ${REGTEST}`,
        `btc_wallet_gaps ${REGTEST}`,
      ]);
    });
  });

  describe('of a scan', () => {
    const blocks = makeChain(100, 0, 1, [
      { height: 0, hex: REGTEST_GENESIS_HEX, hash: parseHeader(REGTEST_GENESIS_HEX).hash, time: 0 },
    ]);
    let mock: ElectrumMock;
    let running: { stop: () => Promise<void> } | undefined;
    let log: MemoryLogger;

    beforeEach(async () => {
      await owner.query(`DELETE FROM "btc_chain_tip"`);
      log = new MemoryLogger();
      mock = new ElectrumMock();
      mock.tip = { height: 100, hex: blocks[100].hex };
      mock.handlers['blockchain.block.header'] = ([height]) => blocks[height as number].hex;
      mock.handlers['blockchain.block.headers'] = ([start, count]) => {
        const slice = blocks.slice(start as number, (start as number) + (count as number));
        return { count: slice.length, hex: slice.map((block) => block.hex).join(''), max: 2016 };
      };
      mock.handlers['blockchain.estimatefee'] = () => 0.0001;
      mock.handlers['blockchain.transaction.id_from_pos'] = () => 'coinbase';
    });

    afterEach(async () => {
      await running?.stop();
      running = undefined;
      await mock.close();
    });

    /** The server knows one confirmed payment to each address. */
    const pay = (addresses: string[]) => {
      const histories = new Map<string, HistoryItem[]>();
      const unspent = new Map<string, object[]>();
      const transactions = new Map<string, string>();
      for (const address of addresses) {
        const tx = fundingTx([[address, 1_000n]]);
        const hash = scripthash(Buffer.from(decodeWalletAddress(network, address).script));
        histories.set(hash, [{ tx_hash: tx.txid, height: 90 } as HistoryItem]);
        unspent.set(hash, [{ tx_hash: tx.txid, tx_pos: 0, height: 90, value: 1_000 }]);
        transactions.set(tx.txid, tx.hex);
        mock.statuses.set(hash, electrumStatus(histories.get(hash) as HistoryItem[]));
      }
      mock.handlers['blockchain.scripthash.get_history'] = ([hash]) => histories.get(hash as string) ?? [];
      mock.handlers['blockchain.scripthash.listunspent'] = ([hash]) => unspent.get(hash as string) ?? [];
      mock.handlers['blockchain.transaction.get'] = ([txid, verbose]) =>
        verbose ? { txid, confirmations: 1 } : transactions.get(txid as string);
    };

    /** The Bitcoin part of the sync service; `listenClient` in place of the listener of the database. */
    const build = async (
      metrics: SyncMetrics,
      trigger: (job: string) => void,
      listenClient?: ListenClientFactory,
      db = syncDb,
    ) => {
      const port = await mock.listen();
      const env = {
        ENVIRONMENT: 'loc',
        SYNC_DATABASE_URL: roleUrl(SYNC_ROLE),
        SYNC_BITCOIN_BLOCKCHAINS: REGTEST,
        SYNC_BITCOINREGTEST_ELECTRUM_URL: `tcp://127.0.0.1:${port}`,
      };
      return bitcoinModule({
        connector: socketConnector,
        electrumOptions: { requestTimeoutMs: 60_000, pingIntervalMs: 60_000, minBackoffMs: 10, maxBackoffMs: 20 },
        listenOptions: { minBackoffMs: 10, maxBackoffMs: 20 },
        listenClient,
      })({ env, config: readSyncConfig(env), db, metrics, log, trigger });
    };

    /**
     * Starts the service without its job runner and runs its jobs by hand, each of `kinds` once: every handler ran after the
     * connect, so from here on a run counts as woken by a notification alone. Answers how to run a job.
     */
    const byHand = async (module: Awaited<ReturnType<typeof build>>, kinds: readonly string[]) => {
      await module.start?.();
      running = { stop: async () => module.stop?.() };
      const run = async (kind: string): Promise<unknown> =>
        module.jobs.find(({ name }) => name === `bitcoin.${REGTEST}.${kind}`)?.run();
      await pollUntil(() => log.messages('info').includes('database listener connected'));
      for (const kind of kinds) {
        // A run before its connection is open fails ("not connected").
        await pollUntil(() =>
          run(kind).then(
            () => true,
            () => false,
          ),
        );
      }
      log.entries.length = 0;
      return run;
    };

    /** {@link build}, with intervals that never end: a job runs once at the start and when woken. */
    const start = async (db = syncDb) => {
      const ref: { runner?: JobRunner } = {};
      const metrics = new SyncMetrics();
      const module = await build(metrics, (job) => ref.runner?.trigger(job), undefined, db);
      ref.runner = new JobRunner(module.jobs, new JobStateStore(syncDb), metrics, log, 60_000, Date.now, {
        setTimeout: (callback, ms) => (ms === 0 ? setTimeout(callback, 0) : undefined),
        clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
      });
      await module.start?.();
      ref.runner.start();
      running = {
        stop: async () => {
          await ref.runner?.stop();
          await module.stop?.();
        },
      };
      await pollUntil(async () => (await owner.query(`SELECT 1 FROM "btc_chain_tip"`)).length === 1);
      // The address job has done its first run, on open connections.
      await pollUntil(() => mock.openConnections >= 3 && ref.runner?.health()[2].lastSuccessAt !== null);
      // A first run that came before its connection was open failed ("not connected"); the scan below begins here.
      log.entries.length = 0;
    };

    /** What the wallets of the account hold now, read without the service: the read drives nothing. */
    const held = async (): Promise<{ addresses: number; pending: number }> => {
      const [row] = await owner.query(
        `SELECT count(*)::int AS "addresses", (count(*) FILTER (WHERE "sync_state" <> 'synced'))::int AS "pending"
         FROM "account_wallet_address" WHERE "wallet_account_id" = $1`,
        [ACCOUNT],
      );
      return row;
    };

    it('come until its end, which no read and no interval brings about', async () => {
      // Each used address is the last one of its window, so the next window only comes once the sync found it.
      pay([deviceAddress(0, 19), deviceAddress(0, 39), deviceAddress(1, 19)]);
      await start();
      const reads: Promise<{ addresses: number; pending: number }>[] = [];
      onLive = (account) => {
        if (account === ACCOUNT) {
          reads.push(held());
        }
      };
      const id = await watch();
      const end = { addresses: 60 + 40, pending: 0 };
      await pollUntil(async () => JSON.stringify(await held()) === JSON.stringify(end), 20);
      await settle();
      const seen = await Promise.all(reads);
      // An event for every window, and one after the last change: who reads on events has the end of the scan.
      expect([...new Set(seen.map((state) => state.addresses))].filter((n) => n % 20 === 0).pop()).toBe(100);
      expect(seen.some((state) => state.addresses < 100)).toBe(true);
      expect(seen[seen.length - 1]).toEqual(end);
      expect(await listed(id)).toMatchObject({
        syncState: 'synced',
        receive: { address: deviceAddress(0, 40), index: 40 },
      });
      expect(await held()).toEqual(end);
      expect(log.messages('warn')).toEqual([]);
      expect(log.messages('error')).toEqual([]);
    }, 60_000);

    it('are missed by no run when a request ends late and its event is lost: the next interval has it read and logs it', async () => {
      const address = deviceAddress(0, 0);
      pay([address]);
      // Its connection stands, but no notification of the database arrives.
      const listener = new FakeListenClient();
      const module = await build(
        new SyncMetrics(),
        () => undefined,
        () => listener,
      );
      await module.start?.();
      running = { stop: async () => module.stop?.() };
      const run = (kind: string) => module.jobs.find((job) => job.name === `bitcoin.${REGTEST}.${kind}`)?.run();
      const succeeded = (kind: string) => async () => {
        try {
          await run(kind);
          return true;
        } catch {
          return false;
        }
      };
      // With the channel of the notification wallet-api itself sends for a requested address.
      await pollUntil(() => listener.queries.length === WORK.length + 1);
      await pollUntil(succeeded('tip'));
      await new ChainStore(api).requestAddresses(REGTEST, OTHER, [address], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      await pollUntil(
        async () =>
          (await succeeded('addresses')()) &&
          (await owner.query(`SELECT 1 FROM "btc_watched_address" WHERE "status" = 'synced'`)).length === 1,
      );
      // Nothing is left of the first request, and the job looks at the requests of the last minutes from now on.
      await run('addresses');
      const [{ count }] = await owner.query(`SELECT count(*)::int AS "count" FROM "address_request_work"`);
      expect(count).toBe(0);
      await owner.query(`UPDATE "btc_address_request" SET "first_requested_at" = now() - interval '3 hours'`);
      await owner.query(`UPDATE "btc_watched_address" SET "synced_at" = now() - interval '2 hours'`);
      log.entries.length = 0;
      const defects = () =>
        log.entries
          .filter(({ message }) => message.startsWith('work found without an event'))
          .map(({ fields }) => fields);
      const seen = async (): Promise<boolean> =>
        (
          await owner.query(
            `SELECT w."synced_at" >= r."first_requested_at" AS "seen" FROM "btc_address_request" r
             JOIN "btc_watched_address" w ON w."blockchain" = r."blockchain" AND w."address" = r."address"
             WHERE r."wallet_account_id" = $1`,
            [ACCOUNT],
          )
        )[0].seen;
      await api.transaction(async (tx) => {
        // The transaction of the request began an hour ago; runs of the job begin and end before it commits.
        await tx.query(
          `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
             "last_requested_at") VALUES ($1, $2, $3, now() - interval '1 hour', now() - interval '1 hour')`,
          [REGTEST, ACCOUNT, address],
        );
        await run('addresses');
        await run('addresses');
      });
      expect(defects()).toEqual([]);
      expect(await seen()).toBe(false);
      await run('addresses');
      expect(defects()).toEqual([{ job: `bitcoin.${REGTEST}.addresses`, found: 1 }]);
      expect(await seen()).toBe(true);
      await run('addresses');
      expect(defects()).toHaveLength(1);
    }, 60_000);

    describe('that are lost', () => {
      const [first, second] = [deviceAddress(0, 0), deviceAddress(0, 1)];
      let forward: (message: { channel: string; payload?: string }) => void;
      /** While false every notification of the database is lost. */
      let arrives: boolean;
      /** Runs once, while the address job looks at the requests whose work it has read before. */
      let beside: (() => Promise<unknown>) | undefined;
      /** Runs once, right before the next transaction of a job begins: after every statement the run sent before it. */
      let between: (() => Promise<unknown>) | undefined;

      afterEach(() => void listen.off('notification', forward));

      /**
       * The real jobs, each run started by hand as its interval does. A notification arrives before the next statement of
       * the job begins, and with `arrives` false none does. Answers how to run a job of these kinds.
       */
      const manual = async (...kinds: string[]): Promise<(kind: string) => Promise<unknown>> => {
        const listener = new FakeListenClient();
        // The listener of the service catches up as its real connection does.
        const query = listener.query.bind(listener);
        listener.query = async (sql) => {
          await settle();
          return query(sql);
        };
        arrives = true;
        beside = undefined;
        between = undefined;
        forward = (message) =>
          void (arrives && WORK.includes(message.channel) && listener.emit('notification', message));
        listen.on('notification', forward);
        const delivering = {
          query: async (sql: string, params?: readonly unknown[]) => {
            const rows = await syncDb.query(sql, params);
            if (beside && sql.includes('w."synced_at" < r."first_requested_at"')) {
              const write = beside;
              beside = undefined;
              await write();
            }
            await settle();
            return rows;
          },
          transaction: async (work: never) => {
            const write = between;
            between = undefined;
            await write?.();
            const result = await syncDb.transaction(work);
            await settle();
            return result;
          },
        } as unknown as SyncDatabase;
        const module = await build(
          new SyncMetrics(),
          () => undefined,
          () => listener,
          delivering,
        );
        return byHand(module, kinds);
      };

      const defects = () =>
        log.entries
          .filter(({ message }) => message.startsWith('work found without an event'))
          .map(({ fields }) => fields);

      const lost = (kind: string, found = 1) => ({ job: `bitcoin.${REGTEST}.${kind}`, found });

      /** `write` with its notifications lost, or arrived with `announced`. */
      const change = async (announced: boolean, write: () => Promise<unknown>): Promise<void> => {
        await settle();
        arrives = announced;
        await write();
        await settle();
        arrives = true;
      };

      const count = async (table: string): Promise<number> =>
        (await owner.query(`SELECT count(*)::int AS "count" FROM "${table}"`))[0].count;

      it('are logged though giving the key wakes the job itself, and no announced address is', async () => {
        pay([]);
        const id = await watch();
        await syncWrites(owner, true);
        const run = await manual('keys');
        const keyless = (address: string) => () =>
          owner.transaction(async (tx) => {
            await tx.query(
              `UPDATE "account_wallet_address" SET "public_key" = NULL WHERE "wallet_id" = $1 AND "address" = $2`,
              [id, address],
            );
            await tx.query(`SELECT pg_notify('btc_wallet_keys', $1)`, [`${REGTEST}:${id}:${address}`]);
          });
        await change(false, keyless(first));
        const { work } = await notified(() => run('keys'));
        expect(work).toContain(`btc_wallet_keys ${REGTEST}`);
        expect(defects()).toEqual([lost('keys')]);
        await run('keys');
        await change(true, keyless(second));
        await run('keys');
        await run('keys');
        expect(defects()).toHaveLength(1);
        const missing = await owner.query(`SELECT 1 FROM "account_wallet_address" WHERE "public_key" IS NULL`);
        expect(missing).toEqual([]);
      }, 60_000);

      it('are logged though the window of a bound wallet wakes the job itself, and no announced payment is', async () => {
        pay([]);
        const id = await watch();
        await service.bindDevice(ACCOUNT, id, await proof(ACCOUNT, id));
        await syncWrites(owner, true);
        const run = await manual('gaps');
        const paid = (address: string) => () =>
          owner.transaction(async (tx) => {
            await tx.query(
              `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
               VALUES ($1, $2, $3, 1000, 0, 100)`,
              [REGTEST, address, 'cd'.repeat(32)],
            );
            await syncWrites(tx as never, true, address);
          });
        await change(false, paid(first));
        const { work } = await notified(() => run('gaps'));
        expect(work).toContain(`btc_wallet_gaps ${REGTEST}`);
        expect(defects()).toEqual([lost('gaps')]);
        expect(await held()).toMatchObject({ addresses: 41 });
        await run('gaps');
        await change(true, paid(second));
        await run('gaps');
        await run('gaps');
        expect(defects()).toHaveLength(1);
        expect(await held()).toMatchObject({ addresses: 42 });
        expect(await count('account_gap_work')).toBe(0);
      }, 60_000);

      it('are logged one by one, though following the first wakes the job itself and another account lost one too', async () => {
        pay([]);
        const id = await watch();
        await service.bindDevice(ACCOUNT, id, await proof(ACCOUNT, id));
        const strange = await service.createAddressWallet(OTHER, {
          blockchain: REGTEST,
          addresses: [p2wpkh(41, REGTEST_PARAMS)],
        });
        await syncWrites(owner, true);
        const run = await manual('gaps');
        await change(false, async () => {
          await owner.query(
            `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
             VALUES ($1, $2, $3, 1000, 0, 100)`,
            [REGTEST, first, 'cd'.repeat(32)],
          );
          await syncWrites(owner, true, first);
          await service.remove(OTHER, strange.id);
        });
        const marked = await owner.query(`SELECT 1 FROM "btc_watched_address" WHERE "gaps_left" IS NOT NULL`);
        const expected = marked.length + (await count('account_gap_work'));
        expect(expected).toBeGreaterThan(1);
        await run('gaps');
        expect(defects()).toEqual([lost('gaps', expected)]);
      }, 60_000);

      it('are logged for a proof, whose work the run does all the same, and no announced one is', async () => {
        pay([]);
        const [id, other] = [await watch(), await watch(OTHER)];
        const run = await manual('releases');
        const bind = async (account: string, wallet: string) => {
          const body = await proof(account, wallet);
          return () => service.bindDevice(account, wallet, body);
        };
        await change(false, await bind(ACCOUNT, id));
        expect(await count('key_release_work')).toBe(1);
        await run('releases');
        expect(defects()).toEqual([lost('releases')]);
        expect(await count('key_release_work')).toBe(0);
        await change(true, await bind(OTHER, other));
        await run('releases');
        expect(await count('key_release_work')).toBe(0);
        expect(defects()).toHaveLength(1);
      }, 60_000);

      describe('of a queued payment', () => {
        /**
         * A payment as wallet-api queues it: the row, and the notification that names only the blockchain; with `replaces`
         * the cancellation of that payment, newer than it.
         */
        const queue =
          (byte: string, replaces: string | null = null) =>
          () =>
            owner.transaction(async (tx) => {
              await tx.query(
                `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
                   "amount", "fee", "destination", "replaces_txid") VALUES ($1, $2, $3, $2, '[]', 1000, 100, $4, $5)`,
                [REGTEST, byte.repeat(64), ACCOUNT, DESTINATION, replaces && replaces.repeat(64)],
              );
              await tx.query(`SELECT pg_notify('btc_outgoing', $1)`, [REGTEST]);
            });

        /** What the chain sync knows of the payment. */
        const onChain = (byte: string, status: 'mempool' | 'confirmed' | 'dropped') =>
          owner.query(
            `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "block_height", "synced_at")
             VALUES ($1, $2, '00', 1, $3, $4, now())`,
            [REGTEST, byte.repeat(64), status, status === 'confirmed' ? 100 : null],
          );

        const states = async (): Promise<Record<string, string>> =>
          Object.fromEntries(
            (await owner.query(`SELECT "txid", "status" FROM "btc_outgoing_transaction"`)).map(
              (row: { txid: string; status: string }) => [row.txid[0], row.status],
            ),
          );

        /** The node takes every payment; the transaction is its own txid here. */
        const accepting = () => {
          pay([]);
          mock.handlers['blockchain.transaction.broadcast'] = ([raw]) => raw;
        };

        it('are logged by the interval that sends it, and no announced one is', async () => {
          accepting();
          const run = await manual('broadcast');
          await change(false, queue('a'));
          await run('broadcast');
          expect(await states()).toEqual({ a: 'broadcast' });
          expect(defects()).toEqual([lost('broadcast')]);
          await change(true, queue('b'));
          await run('broadcast');
          await run('broadcast');
          expect(await states()).toEqual({ a: 'broadcast', b: 'broadcast' });
          expect(defects()).toHaveLength(1);
        }, 60_000);

        it('are logged one by one, also in a run another payment wakes or that the notification without a row wakes', async () => {
          accepting();
          const run = await manual('broadcast');
          await change(false, queue('a'));
          await change(false, queue('b'));
          await change(true, queue('c'));
          await run('broadcast');
          expect(await states()).toEqual({ a: 'broadcast', b: 'broadcast', c: 'broadcast' });
          expect(defects()).toEqual([lost('broadcast', 2)]);
          await change(false, queue('d'));
          await owner.query(`SELECT pg_notify('btc_outgoing', $1)`, [REGTEST]);
          await run('broadcast');
          expect(defects()).toEqual([lost('broadcast', 2), lost('broadcast')]);
        }, 60_000);

        it('are no later attempts: a payment sent again at its time, or after it dropped out, is never one', async () => {
          accepting();
          const taken = mock.handlers['blockchain.transaction.broadcast'];
          mock.handlers['blockchain.transaction.broadcast'] = () => {
            throw new Error('the node is starting');
          };
          const run = await manual('broadcast');
          await change(true, queue('a'));
          await run('broadcast');
          expect(await states()).toEqual({ a: 'queued' });
          mock.handlers['blockchain.transaction.broadcast'] = taken;
          for (let attempt = 2; attempt <= 3; attempt += 1) {
            await owner.query(`UPDATE "btc_outgoing_transaction" SET "next_attempt_at" = now()`);
            await run('broadcast');
            const [row] = await owner.query(`SELECT "attempts", "status" FROM "btc_outgoing_transaction"`);
            expect(row).toEqual({ attempts: attempt, status: 'broadcast' });
          }
          expect(defects()).toEqual([]);
        }, 60_000);

        it('are logged though the payment came into the mempool before the run sent it', async () => {
          accepting();
          const run = await manual('broadcast');
          await change(false, queue('a'));
          await onChain('a', 'mempool');
          await run('broadcast');
          expect(await states()).toEqual({ a: 'broadcast' });
          expect(defects()).toEqual([lost('broadcast')]);
        }, 60_000);

        /** What the chain sync knows, by payment. */
        type Known = Record<string, 'mempool' | 'confirmed' | 'dropped'>;

        /**
         * Every way a queued payment leaves its wait for the first attempt: the chain as its run finds it, the payments
         * (`c` cancels `a`), and the states the run leaves them in.
         */
        const ways: [string, Known, string[], Record<string, string>][] = [
          ['the run sends it', {}, ['a'], { a: 'broadcast' }],
          ['it is in the mempool', { a: 'mempool' }, ['a'], { a: 'broadcast' }],
          ['it is in a block', { a: 'confirmed' }, ['a'], { a: 'confirmed' }],
          ['it dropped out of the mempool', { a: 'dropped' }, ['a'], { a: 'broadcast' }],
          ['its cancellation is in a block', { c: 'confirmed' }, ['a', 'c'], { a: 'replaced', c: 'confirmed' }],
          ['the payment it cancels is in a block', { a: 'confirmed' }, ['a', 'c'], { a: 'confirmed', c: 'rejected' }],
        ];

        it.each(ways.flatMap((way) => [[false, ...way] as const, [true, ...way] as const]))(
          'are judged by the row also when it is queued after the run began (announced: %s), and %s',
          async (announced, _way, known, payments, end) => {
            accepting();
            const run = await manual('broadcast');
            for (const [byte, status] of Object.entries(known)) {
              await onChain(byte, status);
            }
            // The run has sent every statement before its first transaction, in which the status follows the chain.
            between = () =>
              change(announced, async () => {
                for (const byte of payments) {
                  await queue(byte, byte === 'c' ? 'a' : null)();
                }
              });
            await run('broadcast');
            expect(between).toBeUndefined();
            expect(await states()).toEqual(end);
            const expected = announced ? [] : [lost('broadcast', payments.length)];
            expect(defects()).toEqual(expected);
            await run('broadcast');
            expect(defects()).toEqual(expected);
          },
          60_000,
        );

        it('are logged once when the payment is queued and in the mempool after the status followed the chain', async () => {
          accepting();
          const run = await manual('broadcast');
          between = async () => {
            // Before the second transaction, which looks for a payment to send and finds none.
            between = async () => {
              await onChain('a', 'mempool');
              await change(false, queue('a'));
            };
          };
          await run('broadcast');
          expect(await states()).toEqual({ a: 'queued' });
          expect(defects()).toEqual([lost('broadcast')]);
          await run('broadcast');
          expect(await states()).toEqual({ a: 'broadcast' });
          expect(defects()).toHaveLength(1);
        }, 60_000);
      });

      it('are logged in the run at the time a wallet was planned for, whose own row is no lost event', async () => {
        pay([]);
        const id = await watch();
        const strange = await service.createAddressWallet(OTHER, {
          blockchain: REGTEST,
          addresses: [p2wpkh(41, REGTEST_PARAMS)],
        });
        await syncWrites(owner, true);
        const run = await manual('gaps');
        const comes = () =>
          owner.query(`UPDATE "account_wallet" SET "extend_at" = clock_timestamp() WHERE "id" = $1`, [id]);
        await comes();
        await run('gaps');
        expect(defects()).toEqual([]);
        await comes();
        await change(false, () => service.remove(OTHER, strange.id));
        await run('gaps');
        expect(defects()).toEqual([lost('gaps')]);
      }, 60_000);

      it('are logged once the server answers again, though every run failed since', async () => {
        pay([first, second]);
        const run = await manual('tip', 'addresses');
        const ask = (address: string) => () =>
          new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, [address], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        await change(true, ask(first));
        beside = async () => {
          throw new Error('the server is down');
        };
        await expect(run('addresses')).rejects.toThrow('the server is down');
        await change(false, ask(second));
        await run('addresses');
        expect(defects()).toEqual([lost('addresses')]);
        expect(await count('address_request_work')).toBe(0);
      }, 60_000);

      it('are logged though another request ends and wakes the job before the run does, and that one is not', async () => {
        pay([first, second]);
        const run = await manual('tip', 'addresses');
        const ask = (address: string) => () =>
          new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, [address], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        await change(false, ask(first));
        beside = ask(second);
        await run('addresses');
        expect(defects()).toEqual([lost('addresses')]);
        // The work of the second one stays for the run it wakes.
        expect(await count('address_request_work')).toBe(1);
        await run('addresses');
        expect(await count('address_request_work')).toBe(0);
        expect(defects()).toHaveLength(1);
      }, 60_000);
    });

    it('are not taken for lost when a run reads a request right after its commit, before its event is here', async () => {
      pay([]);
      // The listener of the database, and runs no notification starts.
      const run = await byHand(await build(new SyncMetrics(), () => undefined), ['tip', 'addresses']);
      for (let index = 0; index < 10; index += 1) {
        const addresses = [deviceAddress(0, index)];
        await new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, addresses, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        await run('addresses');
        // The run that notification announces as well: nothing is left.
        await run('addresses');
      }
      expect(log.messages('warn')).toEqual([]);
    }, 60_000);

    describe('after a failure, without an interval', () => {
      /** Statements of the jobs that fail, by a part of their text, with how often they still do. */
      const failing = new Map<string, number>();

      /** The statements of the jobs, in order. */
      const statements: string[] = [];
      /** What happens once, right before the next statement with this part. */
      let before: { part: string; act: () => Promise<unknown> } | undefined;

      const attempt = async (sql: string): Promise<void> => {
        statements.push(sql);
        if (before && sql.includes(before.part)) {
          const { act } = before;
          before = undefined;
          await act();
        }
        for (const [part, times] of failing) {
          if (times > 0 && sql.includes(part)) {
            failing.set(part, times - 1);
            throw new Error('the database is away');
          }
        }
      };

      /** The database of the service, whose statements in {@link failing} fail. */
      const unreliable = () =>
        ({
          query: async (sql: string, params?: readonly unknown[]) => {
            await attempt(sql);
            return syncDb.query(sql, params);
          },
          transaction: (work: (tx: unknown) => Promise<unknown>) =>
            syncDb.transaction((tx) =>
              work({
                query: async (sql: string, params?: readonly unknown[]) => {
                  await attempt(sql);
                  return tx.query(sql, params);
                },
              }),
            ),
        }) as unknown as SyncDatabase;

      /** The failed runs of a job since the start. */
      const failures = (kind: string): number =>
        log.entries.filter(
          ({ message, fields }) => message === 'sync job failed' && fields?.job === `bitcoin.${REGTEST}.${kind}`,
        ).length;

      beforeEach(() => {
        failing.clear();
        statements.length = 0;
        before = undefined;
      });

      it('of the key job, which another transaction kept from a coin and rolled back, the address gets its key', async () => {
        const address = deviceAddress(0, 0);
        pay([address]);
        await start(unreliable());
        const id = await watch();
        await pollUntil(async () => JSON.stringify(await held()) === JSON.stringify({ addresses: 41, pending: 0 }), 20);
        await pollUntil(async () => (await presentKeyWork(syncDb, REGTEST)).length === 0, 20);
        const writing = owner.createQueryRunner();
        try {
          // A coin without its key, whose row another transaction writes.
          await owner.query(`UPDATE "btc_utxo" SET "key_id" = NULL WHERE "address" = $1`, [address]);
          await writing.startTransaction();
          await writing.query(`UPDATE "btc_utxo" SET "synced_at" = now() WHERE "address" = $1`, [address]);
          statements.length = 0;
          await owner.transaction(async (tx) => {
            await tx.query(
              `UPDATE "account_wallet_address" SET "public_key" = NULL WHERE "wallet_id" = $1 AND "address" = $2`,
              [id, address],
            );
            await tx.query(`SELECT pg_notify('btc_wallet_keys', $1)`, [`${REGTEST}:${id}:${address}`]);
          });
          // The job comes again by itself, and the work stays while the row is held.
          await pollUntil(() => statements.filter((sql) => sql.includes('AS "left"')).length >= 2, 20);
          expect(await presentKeyWork(syncDb, REGTEST)).toEqual([`${id}:${address}`]);
        } finally {
          await writing.rollbackTransaction();
          await writing.release();
        }
        await pollUntil(async () => (await presentKeyWork(syncDb, REGTEST)).length === 0, 20);
        expect(
          await owner.query(`SELECT "key_id" IS NOT NULL AS "marked" FROM "btc_utxo" WHERE "address" = $1`, [address]),
        ).toEqual([{ marked: true }]);
        expect(failures('keys')).toBe(0);
        expect(log.messages('warn')).toEqual([]);
      }, 60_000);

      it('of no run: a payment that comes due while a run of the broadcaster ends is sent', async () => {
        pay([]);
        await start(unreliable());
        const txid = 'ee'.repeat(32);
        mock.handlers['blockchain.transaction.broadcast'] = () => txid;
        // The run has looked for payments and found none; no event tells of this one.
        before = {
          part: '::text ORDER BY o."next_attempt_at" DESC',
          act: () =>
            owner.transaction(async (tx) => {
              await tx.query(`ALTER TABLE "btc_outgoing_transaction" DISABLE TRIGGER "payment_queued"`);
              await tx.query(
                `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
                   "amount", "fee", "destination") VALUES ($1, $2, $3, '00', '[]', 1000, 100, $4)`,
                [REGTEST, txid, ACCOUNT, DESTINATION],
              );
              await tx.query(`ALTER TABLE "btc_outgoing_transaction" ENABLE TRIGGER "payment_queued"`);
            }),
        };
        await owner.query(`SELECT pg_notify('btc_outgoing', $1)`, [REGTEST]);
        await pollUntil(
          async () =>
            (await owner.query(`SELECT 1 FROM "btc_outgoing_transaction" WHERE "status" = 'broadcast'`)).length === 1,
          20,
        );
        expect(before).toBeUndefined();
        expect(log.messages('error')).toEqual([]);
        // Sent at once, and its lost event is logged after that.
        await pollUntil(() => log.messages('warn').length > 0, 20);
        expect(log.entries.filter(({ level }) => level === 'warn').map(({ fields }) => fields)).toEqual([
          { job: `bitcoin.${REGTEST}.broadcast`, found: 1 },
        ]);
      }, 60_000);

      it('of no run: an address whose pause ends while a run of the address job ends is read', async () => {
        const address = deviceAddress(0, 0);
        pay([address]);
        await new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, [address], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        await owner.query(
          `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'busy', "failed_attempts" = 1,
             "scripthash" = $2, "next_retry_at" = clock_timestamp() + interval '1 hour' WHERE "address" = $1`,
          [address, scripthash(Buffer.from(decodeWalletAddress(network, address).script))],
        );
        await start(unreliable());
        // The runs of the start end first: one of them would read the address by itself.
        const look = '::text ORDER BY w."next_retry_at" DESC';
        await pollUntil(() => statements.some((sql) => sql.includes(look)), 20);
        for (let seen = -1; seen !== statements.length;) {
          seen = statements.length;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        before = {
          part: look,
          act: () =>
            owner.query(`UPDATE "btc_watched_address" SET "next_retry_at" = clock_timestamp() WHERE "address" = $1`, [
              address,
            ]),
        };
        // One run, which has read its work when the pause ends.
        await owner.query(`SELECT pg_notify('btc_address_requested', $1)`, [`${REGTEST}:${randomUUID()}`]);
        await pollUntil(
          async () => (await owner.query(`SELECT 1 FROM "btc_watched_address" WHERE "status" = 'synced'`)).length === 1,
          20,
        );
        expect(before).toBeUndefined();
        expect(log.messages('error')).toEqual([]);
      }, 60_000);

      it('names of the addresses whose pause ended the last one a run would read', async () => {
        const sync = new BitcoinStore(syncDb, REGTEST);
        expect(await sync.nextRetry()).toEqual({ ms: null, overdue: null });
        const put = (address: string, seconds: number, error = 'busy') =>
          owner.query(
            `INSERT INTO "btc_watched_address" ("blockchain", "address", "scripthash", "status", "last_error",
               "failed_attempts", "next_retry_at")
             VALUES ($1, $2, $2, 'error', $4, 1, clock_timestamp() + make_interval(secs => $3))`,
            [REGTEST, address, seconds, error],
          );
        await put('later', 3_600);
        await put('next', 60);
        await put('first', -20);
        await put('last', -10);
        // Refused for its long history: no run reads it again.
        await put('refused', -1, 'history too long');
        const due = await sync.nextRetry();
        expect(due.overdue).toMatch(/^last /);
        expect(due.ms).toBeGreaterThan(50_000);
        expect(due.ms).toBeLessThanOrEqual(60_000);
        expect((await sync.probationAddresses(10)).map((row) => row.address)).toEqual(['first', 'last']);
      });

      it('of the gap extension and of the address job, the scan comes to its end', async () => {
        pay([deviceAddress(0, 19)]);
        await start(unreliable());
        failing.set('UPDATE "account_wallet" SET "extend_at" = $2', 2);
        failing.set('w."synced_at" < r."first_requested_at"', 2);
        await watch();
        const end = JSON.stringify({ addresses: 60, pending: 0 });
        await pollUntil(async () => JSON.stringify(await held()) === end, 20);
        await pollUntil(async () => (await presentGapWork(syncDb, REGTEST)).length === 0, 20);
        expect([...failing.values()]).toEqual([0, 0]);
        expect([failures('gaps'), failures('addresses')]).toEqual([2, 2]);
        expect(log.messages('warn')).toEqual([]);
      }, 60_000);

      it('of the job a proof wakes, the payment of another account ends', async () => {
        pay([]);
        await start(unreliable());
        failing.set('UPDATE "bitcoin_prepared_payment" SET "expires_at"', 2);
        const id = await watch();
        await owner.query(
          `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
             "amount", "fee", "fee_rate", "expires_at")
           VALUES ($1, $2, $3, 'x', $4, '[]', 1, 1, 1, now() + interval '5 minutes')`,
          [THIRD, REGTEST, 'dd'.repeat(32), JSON.stringify([{ address: deviceAddress(0, 0) }])],
        );
        await service.bindDevice(ACCOUNT, id, await proof(ACCOUNT, id));
        await pollUntil(async () => (await presentReleaseWork(syncDb, REGTEST)).length === 0, 20);
        expect([...failing.values()]).toEqual([0]);
        expect(failures('releases')).toBe(2);
        expect(await owner.query(`SELECT "expires_at" <= now() AS "ended" FROM "bitcoin_prepared_payment"`)).toEqual([
          { ended: true },
        ]);
        expect(log.messages('warn')).toEqual([]);
      }, 60_000);

      it('of the key job, the address gets its key', async () => {
        pay([]);
        await start(unreliable());
        const id = await watch();
        await pollUntil(async () => (await held()).pending === 0, 20);
        failing.set('UPDATE "btc_watched_address" SET "key_id"', 2);
        await owner.transaction(async (tx) => {
          const address = deviceAddress(0, 0);
          await tx.query(
            `UPDATE "account_wallet_address" SET "public_key" = NULL WHERE "wallet_id" = $1 AND "address" = $2`,
            [id, address],
          );
          await tx.query(`SELECT pg_notify('btc_wallet_keys', $1)`, [`${REGTEST}:${id}:${address}`]);
        });
        await pollUntil(async () => (await presentKeyWork(syncDb, REGTEST)).length === 0, 20);
        expect([...failing.values()]).toEqual([0]);
        expect(failures('keys')).toBe(2);
        expect(log.messages('warn')).toEqual([]);
      }, 60_000);

      it('of an address the server refused, it is read when its pause ends', async () => {
        const address = deviceAddress(0, 0);
        pay([address]);
        await new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, [address], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        await owner.query(
          `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'busy', "failed_attempts" = 1,
             "scripthash" = $2, "next_retry_at" = clock_timestamp() + interval '4 seconds' WHERE "address" = $1`,
          [address, scripthash(Buffer.from(decodeWalletAddress(network, address).script))],
        );
        await start();
        await pollUntil(
          async () => (await owner.query(`SELECT 1 FROM "btc_watched_address" WHERE "status" = 'synced'`)).length === 1,
          20,
        );
        expect(log.messages('error')).toEqual([]);
      }, 60_000);

      it('of a server that fails without failing the run, the address job is started again and reads the address', async () => {
        const address = deviceAddress(0, 0);
        const hash = scripthash(Buffer.from(decodeWalletAddress(network, address).script));
        pay([address]);
        await new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, [address], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        await owner.query(
          `UPDATE "btc_watched_address" SET "status" = 'synced', "scripthash" = $2, "synced_at" = now() - interval '1 hour'
           WHERE "address" = $1`,
          [address, hash],
        );
        // The server refuses the subscription of the confirmed address and then the control request, once each.
        const refused = new Set([hash, CONTROL_SCRIPTHASH]);
        const subscribe = mock.handlers['blockchain.scripthash.subscribe'];
        mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
          if (refused.delete(params[0] as string)) {
            throw new Error('busy');
          }
          return subscribe(params, socket);
        };
        const read = async () =>
          (await owner.query(`SELECT 1 FROM "btc_watched_address" WHERE "synced_at" > now() - interval '30 minutes'`))
            .length;
        const triggered: string[] = [];
        const run = await byHand(await build(new SyncMetrics(), (job) => void triggered.push(job)), ['addresses']);
        // The run ended without a failure and left the address; what it started itself is over.
        expect([refused.size, await read()]).toEqual([0, 0]);
        triggered.length = 0;
        await pollUntil(() => triggered.includes(`bitcoin.${REGTEST}.addresses`), 20);
        await run('addresses');
        expect(await read()).toBe(1);
      }, 60_000);

      it('of a run of the broadcaster and of an attempt, the payment is sent', async () => {
        pay([]);
        await start(unreliable());
        const txid = 'ef'.repeat(32);
        let attempts = 0;
        mock.handlers['blockchain.transaction.broadcast'] = () => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error('the node is starting');
          }
          return txid;
        };
        failing.set('o."next_attempt_at" <= now()', 2);
        await owner.query(
          `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
             "amount", "fee", "destination") VALUES ($1, $2, $3, '00', '[]', 1000, 100, $4)`,
          [REGTEST, txid, ACCOUNT, DESTINATION],
        );
        await owner.query(`SELECT pg_notify('btc_outgoing', $1)`, [REGTEST]);
        await pollUntil(
          async () =>
            (await owner.query(`SELECT 1 FROM "btc_outgoing_transaction" WHERE "status" = 'broadcast'`)).length === 1,
          20,
        );
        expect([attempts, failures('broadcast')]).toEqual([2, 2]);
      }, 60_000);
    });

    it('go on once requests of the account leave the count of its cap, which only time does, without an interval', async () => {
      pay([deviceAddress(0, 0)]);
      await start();
      // With the 40 addresses of the wallet the account is at its cap; these requests leave the count in 15 seconds.
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
           "last_requested_at")
         SELECT $1, $2, 'x' || i, now() - interval '31 days', now() - interval '30 days' + interval '15 seconds'
         FROM generate_series(1, $3::int) i`,
        [REGTEST, ACCOUNT, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 40],
      );
      const reads: Promise<{ addresses: number; pending: number }>[] = [];
      onLive = () => reads.push(held());
      await watch();
      // The gap behind the used address lacks one address, which the cap stops until then: the wallet gets it no earlier.
      await pollUntil(async () => (await held()).addresses === 41, 20);
      const [{ left }] = await owner.query(
        `SELECT min("last_requested_at") + interval '30 days' <= clock_timestamp() AS "left"
         FROM "btc_address_request" WHERE "address" LIKE 'x%'`,
      );
      expect(left).toBe(true);
      const end = { addresses: 41, pending: 0 };
      await pollUntil(async () => JSON.stringify(await held()) === JSON.stringify(end), 20);
      await settle();
      expect((await Promise.all(reads)).pop()).toEqual(end);
      expect(log.messages('warn')).toEqual([]);
      expect(log.messages('error')).toEqual([]);
    }, 60_000);
  });
});
