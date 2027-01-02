import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { EVERY_ACCOUNT, LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import { SyncDatabase } from '../../../src/sync/database';
import {
  NODE_TIMEOUT_MS,
  WAYSTONE_SHARED_NODE_METHODS,
  WaystoneNodeClient,
} from '../../../src/sync/waystone/waystone-node-client';
import { WAYSTONE_RUN_LIMIT_MS } from '../../../src/sync/waystone/waystone-job';
import { SCAN_CHUNK, waystoneSharedJob } from '../../../src/sync/waystone/waystone-shared-job';
import { GRANT_AMOUNT_SATS, GrantReserve } from '../../../src/sync/waystone/waystone-grant-reserve';
import { OWN_CHANGE_GRANTS, WaystoneGrantStore } from '../../../src/sync/waystone/waystone-grant-store';
import { recordUtxoScan, storeNodeState } from '../../../src/sync/waystone/waystone-store';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { TRIPLE_KEY_TYPE, liveOutput } from '../../../src/waystone/live/live-keys';
import { WaystoneLiveService } from '../../../src/waystone/live/live.service';
import { fromHex } from '../../../src/waystone/p2mr';
import { pollUntil } from '../../support/poll';
import { K1_KEY, P521_KEY } from '../../waystone/live/live.fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { MOCK_COOKIE, WaystoneNodeMock, inputOf, scanOf } from '../support/waystone-node-mock';

/**
 * A run of the shared job with many live addresses, each with one output (docs/sync-service.md, "Shared mode",
 * "Limits"). `WAYSTONE_VOLUME_ACCOUNTS` names the numbers of accounts, separated by commas; for the figures of a pull
 * request: `WAYSTONE_VOLUME_ACCOUNTS=1000,10000,100000`. It prints how long each run took and asserts only what the runs
 * asked for and wrote, never a time. The node is a mock: the time a real node needs to scan its coins is not in the
 * figures. It prints the same way how long the events of a change take that tells every account, and a new registration
 * of a stable address with its grant.
 */
const ACCOUNTS = (process.env.WAYSTONE_VOLUME_ACCOUNTS ?? '1000').split(',').map(Number);

describe('the shared Waystone job at volume (Postgres)', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let node: WaystoneNodeMock;
  const figures: Record<string, unknown>[] = [];

  beforeAll(async () => {
    owner = await freshSchema();
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${SYNC_ROLE}`);
    db = SyncDatabase.connect(url.toString(), new MemoryLogger(), undefined, { max: 1 });
  });

  afterAll(async () => {
    console.log(JSON.stringify({ runLimitMs: WAYSTONE_RUN_LIMIT_MS, figures }, null, 1));
    await db?.close();
    await owner?.destroy();
  });

  /** Accounts 1 to `count`, each with a live address. */
  const store = async (count: number) => {
    await owner.query(
      `INSERT INTO "wallet_account" ("id")
       SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid FROM generate_series(1, $1::int) n`,
      [count],
    );
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
       SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'secp256k1+secp521r1+shrincs', 'aa', 'address-' || n,
           '5220' || lpad(n::text, 64, '0'), 'bb', 'cc', 67, 3
         FROM generate_series(1, $1::int) n`,
      [count],
    );
  };

  /** The median and the slowest of `ms`. */
  const spread = (ms: number[]) => {
    const sorted = [...ms].sort((a, b) => a - b).map((value) => Math.round(value * 10) / 10);
    return { medianMs: sorted[Math.floor(sorted.length / 2)], slowestMs: sorted[sorted.length - 1] };
  };

  beforeEach(async () => {
    await owner.query(
      `TRUNCATE "sync_job_state", "wallet_account", "waystone_grant", "waystone_utxo", "waystone_node_state", "waystone_chain_block" CASCADE`,
    );
    node = new WaystoneNodeMock();
  });

  afterEach(() => node.close());

  /** How many stored outputs each transaction wrote, the largest number first. */
  const writers = async (): Promise<number[]> => {
    const rows = await owner.query(
      `SELECT count(*)::int AS "n" FROM "waystone_utxo" GROUP BY "xmin"::text ORDER BY count(*) DESC`,
    );
    return rows.map((row: { n: number }) => row.n);
  };

  it.each(ACCOUNTS)(
    'finds the change of the newest of %s confirmed grants',
    async (grants) => {
      // A test scalar only, never an operator key. The bytes are those of a real grant, the txid is one of its own.
      const reserve = GrantReserve.fromHex('01'.repeat(32));
      const input = { txid: 'aa'.repeat(32), vout: 0, amountSats: 10 * GRANT_AMOUNT_SATS };
      const { hex, changeSats } = reserve.sign([input], `5220${'07'.repeat(32)}`);
      await owner.query(
        `INSERT INTO "waystone_grant" ("id", "address", "script_pubkey", "rules_version", "status", "txid", "signed_tx",
           "height", "block_hash")
         SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'address-' || n,
             '5220' || lpad(n::text, 64, '0'), 3, 'confirmed', lpad(n::text, 64, 'a'), $2, 100 + n, lpad(n::text, 64, '0')
           FROM generate_series(1, $1::int) n ORDER BY md5(n::text)`,
        [grants, hex],
      );
      // Each but the newest spends the change of the one before it.
      await owner.query(
        `INSERT INTO "waystone_grant_input" ("grant_id", "txid", "vout", "amount_sats")
         SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, lpad((n - 1)::text, 64, 'a'), 1, 1
           FROM generate_series(1, $1::int) n`,
        [grants],
      );
      await owner.query('ANALYZE "waystone_grant", "waystone_grant_input"');
      const store = new WaystoneGrantStore(db);
      const ms: number[] = [];
      for (let n = 0; n < 11; n++) {
        const started = performance.now();
        expect(await store.ownChange(reserve)).toEqual([
          {
            txid: String(grants).padStart(64, 'a'),
            vout: 1,
            amountSats: changeSats,
            height: 100 + grants,
            held: false,
          },
        ]);
        ms.push(Math.round(performance.now() - started));
      }
      ms.sort((a, b) => a - b);
      figures.push({ grants, run: `change of the newest ${OWN_CHANGE_GRANTS}`, medianMs: ms[5], slowestMs: ms[10] });
    },
    3_600_000,
  );

  it.each(ACCOUNTS)(
    'asks for %s addresses in bounded calls and writes only what changed',
    async (accounts) => {
      await store(accounts);
      const port = await node.listen();
      /** The addresses whose output was spent and paid again, in a block of its own. */
      let moved = 0;
      /** The output of an address: in one of 90 blocks, so the proof reads them as it does on a real chain. */
      const outputOf = (n: number, again: boolean) => ({
        txid: `${again ? 'b' : 'a'}${String(n).padStart(63, '0')}`,
        vout: 0,
        scriptPubKey: `5220${String(n).padStart(64, '0')}`,
        amount: 0.0001,
        height: again ? 95 : 1 + (n % 90),
        coinbase: false,
      });
      const { getblock } = node.handlers;
      node.handlers.getblock = (params) => {
        const block = getblock(params) as { height: number; tx: unknown[] };
        const paid = [];
        if (block.height <= 90) {
          for (let n = block.height - 1 || 90; n <= accounts; n += 90) {
            paid.push(outputOf(n, false));
          }
        } else if (block.height === 95) {
          for (let n = 1; n <= moved; n++) {
            paid.push(outputOf(n, true));
          }
        }
        const tx = [
          ...block.tx,
          ...paid.map(({ txid, amount, scriptPubKey }) => ({
            txid,
            vin: [inputOf(txid)],
            vout: [{ n: 0, value: amount, scriptPubKey: { hex: scriptPubKey } }],
            fee: 0,
          })),
        ];
        return { ...block, nTx: tx.length, tx };
      };
      node.handlers.scantxoutset = ([, descriptors]) => ({
        success: true,
        height: node.height,
        bestblock: node.blockHash(node.height),
        ...scanOf(
          (descriptors as { desc: string }[]).map(({ desc }) => {
            const n = Number(desc.slice('raw(5220'.length, -1));
            const output = outputOf(n, n <= moved);
            return { ...output, blockhash: node.blockHash(output.height) };
          }),
        ),
      });
      const job = waystoneSharedJob(
        db,
        new WaystoneNodeClient(
          port,
          '/c',
          undefined,
          async () => MOCK_COOKIE,
          NODE_TIMEOUT_MS,
          WAYSTONE_SHARED_NODE_METHODS,
        ),
        new WaystoneSubmitClient(0, '/t'),
        new MemoryLogger(),
        Date.now,
        null,
        false,
        // The figures show whether a run stays within its limit; here it never ends one.
        { limitMs: Infinity },
      );
      const measured = async (run: string) => {
        const started = performance.now();
        await job.run();
        figures.push({ accounts, run, ms: Math.round(performance.now() - started) });
      };

      await measured('all new');
      expect(await writers()).toEqual([accounts]);
      await measured('nothing changed');
      expect(await writers()).toEqual([accounts]);
      moved = Math.ceil(accounts / 100);
      await measured('1 % changed');
      expect(await writers()).toEqual([accounts - moved, moved]);
      const scans = node.calls.filter((call) => call.method === 'scantxoutset');
      expect(scans).toHaveLength(3 * Math.ceil(accounts / SCAN_CHUNK));
      expect(Math.max(...scans.map((call) => (call.params[1] as unknown[]).length))).toBeLessThanOrEqual(SCAN_CHUNK);
    },
    // Long enough for the largest number on a slow machine: no time fails it.
    3_600_000,
  );

  it.each(ACCOUNTS)(
    'tells each of %s accounts once when the scan changes, and sends one event for all when the node flips in each run',
    async (accounts) => {
      await store(accounts);
      const listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      let received = 0;
      let forAll = 0;
      listen.on('notification', ({ payload }) => {
        received++;
        forAll += payload === `${EVERY_ACCOUNT}:chain` ? 1 : 0;
      });
      await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
      /** Changes the state 10 times; `expected` events follow each time. */
      const measured = async (change: string, expected: number, write: (n: number) => Promise<void>) => {
        const written: number[] = [];
        const told: number[] = [];
        for (let n = 0; n < 10; n++) {
          received = 0;
          const started = performance.now();
          await write(n);
          written.push(performance.now() - started);
          await pollUntil(() => received >= expected, 1);
          told.push(performance.now() - started);
          expect(received).toBe(expected);
        }
        figures.push({ accounts, change, events: expected, committed: spread(written), arrived: spread(told) });
      };
      try {
        await measured('the scan', accounts, (n) =>
          db.transaction((tx) => recordUtxoScan(tx, n % 2 === 0 ? null : 'busy')),
        );
        expect(forAll).toBe(0);
        await measured('the node', 1, (n) =>
          db.transaction((tx) => storeNodeState(tx, n % 2 === 0 ? 'ok' : 'unavailable', 100, null)),
        );
        expect(forAll).toBe(10);
      } finally {
        await listen.end();
      }
    },
    3_600_000,
  );

  it.each(ACCOUNTS)(
    'registers a stable address with its grant beside %s accounts',
    async (accounts) => {
      await store(accounts);
      await owner.query(
        `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "rules_version")
         SELECT gen_random_uuid(), a."wallet_account_id", a."address", a."script_pubkey", 3 FROM "waystone_live_address" a`,
      );
      await owner.query('ANALYZE "wallet_account", "waystone_live_address", "waystone_grant"');
      await storeNodeState(db, 'ok', 100, null);
      const url = new URL(testDatabaseUrl());
      url.searchParams.set('options', `-c role=${API_ROLE}`);
      const api = new DataSource({ type: 'postgres', url: url.toString() });
      await api.initialize();
      try {
        const service = new WaystoneLiveService(api);
        const ms: number[] = [];
        for (let n = 1; n <= 101; n++) {
          const account = `00000000-0000-4000-8001-${String(n).padStart(12, '0')}`;
          await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [account]);
          const publicKey = `43${K1_KEY}${P521_KEY}${'cd'.repeat(44)}${n.toString(16).padStart(8, '0')}`;
          const { address } = liveOutput(fromHex(publicKey));
          const started = performance.now();
          const answer = await service.registerAddress(
            account,
            { keyType: TRIPLE_KEY_TYPE, publicKey, address, stableAddress: true },
            { stable: true, grant: true },
          );
          // The commit is in the time: the answer comes after it.
          ms.push(performance.now() - started);
          expect(answer.welcomeGrant).toMatchObject({ status: 'pending' });
        }
        figures.push({ accounts, run: 'a new stable address with its grant', ...spread(ms) });
      } finally {
        await api.destroy();
      }
    },
    3_600_000,
  );
});
