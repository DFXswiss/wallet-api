import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LiveEventsHub } from '../../src/live-events/live-events.hub';
import { poolConnectionSource } from '../../src/live-events/live-events.listener';
import { LiveSink } from '../../src/live-events/live-events.stream';
import { AssetStateStore } from '../../src/prices/asset-states';
import {
  LIVE_FUNCTIONS,
  LIVE_HISTORY_TRIGGERS,
  LIVE_ROW_TRIGGERS,
  LiveAccountEvents1799210000000,
} from '../../src/migrations/1799210000000-LiveAccountEvents';
import { SyncDatabase } from '../../src/sync/database';
import { AddressSync, BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { pollUntil } from '../support/poll';
import { MemoryLogger } from '../sync/support/fakes';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

const CHAIN = 'BitcoinRegtest';
const A = '00000000-0000-4000-8000-00000000a0a1';
const B = '00000000-0000-4000-8000-00000000b0b1';
const C = '00000000-0000-4000-8000-00000000c0c1';
const NOBODY_ADDRESS = 'bcrt1qnobody';
const DESCRIPTOR_ADDRESS = 'bcrt1qdescriptor';
const REQUESTED_ADDRESS = 'bcrt1qrequested';
const HELD_ADDRESS = 'bcrt1qheld';
const TXID = 'a'.repeat(64);
const RAW = '0200';
/** The channel of the test's own markers (`settle`). */
const MARKERS = 'live_events_test_marker';

/** A database connection that acts as one of the two roles, as the deployed processes do. */
function asRoleDatabase(role: string): SyncDatabase {
  return SyncDatabase.connect(
    testDatabaseUrl(),
    new MemoryLogger(),
    (config) => new Pool({ ...config, options: `-c role=${role}` }),
  );
}

const mempool = (status: string, unconfirmed: bigint): AddressSync => ({
  address: DESCRIPTOR_ADDRESS,
  electrumStatus: status,
  tipHeight: 100,
  confirmedBalance: 0n,
  unconfirmedBalance: unconfirmed,
  transactions: [
    { txid: TXID, rawHex: RAW, blockHeight: null, blockHash: null, blockTime: null, fee: 200n, vsize: 141 },
  ],
  addressTransactions: [{ txid: TXID, received: unconfirmed, sent: 0n, blockHeight: null, blockTime: null }],
  utxos: [{ txid: TXID, vout: 0, value: unconfirmed, script: '0014', blockHeight: null, spentByTxid: null }],
});

/**
 * The live account events on Postgres (migration `1799210000000-LiveAccountEvents`): every write that changes what the
 * wallet of an account shows sends `NOTIFY wallet_account_changed, '<account>:<kinds>'` in its transaction, written as
 * the role that writes it in production; bookkeeping writes send nothing. Needs SYNC_TEST_DATABASE_URL
 * (`npm run test:sync`), a database the test wipes.
 */
describe('live account events on Postgres', () => {
  let owner: DataSource;
  let sync: SyncDatabase;
  let api: SyncDatabase;
  let listen: Client;
  let received: string[] = [];
  let markersSent = 0;
  let lastMarker = 0;

  beforeAll(async () => {
    owner = await freshSchema();
    sync = asRoleDatabase(SYNC_ROLE);
    api = asRoleDatabase(API_ROLE);
    listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ channel, payload }) => {
      if (channel === MARKERS) {
        lastMarker = Number(payload);
      } else {
        received.push(payload ?? '');
      }
    });
    await listen.query('LISTEN "wallet_account_changed"');
    await listen.query(`LISTEN "${MARKERS}"`);
  }, 60_000);

  afterAll(async () => {
    await listen?.end();
    await sync?.close();
    await api?.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query('DELETE FROM "btc_watched_address"');
    await owner.query('DELETE FROM "btc_transaction"');
    await owner.query('DELETE FROM "wallet_account"');
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1), ($2), ($3)', [A, B, C]);
    const [descriptor] = (await owner.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ($1, $2, 'wpkh(live)', ${fixtureAccountKeySql("'wpkh(live)'")}) RETURNING "id"`,
      [CHAIN, A],
    )) as { id: string }[];
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
       VALUES ($1, $2, $3, 0, 0), ($1, $4, NULL, NULL, NULL), ($1, $5, NULL, NULL, NULL), ($1, $6, NULL, NULL, NULL)`,
      [CHAIN, DESCRIPTOR_ADDRESS, descriptor.id, REQUESTED_ADDRESS, HELD_ADDRESS, NOBODY_ADDRESS],
    );
    await owner.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ($1, $2, $3)`,
      [CHAIN, B, REQUESTED_ADDRESS],
    );
    const [wallet] = (await owner.query(
      `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2) RETURNING "id"`,
      [C, CHAIN],
    )) as { id: string }[];
    await owner.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
       VALUES ($1, $2, $3, $4, 'wpkh')`,
      [wallet.id, C, CHAIN, HELD_ADDRESS],
    );
    // No wait here: `notified` drains the notifications of this setup inside the test body, before every write it
    // measures.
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

  /** The notifications `write` caused, in order. */
  async function notified(write: () => Promise<unknown>): Promise<string[]> {
    // The notifications of the test's own setup writes come first.
    await settle();
    received = [];
    await write();
    await settle();
    return [...received];
  }

  const store = () => new BitcoinStore(sync, CHAIN);

  describe('the chain of an address', () => {
    it('notifies the descriptor account once for a mempool transaction, its confirmation, and its drop', async () => {
      expect(await notified(() => store().saveAddressSync(mempool('s1', 50_000n)))).toEqual([`${A}:chain`]);

      const confirmed: AddressSync = {
        ...mempool('s2', 0n),
        confirmedBalance: 50_000n,
        transactions: [{ ...mempool('s2', 0n).transactions[0], blockHeight: 101, blockHash: 'b'.repeat(64) }],
        addressTransactions: [{ txid: TXID, received: 50_000n, sent: 0n, blockHeight: 101, blockTime: null }],
      };
      expect(await notified(() => store().saveAddressSync(confirmed))).toEqual([`${A}:chain`]);

      await store().saveAddressSync(mempool('s3', 50_000n));
      const dropped: AddressSync = {
        ...mempool('s4', 0n),
        transactions: [],
        addressTransactions: [],
        utxos: [],
      };
      expect(await notified(() => store().saveAddressSync(dropped))).toEqual([`${A}:chain`]);
      const [row] = (await owner.query('SELECT "status" FROM "btc_transaction" WHERE "txid" = $1', [TXID])) as {
        status: string;
      }[];
      expect(row.status).toBe('dropped');
    });

    it('notifies the accounts that asked for an address and the wallets that hold it, and nobody else', async () => {
      const sync = (address: string) => store().saveAddressSync({ ...mempool('r1', 1n), address });
      expect(await notified(() => sync(REQUESTED_ADDRESS))).toEqual([`${B}:chain`]);
      expect(await notified(() => sync(HELD_ADDRESS))).toEqual([`${C}:chain`]);
      expect(await notified(() => sync(NOBODY_ADDRESS))).toEqual([]);
    });

    it('notifies a rollback after a reorg and an address put into quarantine', async () => {
      await store().saveAddressSync({
        ...mempool('c1', 0n),
        confirmedBalance: 1n,
        transactions: [{ ...mempool('c1', 0n).transactions[0], blockHeight: 150, blockHash: 'c'.repeat(64) }],
        addressTransactions: [{ txid: TXID, received: 1n, sent: 0n, blockHeight: 150, blockTime: null }],
      });
      await owner.query(`INSERT INTO "btc_block" VALUES ($1, 150, $2, now())`, [CHAIN, 'c'.repeat(64)]);
      // Once with the mark to read the address again, once with the rollback itself.
      expect(await notified(() => store().rollback(149))).toEqual([`${A}:chain`, `${A}:chain`]);
      expect(await notified(() => store().markAddressError(DESCRIPTOR_ADDRESS, new Error('x')))).toEqual([
        `${A}:chain`,
      ]);
    });

    it('notifies every account of a rollback with the transaction that rolls back, not only with the marks before it', async () => {
      for (const [index, address] of [DESCRIPTOR_ADDRESS, REQUESTED_ADDRESS, HELD_ADDRESS, NOBODY_ADDRESS].entries()) {
        const txid = String(index).repeat(64);
        const block = { txid, blockHeight: 150, blockTime: null };
        await store().saveAddressSync({
          ...mempool('c1', 0n),
          address,
          confirmedBalance: 1n,
          transactions: [{ ...block, rawHex: RAW, blockHash: 'c'.repeat(64), fee: 200n, vsize: 141 }],
          addressTransactions: [{ ...block, received: 1n, sent: 0n }],
          utxos: [{ txid, vout: 0, value: 1n, script: '0014', blockHeight: 150, spentByTxid: null }],
        });
      }
      const heights = async () =>
        (await owner.query(`SELECT DISTINCT "block_height" AS "height" FROM "btc_utxo"`)).map(
          (row: { height: number | null }) => row.height,
        );
      const everyone = [A, B, C].map((account) => `${account}:chain`);
      const pausing: ConstructorParameters<typeof BitcoinStore>[0] = {
        query: sync.query.bind(sync) as never,
        transaction: async (work) => {
          // An app that reloads on the event of the marks still sees the confirmed coins.
          await settle();
          expect([...received].sort()).toEqual(everyone);
          expect(await heights()).toEqual([150]);
          received = [];
          return sync.transaction(work);
        },
      };
      const events = await notified(() => new BitcoinStore(pausing, CHAIN).rollback(149));
      expect(events.sort()).toEqual(everyone);
      expect(await heights()).toEqual([null]);
    });

    it('sends nothing for the bookkeeping of an address', async () => {
      await store().saveAddressSync(mempool('k1', 5n));
      expect(
        await notified(async () => {
          await store().setScripthash(DESCRIPTOR_ADDRESS, 'f'.repeat(64));
          await store().confirm('f'.repeat(64));
          await sync.query(
            `UPDATE "btc_watched_address" SET "failed_attempts" = 3, "next_retry_at" = now() WHERE "address" = $1`,
            [DESCRIPTOR_ADDRESS],
          );
          await api.query(`UPDATE "btc_watched_address" SET "last_requested_at" = now() WHERE "address" = $1`, [
            DESCRIPTOR_ADDRESS,
          ]);
          // Writing the same values again is no change.
          await sync.query(
            `UPDATE "btc_watched_address" SET "electrum_status" = 'k1', "status" = 'synced' WHERE "address" = $1`,
            [DESCRIPTOR_ADDRESS],
          );
          await sync.query(`UPDATE "btc_chain_tip" SET "height" = 1`);
          await sync.query(
            `INSERT INTO "btc_fee_estimate" VALUES ($1, '{}'::jsonb, now()) ON CONFLICT ("blockchain") DO NOTHING`,
            [CHAIN],
          );
        }),
      ).toEqual([]);
    });

    it('sends nothing for a write that rolls back', async () => {
      expect(
        await notified(() =>
          sync
            .transaction(async (tx) => {
              await tx.query(`UPDATE "btc_watched_address" SET "electrum_status" = 'gone' WHERE "address" = $1`, [
                DESCRIPTOR_ADDRESS,
              ]);
              throw new Error('abort');
            })
            .catch(() => undefined),
        ),
      ).toEqual([]);
    });
  });

  describe('outgoing payments', () => {
    const queue = () =>
      api.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
           "amount", "fee", "destination")
         VALUES ($1, $2, $3, '00', '[]'::jsonb, 1, 1, 'x')`,
        [CHAIN, TXID, A],
      );

    it('notifies the queuing of wallet-api and every status change of the broadcaster', async () => {
      expect(await notified(queue)).toEqual([`${A}:chain`]);
      expect(
        await notified(() =>
          sync.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast', "broadcast_at" = now()`),
        ),
      ).toEqual([`${A}:chain`]);
      expect(
        await notified(() =>
          sync.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'confirmed', "block_height" = 120`),
        ),
      ).toEqual([`${A}:chain`]);
    });

    it('sends nothing for a retry that keeps the status', async () => {
      await queue();
      expect(
        await notified(() =>
          sync.query(
            `UPDATE "btc_outgoing_transaction" SET "attempts" = "attempts" + 1, "next_attempt_at" = now(),
               "last_error" = 'timeout', "updated_at" = now()`,
          ),
        ),
      ).toEqual([]);
    });

    // Migration 1799562480000-PreparedPaymentNoTimeLimit: the coins of the payment are free while the node refuses it
    // for its fee, and nothing else of the row changes.
    it('notifies when the node begins or ends to refuse a payment for its fee, not each attempt', async () => {
      await queue();
      await sync.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast', "broadcast_at" = now()`);
      const answered = (error: string | null) =>
        notified(() =>
          sync.query(`UPDATE "btc_outgoing_transaction" SET "attempts" = "attempts" + 1, "last_error" = $1`, [error]),
        );
      for (const [error, events] of [
        ['timeout', []],
        ['mempool min fee not met, 282 < 1410', [`${A}:chain`]],
        ['mempool min fee not met, 282 < 1500', []],
        ['Min Relay Fee Not Met, 14 < 141', []],
        ['timeout', [`${A}:chain`]],
        ['min relay fee not met', [`${A}:chain`]],
        [null, [`${A}:chain`]],
        [null, []],
      ] as const) {
        expect([error, await answered(error)]).toEqual([error, events]);
      }
    });
  });

  describe('the merged history', () => {
    const entry = (id: string) =>
      sync.query(
        `INSERT INTO "wallet_history_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
         VALUES ($1, $2, 'receive', 'completed', now(), '{}'::jsonb, '{}'::jsonb)`,
        [A, id],
      );

    it('notifies once per account and statement, for insert, update, and delete', async () => {
      expect(
        await notified(() =>
          sync.query(
            `INSERT INTO "wallet_history_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
             SELECT a, 'c-' || n, 'receive', 'completed', now(), '{}'::jsonb, '{}'::jsonb
             FROM unnest($1::uuid[]) a, generate_series(1, 3) n`,
            [[A, B]],
          ),
        ),
      ).toEqual(expect.arrayContaining([`${A}:history`, `${B}:history`]));
      expect(received).toHaveLength(2);
      expect(await notified(() => sync.query(`UPDATE "wallet_history_entry" SET "state" = 'failed'`))).toHaveLength(2);
      expect(
        await notified(() => sync.query(`DELETE FROM "wallet_history_entry" WHERE "wallet_account_id" = $1`, [A])),
      ).toEqual([`${A}:history`]);
    });

    it('notifies a replacement in one transaction once, and nothing for a statement without rows', async () => {
      await entry('c-1');
      expect(
        await notified(() =>
          sync.transaction(async (tx) => {
            await tx.query(`DELETE FROM "wallet_history_entry" WHERE "wallet_account_id" = $1`, [A]);
            await tx.query(
              `INSERT INTO "wallet_history_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
               VALUES ($1, 'c-2', 'send', 'pending', now(), '{}'::jsonb, '{}'::jsonb)`,
              [A],
            );
          }),
        ),
      ).toEqual([`${A}:history`]);
      expect(
        await notified(() =>
          sync.query(`UPDATE "wallet_history_entry" SET "state" = 'failed' WHERE "wallet_account_id" = $1`, [C]),
        ),
      ).toEqual([]);
    });
  });

  describe('the DFX link and the fiat balances', () => {
    const link = () =>
      api.query(
        `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id")
         VALUES ($1, 'active', decode(repeat('ab', 80), 'hex'), '0123456789abcdef')`,
        [A],
      );
    const balance = (available: string) =>
      sync.query(
        `INSERT INTO "fiat_balance" VALUES ($1, 'EUR', $2, 0, 0, now(), now())
         ON CONFLICT ("wallet_account_id", "currency") DO UPDATE SET "available" = EXCLUDED."available",
           "source_updated_at" = EXCLUDED."source_updated_at", "synced_at" = EXCLUDED."synced_at"`,
        [A, available],
      );
    const movement = (amount: string) =>
      sync.query(
        `INSERT INTO "fiat_balance_movement" ("wallet_account_id", "id", "type", "currency", "amount",
           "available_delta", "reserved_delta", "created", "synced_at")
         VALUES ($1, 'm-1', 'DepositCredited', 'EUR', $2, $2, 0, now() - interval '1 day', now())
         ON CONFLICT ("wallet_account_id", "id") DO UPDATE SET "amount" = EXCLUDED."amount",
           "available_delta" = EXCLUDED."available_delta", "synced_at" = EXCLUDED."synced_at"`,
        [A, amount],
      );

    it('notifies link, unlink, and refusal, but not the sync bookkeeping of the link', async () => {
      expect(await notified(link)).toEqual([`${A}:history,fiat`]);
      expect(
        await notified(() =>
          sync.query(
            `UPDATE "dfx_link" SET "last_sync_at" = now(), "next_sync_at" = now(), "failures" = 1, "last_error" = 'x',
               "updated_at" = now()`,
          ),
        ),
      ).toEqual([]);
      expect(await notified(() => api.query(`UPDATE "dfx_link" SET "state" = 'revoking'`))).toEqual([
        `${A}:history,fiat`,
      ]);
    });

    it('notifies a changed balance or movement, not the same values synced again', async () => {
      await link();
      expect(await notified(() => balance('10.00'))).toEqual([`${A}:fiat`]);
      expect(await notified(() => balance('10.00'))).toEqual([]);
      expect(await notified(() => balance('12.50'))).toEqual([`${A}:fiat`]);
      expect(await notified(() => movement('5.00'))).toEqual([`${A}:fiat`]);
      expect(await notified(() => movement('5.00'))).toEqual([]);
      expect(await notified(() => movement('6.00'))).toEqual([`${A}:fiat`]);
      expect(await notified(() => sync.query(`DELETE FROM "fiat_balance_movement"`))).toEqual([`${A}:fiat`]);
      expect(await notified(() => sync.query(`DELETE FROM "fiat_balance"`))).toEqual([`${A}:fiat`]);
    });

    it('notifies the first fiat sync and an error that starts or ends, not each attempt', async () => {
      await link();
      expect(
        await notified(() => sync.query(`INSERT INTO "fiat_sync_state" VALUES ($1, NULL, now(), 'down')`, [A])),
      ).toEqual([`${A}:fiat`]);
      expect(await notified(() => sync.query(`UPDATE "fiat_sync_state" SET "attempted_at" = now()`))).toEqual([]);
      expect(
        await notified(() => sync.query(`UPDATE "fiat_sync_state" SET "synced_at" = now(), "error" = NULL`)),
      ).toEqual([`${A}:fiat`]);
      expect(
        await notified(() => sync.query(`UPDATE "fiat_sync_state" SET "synced_at" = now(), "attempted_at" = now()`)),
      ).toEqual([]);
    });
  });

  describe('the portfolio', () => {
    const account = () =>
      sync.query(`INSERT INTO "portfolio_account" VALUES ($1, 'w', 'i', now(), now(), now(), 1, 1, 1)`, [A]);
    const holding = () =>
      sync.query(
        `INSERT INTO "portfolio_holding" VALUES ($1, 'BitcoinRegtest:BTC', 'chain', 'synced', 5, true, 1, 1, 1, 8,
           'BTC')`,
        [A],
      );

    it('notifies a computation and a revaluation, not a look of the job', async () => {
      expect(await notified(account)).toEqual([`${A}:portfolio`]);
      expect(await notified(holding)).toEqual([`${A}:portfolio`]);
      expect(
        await notified(() => sync.query(`UPDATE "portfolio_account" SET "checked_at" = now(), "inputs_key" = 'j'`)),
      ).toEqual([]);
      expect(await notified(() => sync.query(`UPDATE "portfolio_holding" SET "value_chf" = 2`))).toEqual([
        `${A}:portfolio`,
      ]);
      expect(await notified(() => sync.query(`UPDATE "portfolio_account" SET "total_chf" = 2`))).toEqual([
        `${A}:portfolio`,
      ]);
      expect(
        await notified(() => sync.query(`UPDATE "portfolio_holding" SET "decimals" = 8, "price_asset" = 'BTC'`)),
      ).toEqual([]);
      expect(await notified(() => sync.query(`DELETE FROM "portfolio_account"`))).toEqual(
        expect.arrayContaining([`${A}:portfolio`]),
      );
    });
  });

  describe('the functions and the migration', () => {
    it('may not be called directly by either role', async () => {
      for (const db of [api, sync]) {
        for (const fn of LIVE_FUNCTIONS) {
          await expect(db.query(`SELECT "${fn}"()`)).rejects.toThrow(/permission denied/);
        }
      }
    });

    it('migrates down and up again', async () => {
      const runner = owner.createQueryRunner();
      const triggers = async () =>
        (
          (await runner.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE 'live\\_%'`)) as {
            n: number;
          }[]
        )[0].n;
      try {
        const migration = new LiveAccountEvents1799210000000();
        expect(await triggers()).toBe(1 + LIVE_ROW_TRIGGERS.length + LIVE_HISTORY_TRIGGERS.length);
        await migration.down(runner);
        expect(await triggers()).toBe(0);
        expect(await notified(() => store().saveAddressSync(mempool('d1', 1n)))).toEqual([]);
        await migration.up(runner);
        expect(await triggers()).toBe(1 + LIVE_ROW_TRIGGERS.length + LIVE_HISTORY_TRIGGERS.length);
        expect(await notified(() => store().saveAddressSync(mempool('d2', 2n)))).toEqual([`${A}:chain`]);
      } finally {
        await runner.release();
      }
    });
  });

  it('reaches the stream of the account through the process listener on the TypeORM pool', async () => {
    const source = new DataSource({ type: 'postgres', url: testDatabaseUrl() });
    await source.initialize();
    const states = new AssetStateStore(source);
    const hub = new LiveEventsHub(featuresWith({}), networksWith(), poolConnectionSource(source), states);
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
      hub.add(A, sink);
      hub.add(B, other);
      await store().saveAddressSync(mempool('e2e', 7n));
      const kinds = await arrived;
      expect(kinds).toEqual(['chain']);
      expect(other.changed).not.toHaveBeenCalled();
    } finally {
      hub.onModuleDestroy();
      await source.destroy();
    }
  });
});
