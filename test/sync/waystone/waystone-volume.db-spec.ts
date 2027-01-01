import { DataSource } from 'typeorm';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { SyncDatabase } from '../../../src/sync/database';
import {
  NODE_TIMEOUT_MS,
  WAYSTONE_SHARED_NODE_METHODS,
  WaystoneNodeClient,
} from '../../../src/sync/waystone/waystone-node-client';
import { SCAN_CHUNK, WAYSTONE_RUN_LIMIT_MS, waystoneSharedJob } from '../../../src/sync/waystone/waystone-shared-job';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { MOCK_COOKIE, WaystoneNodeMock } from '../support/waystone-node-mock';

/**
 * A run of the shared job with many live addresses, each with one output (docs/sync-service.md, "Shared mode",
 * "Limits"). `WAYSTONE_VOLUME_ACCOUNTS` names the numbers of accounts, separated by commas; for the figures of a pull
 * request: `WAYSTONE_VOLUME_ACCOUNTS=1000,10000,100000`. It prints how long each run took and asserts only what the runs
 * asked for and wrote, never a time. The node is a mock: the time a real node needs to scan its coins is not in the
 * figures.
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

  beforeEach(async () => {
    await owner.query(
      `TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state", "waystone_chain_block" CASCADE`,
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
    'asks for %s addresses in bounded calls and writes only what changed',
    async (accounts) => {
      await owner.query(
        `INSERT INTO "wallet_account" ("id")
         SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid FROM generate_series(1, $1::int) n`,
        [accounts],
      );
      await owner.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
           "leaf_script", "control_block", "key_version")
         SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'secp521r1', 'aa', 'address-' || n,
             '5220' || lpad(n::text, 64, '0'), 'bb', 'cc', 161
           FROM generate_series(1, $1::int) n`,
        [accounts],
      );
      const port = await node.listen();
      /** The addresses whose output was spent and paid again. */
      let moved = 0;
      node.handlers.scantxoutset = ([, descriptors]) => ({
        success: true,
        unspents: (descriptors as { desc: string }[]).map(({ desc }) => {
          const n = Number(desc.slice('raw(5220'.length, -1));
          return {
            txid: `${n <= moved ? 'b' : 'a'}${String(n).padStart(63, '0')}`,
            vout: 0,
            scriptPubKey: desc.slice('raw('.length, -1),
            amount: 0.0001,
            height: 90,
          };
        }),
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
});
