/**
 * The shared mode of the live Waystone path against a real patched node (README.md, "Live regtest path"; mode
 * `shared`). Run by hand, like the other regtest tests (`npm run test:sync:regtest`), with:
 *
 * - `WAYSTONE_BITCOIND`: `bitcoind` of Bitcoin Core 31.3 with `waystone-experimental-v31.3.patch` of
 *   waystoneinfo/waystone.info (`WAYSTONE_HARNESS=1 bash harness/regtest-node/run.sh build`), the node that enforces
 *   rules version 3 of the standard (https://waystone.info/standard/);
 * - `WAYSTONE_WALLET_BUNDLE`: `@dfx.swiss/wallet` of the same generation as one CommonJS file, for example
 *   `echo "export { WaystoneTripleWallet, KeyRing } from '@dfx.swiss/wallet'; export { generateMnemonic } from
 *   '@scure/bip39'; export { wordlist } from '@scure/bip39/wordlists/english';" > entry.mjs && npx esbuild entry.mjs
 *   --bundle --platform=node --format=cjs --outfile=wallet.cjs` in a directory of its own, with `@dfx.swiss/wallet`
 *   installed there from a release, or built from DFXswiss/packages (`npm ci && npm run build` of the workspace, then
 *   `npm install <packages>/packages/wallet esbuild` in that directory, never in this repository);
 * - `SYNC_TEST_DATABASE_URL`: a Postgres database the test wipes;
 * - optionally `WAYSTONE_SITE`: `harness/site/bin/site.mjs` of waystoneinfo/waystone.info (with `@noble/hashes` and
 *   `@noble/curves`, bundled as one file) for the second part, against the real producer queue.
 *
 * The node plays the shared network: one regtest node with `-waystoneexperimental=1` and, as on the shared network, a
 * login of its own for the sync service, limited by `rpcwhitelist` to the read methods of the shared mode. The test
 * itself plays the operator and the block producer, outside wallet-api: it funds the wallet's address with one
 * coinbase, mines blocks to the burn address, and runs a stand-in of the producer's private submission queue that
 * mines what it was handed with `generateblock`. wallet-api's sync job only reads the node and talks to the queue.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as btc from '@scure/btc-signer';
import { createHmac, randomBytes } from 'node:crypto';
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Server, createServer } from 'node:http';
import { AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { WalletFamilies } from '../../../src/config/wallet-families';
import { WalletFeatures } from '../../../src/config/wallet-features';
import { pollUntil, testEnded, throwIfEnded } from '../../support/poll';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { SyncDatabase } from '../../../src/sync/database';
import type { SyncJob } from '../../../src/sync/job-runner';
import { BLOCK_WATCH_OPTIONS, WaystoneBlockWatch } from '../../../src/sync/waystone/waystone-block-watch';
import { GrantReserve } from '../../../src/sync/waystone/waystone-grant-reserve';
import { WAYSTONE_SHARED_NODE_METHODS, WaystoneNodeClient } from '../../../src/sync/waystone/waystone-node-client';
import { MAX_BLOCKS_PER_RUN, waystoneSharedJob } from '../../../src/sync/waystone/waystone-shared-job';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { BURN_ADDRESS, TRIPLE_KEY_TYPE, tripleVsize, txidOf } from '../../../src/waystone/live/live-keys';
import { fromHex } from '../../../src/waystone/p2mr';
import { parseTransaction } from '../../../src/waystone/p2mr-transaction';
import { WAYSTONE_RULES_VERSION } from '../../../src/waystone/drafts';
import { WaystoneLiveService } from '../../../src/waystone/live/live.service';
import { TestAuthenticator } from '../../architecture/test-authenticator';
import { allFamiliesOn } from '../../wallet-families.fixtures';
import { featuresWith } from '../../wallet-features.fixtures';
import { TRIPLE_SIG, signedTransaction } from '../../waystone/live/live.fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

/** The only limit of this file; the clients of the sync job get it too, so a slow answer never ends a run (A38). */
const TEST_TIMEOUT_MS = 300_000;
jest.setTimeout(TEST_TIMEOUT_MS);

/**
 * `WAYSTONE_REGTEST_REQUIRED=1` (the opt-in Waystone job of `.github/workflows/wallet-api-heavy.yml`): every part of this
 * file must run. A missing input fails the suite here instead of skipping it, so the job can never pass on skipped
 * tests (the job also checks the result file: no pending test, the scenario tests passed).
 */
if (process.env.WAYSTONE_REGTEST_REQUIRED === '1') {
  for (const name of ['WAYSTONE_BITCOIND', 'WAYSTONE_WALLET_BUNDLE', 'WAYSTONE_SITE', 'SYNC_TEST_DATABASE_URL']) {
    if (!process.env[name]) {
      throw new Error(`WAYSTONE_REGTEST_REQUIRED is set, but ${name} is not`);
    }
  }
}

const ACCOUNT = '00000000-0000-4000-8000-00000000c501';
const EXPLORER = 'https://waystone.info/';
/** The fee wallet-api prepares for one input with change (README.md, "The key"). */
const FEE = tripleVsize(1, 2);
/** Wallets of their own seeds (BIP-39 test vectors), opened as the app opens them. */
const MNEMONICS = {
  a: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  b: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  c: 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above',
};

/**
 * The wallet of the app for `account`, straight on the service without the gate of the shared mode: its address is
 * disposable there, so its payments need no confirmation, and another wallet of the account replaces it.
 */
function directWallet(service: WaystoneLiveService, account: string, mnemonic: string): Promise<any> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { WaystoneTripleWallet, KeyRing } = require(process.env.WAYSTONE_WALLET_BUNDLE as string);
  return WaystoneTripleWallet.open({
    api: {
      waystoneLiveAddress: (request: any) => service.registerAddress(account, request),
      waystoneLiveAccount: () => service.account(account, EXPLORER, 'shared'),
      waystoneLivePrepare: (request: any) => service.prepare(account, request),
      waystoneLiveSubmit: (request: any) => service.submit(account, request),
    },
    keys: KeyRing.fromMnemonic(mnemonic, { bitcoinNetwork: 'testnet4' }),
    env: 'dev',
    regtestEnvs: ['dev'],
    config: { features: { waystoneRegtest: true } },
    confirmPayment: async () => undefined,
  });
}

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Unref'd: a wait of a test that timed out keeps no process alive. */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/**
 * One run of the sync job, after which the node state it wrote does not age: wallet-api takes a state older than 60 s
 * for an unavailable node, and how long the test takes until its next call is no part of it (A38). A time in the
 * future counts as no check, so the state is not set ahead: from the first run on it is written again every 10 s with
 * the time of the database, as long as the connection of the test is open. Both times stay equal, as a check of this
 * rules generation writes them.
 */
const runOf = (job: SyncJob, owner: DataSource) => {
  let keep: NodeJS.Timeout | undefined;
  const checkedNow = async (): Promise<void> => {
    if (!owner.isInitialized) return clearInterval(keep);
    await owner.query(
      `UPDATE "waystone_node_state" SET ("checked_at", "rules_checked_at") =
         (SELECT "now"."at", "now"."at" FROM (SELECT clock_timestamp() AS "at") AS "now")`,
    );
  };
  return async (): Promise<void> => {
    await job.run();
    keep ??= setInterval(() => void checkedNow().catch(() => undefined), 10_000).unref();
  };
};

/** One patched regtest node in a directory of its own, with the cookie for the harness and a login for the sync. */
class Node {
  private process?: ChildProcess;
  dir = '';
  port = 0;
  syncLoginPath = '';

  constructor(
    private readonly experimental: 0 | 1,
    private readonly extra: string[] = [],
  ) {}

  async start(): Promise<void> {
    this.dir = await mkdtemp(join(tmpdir(), 'waystone-shared-node-'));
    this.port = await freePort();
    const password = randomBytes(16).toString('hex');
    const salt = randomBytes(16).toString('hex');
    const hmac = createHmac('sha256', salt).update(password).digest('hex');
    this.syncLoginPath = join(this.dir, 'sync.login');
    await writeFile(this.syncLoginPath, `sync:${password}\n`, { mode: 0o600 });
    this.process = spawn(
      process.env.WAYSTONE_BITCOIND as string,
      [
        '-regtest',
        `-datadir=${this.dir}`,
        `-waystoneexperimental=${this.experimental}`,
        '-listen=0',
        '-connect=0',
        '-dnsseed=0',
        '-fixedseeds=0',
        '-natpmp=0',
        '-server=1',
        '-rpcbind=127.0.0.1',
        '-rpcallowip=127.0.0.1',
        `-rpcport=${this.port}`,
        '-printtoconsole=0',
        `-rpcauth=sync:${salt}$${hmac}`,
        `-rpcwhitelist=sync:${WAYSTONE_SHARED_NODE_METHODS.join(',')}`,
        '-rpcwhitelistdefault=0',
        ...this.extra,
      ],
      { stdio: 'ignore' },
    );
    // No deadline of its own (A38), and it ends with the test (test/support/poll.ts).
    const signal = testEnded();
    for (;;) {
      throwIfEnded(signal);
      const up = await this.rpc('getblockcount').then(
        () => true,
        () => false,
      );
      // Also after the step: a test that is over never goes on with the node.
      throwIfEnded(signal);
      if (up) {
        return;
      }
      await sleep(500);
    }
  }

  /** A call of the harness (operator and producer) with the node's cookie. */
  async rpc<T = any>(method: string, ...params: unknown[]): Promise<T> {
    return this.call<T>((await readFile(join(this.dir, 'regtest', '.cookie'), 'utf8')).trim(), method, params);
  }

  /** A call with the sync service's login. */
  async asSync(method: string, ...params: unknown[]): Promise<unknown> {
    return this.call((await readFile(this.syncLoginPath, 'utf8')).trim(), method, params);
  }

  private async call<T>(auth: string, method: string, params: unknown[]): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${this.port}/`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(auth).toString('base64')}` },
      body: JSON.stringify({ jsonrpc: '1.0', id: 1, method, params }),
    });
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : { error: { message: `HTTP ${response.status}` } };
    if (parsed.error) {
      throw new Error(parsed.error.message);
    }
    return parsed.result as T;
  }

  async stop(): Promise<void> {
    if (this.process) {
      await this.rpc('stop').catch(() => undefined);
      await new Promise((resolve) => this.process?.once('exit', resolve));
    }
    // A node whose start ended before its folder existed has nothing to remove.
    if (this.dir) {
      await rm(this.dir, { recursive: true, force: true });
    }
  }
}

/**
 * A stand-in of the block producer's private submission queue (the interface of the shared mode): the test's
 * producer mines every entry that is not in the best chain with `generateblock`.
 */
class Producer {
  private server?: Server;
  port = 0;
  tokenPath = '';
  readonly entries = new Map<string, { hex: string; block: string | null }>();
  readonly posts: string[] = [];

  constructor(
    private readonly node: Node,
    private readonly token = randomBytes(16).toString('hex'),
  ) {}

  async start(dir: string): Promise<void> {
    this.tokenPath = join(dir, 'submit.token');
    await writeFile(this.tokenPath, `${this.token}\n`, { mode: 0o600 });
    this.server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', async () => {
        if (request.headers.authorization !== `Bearer ${this.token}`) {
          response.writeHead(401).end();
          return;
        }
        if (request.method === 'POST' && request.url === '/v1/submit') {
          const { hex } = JSON.parse(body) as { hex: string };
          this.posts.push(hex);
          const decoded = await this.node.rpc<{ txid: string; hash: string }>('decoderawtransaction', hex);
          if (!this.entries.has(decoded.txid)) {
            this.entries.set(decoded.txid, { hex, block: null });
          }
          response.writeHead(202).end(JSON.stringify({ txid: decoded.txid, wtxid: decoded.hash, status: 'queued' }));
          return;
        }
        const txid = /^\/v1\/submit\/([0-9a-f]{64})$/.exec(request.url ?? '')?.[1];
        const entry = txid ? this.entries.get(txid) : undefined;
        if (request.method === 'GET' && entry) {
          response.writeHead(200).end(JSON.stringify({ txid, status: entry.block ? 'mined' : 'queued', reason: null }));
          return;
        }
        response.writeHead(404).end('{}');
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    this.port = (this.server?.address() as AddressInfo).port;
  }

  /** One block: every queued entry (one each, with `generateblock`), or one empty block to the burn address. */
  async tick(): Promise<string[]> {
    const mined: string[] = [];
    for (const entry of this.entries.values()) {
      const inChain = entry.block && (await this.node.rpc('getblockheader', entry.block)).confirmations >= 0;
      if (!inChain) {
        entry.block = (await this.node.rpc<{ hash: string }>('generateblock', BURN_ADDRESS, [entry.hex])).hash;
        mined.push(entry.block);
      }
    }
    if (mined.length === 0) {
      mined.push(...(await this.node.rpc<string[]>('generatetoaddress', 1, BURN_ADDRESS)));
    }
    return mined;
  }

  forget(): void {
    this.entries.clear();
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

const describeWithNode = process.env.WAYSTONE_BITCOIND && process.env.WAYSTONE_WALLET_BUNDLE ? describe : describe.skip;

describeWithNode('the shared Waystone mode against a patched regtest node', () => {
  let node: Node;
  let producer: Producer;
  let owner: DataSource;
  let api: DataSource;
  let db: SyncDatabase;
  let service: WaystoneLiveService;
  let log: MemoryLogger;
  let run: () => Promise<unknown>;
  const evidence: Record<string, unknown> = {};

  const payments = () =>
    owner.query(
      `SELECT "txid", "status", "block_hash", "height", "submit_count" FROM "waystone_payment" ORDER BY "created_at"`,
    );
  const tip = async () => node.rpc<number>('getblockcount');

  beforeAll(async () => {
    node = new Node(1);
    await node.start();
    producer = new Producer(node);
    await producer.start(node.dir);
    owner = await freshSchema();
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    service = new WaystoneLiveService(api);
    db = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    log = new MemoryLogger();
    const job = waystoneSharedJob(
      db,
      new WaystoneNodeClient(
        node.port,
        node.syncLoginPath,
        undefined,
        undefined,
        TEST_TIMEOUT_MS,
        WAYSTONE_SHARED_NODE_METHODS,
      ),
      new WaystoneSubmitClient(producer.port, producer.tokenPath, undefined, undefined, TEST_TIMEOUT_MS),
      log,
    );
    run = runOf(job, owner);
  });

  afterAll(async () => {
    await producer?.stop();
    await node?.stop();
    await db?.close();
    await api?.destroy();
    await owner?.destroy();
    // eslint-disable-next-line no-console
    console.log(`waystone shared evidence ${JSON.stringify(evidence, null, 2)}`);
  });

  it('gives the sync login only the read methods: no generate*, no relay', async () => {
    expect(await node.asSync('getblockcount')).toBe(0);
    for (const method of ['generatetoaddress', 'generateblock', 'sendrawtransaction', 'getrawtransaction']) {
      await expect(node.asSync(method)).rejects.toThrow(/HTTP 403/);
    }
    const info = await node.rpc('getblockchaininfo');
    expect([info.chain, info.waystone_rules_version]).toEqual(['regtest', WAYSTONE_RULES_VERSION]);
  });

  it('funds the wallet with one producer coinbase, relays a published wallet spend through the queue, and confirms it by its block', async () => {
    const wallet = await directWallet(service, ACCOUNT, MNEMONICS.a);
    const other = await directWallet(service, ACCOUNT, MNEMONICS.b);
    // The operator: one coinbase to the wallet's address, matured by the producer's blocks to the burn address.
    await node.rpc('generatetoaddress', 1, BURN_ADDRESS);
    await run();
    await wallet.address();
    const [funding] = await node.rpc<string[]>('generatetoaddress', 1, wallet.ownAddress);
    await node.rpc('generatetoaddress', 100, BURN_ADDRESS);
    await run();
    const account = await wallet.account();
    expect(account).toMatchObject({
      mode: 'shared',
      explorerUrl: EXPLORER,
      node: { status: 'ok', height: 102 },
      faucet: { available: false, remaining: 0 },
    });
    expect(account.utxos).toEqual([
      expect.objectContaining({ height: 2, amountSats: 5_000_000_000, confirmations: 101 }),
    ]);
    expect(funding).toMatch(/^[0-9a-f]{64}$/);

    const sent = await wallet.send({ destination: other.ownAddress, amountSats: 100_000 });
    const [row] = (await owner.query(`SELECT "signed_tx" FROM "waystone_payment"`)) as { signed_tx: string }[];
    // The patched node's mempool refuses the valid P2MR spend: relay through the mempool is not possible.
    evidence.testmempoolaccept = (await node.rpc('testmempoolaccept', [row.signed_tx]))[0];
    evidence.sendrawtransaction = await node
      .rpc('sendrawtransaction', row.signed_tx)
      .catch((error: Error) => error.message);
    expect(evidence.sendrawtransaction).toMatch(/bad-txns-nonstandard-inputs/);

    await run();
    expect(producer.posts).toEqual([row.signed_tx]);
    expect(await payments()).toEqual([
      { txid: sent.txid, status: 'queued', block_hash: null, height: null, submit_count: 1 },
    ]);
    const [block] = await producer.tick();
    // The queue says mined; only the block confirms it, in the next run.
    expect((await payments())[0].status).toBe('queued');
    await run();
    expect(await payments()).toEqual([
      { txid: sent.txid, status: 'confirmed', block_hash: block, height: 103, submit_count: 1 },
    ]);
    const after = await wallet.account();
    expect(after.utxos.map((utxo: any) => utxo.amountSats)).toEqual([5_000_000_000 - 100_000 - FEE]);
    evidence.confirmed = { txid: sent.txid, block, height: 103 };
  });

  it('queues a payment again when its block leaves the best chain, resubmits the identical hex, and confirms it in the new block', async () => {
    const [confirmed] = await payments();
    const [row] = (await owner.query(`SELECT "signed_tx" FROM "waystone_payment"`)) as { signed_tx: string }[];
    await node.rpc('invalidateblock', confirmed.block_hash);
    await node.rpc('generatetoaddress', 2, BURN_ADDRESS);
    producer.forget();
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'queued', block_hash: null, height: null });
    expect(log.messages('warn')).toContain('waystone shared reorg: payments queued again');
    // The UTXO view follows the best chain: the funding coinbase is unspent again.
    expect((await owner.query(`SELECT "height" FROM "waystone_utxo"`)).map((utxo: any) => utxo.height)).toContain(2);
    // The queue forgot it: the same run handed it the identical hex again; the next run only asks.
    expect(producer.posts).toEqual([row.signed_tx, row.signed_tx]);
    await run();
    expect(producer.posts).toEqual([row.signed_tx, row.signed_tx]);
    const [block] = await producer.tick();
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: block, height: await tip() });
    evidence.reorg = { invalidated: confirmed.block_hash, reconfirmed: block, posts: producer.posts.length };
  });

  it('announces every change of the tip: a block, a shorter chain without a new block, a replaced block', async () => {
    const client = new WaystoneNodeClient(
      node.port,
      node.syncLoginPath,
      undefined,
      undefined,
      TEST_TIMEOUT_MS,
      WAYSTONE_SHARED_NODE_METHODS,
    );
    /** The tip of each answer, in the order the node gave them. */
    const tips: string[] = [];
    const announced = jest.fn();
    const watched = {
      waitForTipChange: async (known: string | undefined, waitMs: number, signal?: AbortSignal) => {
        const next = await client.waitForTipChange(known, waitMs, signal);
        tips.push(next.hash);
        return next;
      },
    };
    // A wait longer than the test: only a change of the tip ends it.
    const waitMs = 2 * TEST_TIMEOUT_MS;
    const watch = new WaystoneBlockWatch(watched, announced, new MemoryLogger(), { ...BLOCK_WATCH_OPTIONS, waitMs });
    const seen = async (hash: string) => {
      await pollUntil(() => tips.at(-1) === hash);
      expect(announced).toHaveBeenCalledTimes(tips.length);
    };
    const before = await node.rpc<string>('getbestblockhash');
    const height = await tip();
    watch.start();
    try {
      await seen(before);
      const [block] = await node.rpc<string[]>('generatetoaddress', 1, BURN_ADDRESS);
      await seen(block);
      await node.rpc('invalidateblock', block);
      expect(await tip()).toBe(height);
      await seen(before);
      const { hash } = await node.rpc<{ hash: string }>('generateblock', 'raw(51)', []);
      expect([hash === block, await tip()]).toEqual([false, height + 1]);
      await seen(hash);
      expect(tips).toEqual([before, block, before, hash]);
    } finally {
      await watch.stop();
    }
  });

  it('catches up in bounded steps and confirms a payment deep in the new blocks', async () => {
    const wallet = await directWallet(service, ACCOUNT, MNEMONICS.c);
    await wallet.address();
    // The first wallet's change is not this key's: fund the new key with one more producer coinbase.
    await node.rpc('generatetoaddress', 1, wallet.ownAddress);
    await node.rpc('generatetoaddress', 100, BURN_ADDRESS);
    for (let n = 0; n < 4; n++) {
      await run();
    }
    const sent = await wallet.send({ destination: BURN_ADDRESS, amountSats: 5000 });
    await run();
    await node.rpc('generatetoaddress', 119, BURN_ADDRESS);
    const [block] = await producer.tick();
    const height = await tip();
    await run();
    const scanned = async () =>
      ((await owner.query(`SELECT max("height") AS "h" FROM "waystone_chain_block"`)) as { h: number }[])[0].h;
    expect(await scanned()).toBe(height - 120 + MAX_BLOCKS_PER_RUN);
    expect(
      (await owner.query(`SELECT "status" FROM "waystone_payment" WHERE "txid" = $1`, [sent.txid]))[0].status,
    ).toBe('queued');
    await run();
    await run();
    expect(await scanned()).toBe(height);
    expect(
      await owner.query(`SELECT "status", "block_hash" FROM "waystone_payment" WHERE "txid" = $1`, [sent.txid]),
    ).toEqual([{ status: 'confirmed', block_hash: block }]);
  });

  it('refuses a node without the Waystone rules', async () => {
    const vanilla = new Node(0);
    try {
      // Inside the try: a start that ends with the test still stops the node.
      await vanilla.start();
      const job = waystoneSharedJob(
        db,
        new WaystoneNodeClient(
          vanilla.port,
          vanilla.syncLoginPath,
          undefined,
          undefined,
          TEST_TIMEOUT_MS,
          WAYSTONE_SHARED_NODE_METHODS,
        ),
        new WaystoneSubmitClient(producer.port, producer.tokenPath, undefined, undefined, TEST_TIMEOUT_MS),
        log,
      );
      const before = producer.posts.length;
      await job.run();
      expect(await owner.query(`SELECT "status", "reason" FROM "waystone_node_state"`)).toEqual([
        { status: 'unavailable', reason: `node does not enforce Waystone rules version ${WAYSTONE_RULES_VERSION}` },
      ]);
      expect(producer.posts.length).toBe(before);
    } finally {
      await vanilla.stop();
    }
    await run();
    expect(await owner.query(`SELECT "status" FROM "waystone_node_state"`)).toEqual([{ status: 'ok' }]);
  });
});

/**
 * The welcome grant and a transfer between two stable wallets (README.md, "Welcome grant" and "The key"), with `WaystoneTripleWallet` and `KeyRing` of `@dfx.swiss/wallet` from `WAYSTONE_WALLET_BUNDLE` (built from
 * DFXswiss/packages with `export { WaystoneTripleWallet, KeyRing } from '@dfx.swiss/wallet';`, see
 * the header), against
 * the patched node, the stand-in of the producer's queue, and wallet-api over HTTP (AppModule with a software passkey,
 * the real `TransactionConfirmations` and the shared mode). The operator's reserve is a test key of this test only,
 * funded by one confirmed transaction of the producer, as on the shared network; the sync job signs the grants from it.
 * Every number comes from the node: balances, confirmations and the blocks that hold each transaction.
 */
describeWithNode('the welcome grant and a transfer between two stable wallets on a patched regtest node', () => {
  const ORIGIN = 'http://localhost:3000';
  // Test keys of this test only: the operator's reserve and the key of the producer coinbase that funds it.
  const RESERVE = GrantReserve.fromHex('03'.repeat(32));
  const FUNDER_KEY = Uint8Array.from(Buffer.from('04'.repeat(32), 'hex'));
  const FUNDER = btc.p2wpkh(secp256k1.getPublicKey(FUNDER_KEY, true), REGTEST_PARAMS);
  let node: Node;
  let producer: Producer;
  let owner: DataSource;
  let db: SyncDatabase;
  let app: INestApplication;
  let baseUrl: string;
  let log: MemoryLogger;
  let run: () => Promise<unknown>;
  const evidence: Record<string, unknown> = {};

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { WaystoneTripleWallet, KeyRing } = require(process.env.WAYSTONE_WALLET_BUNDLE as string);

  async function http(token: string, method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetch(`${baseUrl}/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : undefined;
    if (!response.ok) {
      throw Object.assign(new Error(`${response.status} ${json?.code}`), { code: json?.code, status: response.status });
    }
    return json;
  }

  /** A registered passkey account and its stable wallet; the payment gate is the established confirmation. */
  async function stableWallet(mnemonic: string) {
    const passkey = new TestAuthenticator('localhost', ORIGIN);
    const begin = await fetch(`${baseUrl}/v1/wallet/register/begin`, { method: 'POST' }).then((r) => r.json());
    const finish = await fetch(`${baseUrl}/v1/wallet/register/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: begin.challengeId, response: passkey.register(begin.challenge) }),
    }).then((r) => r.json());
    const token = finish.token as string;
    const live = 'wallet/waystone/regtest/live';
    const begins: { prepareId: string; txid: string }[] = [];
    const wallet = await WaystoneTripleWallet.open({
      api: {
        waystoneLiveAddress: (request: unknown) => http(token, 'POST', `${live}/address`, request),
        waystoneLiveAccount: () => http(token, 'GET', `${live}/account`),
        waystoneLivePrepare: (request: unknown) => http(token, 'POST', `${live}/prepare`, request),
        waystoneLiveSubmit: (request: unknown) => http(token, 'POST', `${live}/submit`, request),
      },
      keys: KeyRing.fromMnemonic(mnemonic, { bitcoinNetwork: 'testnet4' }),
      env: 'dev',
      regtestEnvs: ['dev'],
      config: { features: { waystoneRegtest: true, transactionPasskeyConfirmation: true } },
      // The established gate: begin at the Bitcoin route with the device's payment, answer with the passkey.
      confirmPayment: async (payment: { blockchain: string; prepareId: string; txid: string }) => {
        const begun = await http(
          token,
          'POST',
          `wallet/bitcoin/${payment.blockchain}/prepare/${payment.prepareId}/confirm/begin`,
        );
        expect([begun.kind, begun.prepareId, begun.txid]).toEqual(['passkey', payment.prepareId, payment.txid]);
        begins.push({ prepareId: begun.prepareId, txid: begun.txid });
        return { challengeId: begun.challengeId, response: passkey.authenticate(begun.challenge) };
      },
    });
    return { wallet, token, accountId: finish.accountId as string, begins };
  }

  const grants = () =>
    owner.query(
      `SELECT g."wallet_account_id", g."status", g."txid", g."amount_sats", g."block_hash", g."height", g."submit_count"
         FROM "waystone_grant" g ORDER BY g."created_at"`,
    ) as Promise<
      {
        wallet_account_id: string;
        status: string;
        txid: string | null;
        amount_sats: string;
        block_hash: string | null;
        height: number | null;
        submit_count: number;
      }[]
    >;

  /** One round of the network: the sync job, one block of the producer, the sync job again. */
  async function round(): Promise<void> {
    await run();
    await producer.tick();
    await run();
  }

  /** Rounds until `done` holds (at most 12). */
  async function until(what: string, done: () => Promise<boolean>): Promise<void> {
    for (let n = 0; n < 12; n++) {
      if (await done()) {
        return;
      }
      await round();
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  /** The block of the best chain that holds `txid`, with the output of `sats` to `scriptPubKey` in it. */
  async function blockProof(txid: string, blockHash: string, sats: number, scriptPubKey: string) {
    const block = await node.rpc<{ height: number; confirmations: number; tx: any[] }>('getblock', blockHash, 2);
    expect(await node.rpc('getblockhash', block.height)).toBe(blockHash);
    const tx = block.tx.find((entry) => entry.txid === txid);
    expect(tx).toBeDefined();
    expect(
      tx.vout.some((out: any) => Math.round(out.value * 1e8) === sats && out.scriptPubKey.hex === scriptPubKey),
    ).toBe(true);
    expect(block.confirmations).toBeGreaterThanOrEqual(1);
    return { txid, height: block.height, confirmations: block.confirmations, amountSats: sats };
  }

  beforeAll(async () => {
    node = new Node(1);
    await node.start();
    producer = new Producer(node);
    await producer.start(node.dir);
    owner = await freshSchema();
    Object.assign(process.env, {
      ENVIRONMENT: 'loc',
      DATABASE_URL: testDatabaseUrl(),
      WALLET_SESSION_SECRET: 'waystone-shared-regtest-session-secret-32',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: ORIGIN,
      WAYSTONE_REGTEST_MODE: 'shared',
    });
    const { AppModule } = await import('../../../src/app.module');
    const { configureWalletApp } = await import('../../../src/app-setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      // The test sets the switches itself: every feature on (waystoneRegtest, waystoneWelcomeGrant,
      // transactionPasskeyConfirmation among them); customFeeRate off, the test seeds no fee estimate.
      .overrideProvider(WalletFeatures)
      .useValue(featuresWith({ customFeeRate: false }))
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', ORIGIN);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    db = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    log = new MemoryLogger();
    const job = waystoneSharedJob(
      db,
      new WaystoneNodeClient(
        node.port,
        node.syncLoginPath,
        undefined,
        undefined,
        TEST_TIMEOUT_MS,
        WAYSTONE_SHARED_NODE_METHODS,
      ),
      new WaystoneSubmitClient(producer.port, producer.tokenPath, undefined, undefined, TEST_TIMEOUT_MS),
      log,
      Date.now,
      RESERVE,
      true,
      { tipCheckMs: TEST_TIMEOUT_MS },
    );
    run = runOf(job, owner);
  });

  afterAll(async () => {
    await app?.close();
    await producer?.stop();
    await node?.stop();
    await db?.close();
    await owner?.destroy();
    delete process.env.WAYSTONE_REGTEST_MODE;
    // eslint-disable-next-line no-console
    console.log(`waystone welcome grant evidence ${JSON.stringify(evidence, null, 2)}`);
  });

  it('funds the reserve once, pays each new wallet exactly 10000 once, and moves 3000 and 2000 between them', async () => {
    // The operator: one producer coinbase to a funding key, matured, then one producer transaction to the reserve.
    const [coinbaseBlock] = await node.rpc<string[]>('generatetoaddress', 1, FUNDER.address);
    const coinbase = (await node.rpc<{ tx: { txid: string }[] }>('getblock', coinbaseBlock, 2)).tx[0].txid;
    await node.rpc('generatetoaddress', 100, BURN_ADDRESS);
    const funding = new btc.Transaction();
    funding.addInput({ txid: coinbase, index: 0, witnessUtxo: { script: FUNDER.script, amount: 5_000_000_000n } });
    funding.addOutputAddress(RESERVE.address, 100_000n, REGTEST_PARAMS);
    funding.addOutputAddress(FUNDER.address as string, 5_000_000_000n - 100_000n - 10_000n, REGTEST_PARAMS);
    funding.sign(FUNDER_KEY);
    funding.finalize();
    const fundingBlock = (await node.rpc<{ hash: string }>('generateblock', BURN_ADDRESS, [funding.hex])).hash;
    evidence.reserveFunding = {
      txid: funding.id,
      height: (await node.rpc<{ height: number }>('getblockheader', fundingBlock)).height,
    };
    await run();

    // Two new wallets register their stable address; the same registration again makes no second grant.
    const a = await stableWallet(MNEMONICS.a);
    const b = await stableWallet(MNEMONICS.b);
    const first = await a.wallet.address();
    const again = await a.wallet.address();
    await b.wallet.address();
    expect(first.welcomeGrant).toMatchObject({
      status: 'pending',
      amountSats: 10_000,
      address: a.wallet.ownAddress,
      retired: false,
    });
    expect(again.welcomeGrant).toEqual(first.welcomeGrant);
    expect(a.wallet.ownAddress).not.toBe(b.wallet.ownAddress);
    expect(a.wallet.keyType).toBe(TRIPLE_KEY_TYPE);
    expect(await owner.query(`SELECT DISTINCT "key_type", "control_block" FROM "waystone_live_address"`)).toEqual([
      { key_type: TRIPLE_KEY_TYPE, control_block: 'c2' },
    ]);
    expect((await grants()).map((grant) => grant.wallet_account_id).sort()).toEqual([a.accountId, b.accountId].sort());

    // The one reserve output pays one grant; the second follows once the change of the first is in a block.
    await until('both grants confirmed', async () => (await grants()).every((grant) => grant.status === 'confirmed'));
    const paid = await grants();
    expect(paid.map((grant) => grant.amount_sats)).toEqual(['10000', '10000']);
    expect(new Set(paid.map((grant) => grant.txid)).size).toBe(2);
    const scriptOf = async (accountId: string) =>
      (
        await owner.query(`SELECT "script_pubkey" FROM "waystone_live_address" WHERE "wallet_account_id" = $1`, [
          accountId,
        ])
      )[0].script_pubkey as string;
    evidence.grants = [];
    for (const grant of paid) {
      (evidence.grants as unknown[]).push(
        await blockProof(
          grant.txid as string,
          grant.block_hash as string,
          10_000,
          await scriptOf(grant.wallet_account_id),
        ),
      );
    }
    // Exactly once: more rounds and another registration pay nothing more, and each grant was handed out as one hex.
    await round();
    expect((await a.wallet.address()).welcomeGrant).toMatchObject({ status: 'confirmed', amountSats: 10_000 });
    expect(await grants()).toHaveLength(2);
    const grantHexes = (await owner.query(`SELECT "signed_tx" FROM "waystone_grant"`)).map((row: any) => row.signed_tx);
    expect(producer.posts.filter((hex) => grantHexes.includes(hex)).sort()).toEqual([...grantHexes].sort());
    expect((await a.wallet.account()).balanceSats).toBe(10_000);
    expect((await b.wallet.account()).balanceSats).toBe(10_000);

    // A pays B 3000 (fee FEE, the exact size of one triple input), confirmed with the passkey of A; then B pays A 2000
    // (fee FEE): wallet-api and the node judged all three signatures of each input.
    const ab = await a.wallet.send({ destination: b.wallet.ownAddress, amountSats: 3000 });
    expect(a.begins).toEqual([{ prepareId: expect.any(String), txid: ab.txid }]);
    await until('A to B confirmed', async () => (await a.wallet.account()).payments[0]?.status === 'confirmed');
    const ba = await b.wallet.send({ destination: a.wallet.ownAddress, amountSats: 2000 });
    expect(b.begins).toEqual([{ prepareId: expect.any(String), txid: ba.txid }]);
    await until('B to A confirmed', async () => (await b.wallet.account()).payments[0]?.status === 'confirmed');

    const accountA = await a.wallet.account();
    const accountB = await b.wallet.account();
    // 10000 - 3000 - FEE + 2000 and 10000 + 3000 - 2000 - FEE (B spends its grant output alone), every output in a block.
    expect(accountA.balanceSats).toBe(10_000 - 3000 - FEE + 2000);
    expect(accountB.balanceSats).toBe(10_000 + 3000 - 2000 - FEE);
    for (const account of [accountA, accountB]) {
      expect(account.utxos.every((utxo: any) => utxo.confirmations >= 1)).toBe(true);
    }
    expect(accountA.payments).toEqual([
      expect.objectContaining({ txid: ab.txid, status: 'confirmed', amountSats: 3000, feeSats: FEE }),
    ]);
    expect(accountB.payments).toEqual([
      expect.objectContaining({ txid: ba.txid, status: 'confirmed', amountSats: 2000, feeSats: FEE }),
    ]);
    const kinds = (account: any) =>
      account.incoming.map((entry: any) => [entry.kind, entry.amountSats]).sort((x: any, y: any) => x[1] - y[1]);
    expect(kinds(accountA)).toEqual([
      ['received', 2000],
      ['change', 10_000 - 3000 - FEE],
      ['welcomeGrant', 10_000],
    ]);
    expect(kinds(accountB)).toEqual([
      ['received', 3000],
      ['change', 10_000 - 2000 - FEE],
      ['welcomeGrant', 10_000],
    ]);
    expect([...accountA.incoming, ...accountB.incoming].every((entry: any) => entry.confirmations >= 1)).toBe(true);
    const block = async (txid: string) =>
      (await owner.query(`SELECT "block_hash" FROM "waystone_payment" WHERE "txid" = $1`, [txid]))[0].block_hash;
    evidence.transfers = [
      await blockProof(ab.txid, await block(ab.txid), 3000, await scriptOf(b.accountId)),
      await blockProof(ba.txid, await block(ba.txid), 2000, await scriptOf(a.accountId)),
    ];
    evidence.balances = { a: accountA.balanceSats, b: accountB.balanceSats };
  });
});

const describeWithProducer =
  process.env.WAYSTONE_BITCOIND && process.env.WAYSTONE_WALLET_BUNDLE && process.env.WAYSTONE_SITE
    ? describe
    : describe.skip;

/**
 * The producer login's methods, exactly the pinned producer's own list (waystoneinfo/waystone.info lib/network.mjs,
 * RPC_WHITELIST.producer): getblockhash and getblock find a block whose `generateblock` or `generatetoaddress` answer
 * the producer's own limit cut off on a slow node; without them it gets 403 and never mines again.
 */
const PRODUCER_RPC_WHITELIST =
  '-rpcwhitelist=producer:' +
  'getblockchaininfo,getblockhash,getblock,generatetoaddress,generateblock,decoderawtransaction';

/**
 * The same against the producer of waystoneinfo/waystone.info (`WAYSTONE_SITE`: its `bin/site.mjs` at the pin, with
 * `@noble/hashes` and `@noble/curves` installed next to it): its own login limited to its six methods, its private
 * submission queue with a bearer token from `site.mjs submit-token`, one block per second, and the operator's funding
 * with `site.mjs fund`.
 */
describeWithProducer('the shared Waystone mode against the producer queue of waystoneinfo/waystone.info', () => {
  const site = process.env.WAYSTONE_SITE as string;
  let node: Node;
  let producerProcess: ChildProcess;
  let producerDir: string;
  let tokenPath: string;
  let submitPort: number;
  let owner: DataSource;
  let api: DataSource;
  let db: SyncDatabase;
  let service: WaystoneLiveService;
  let log: MemoryLogger;
  let run: () => Promise<unknown>;
  const evidence: Record<string, unknown> = {};

  const siteCommand = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [site, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  /** What `site.mjs fund` asks the node with: the producer's login and the port of the node. */
  const fundEnv = () => ({ PRODUCER_DIR: producerDir, WAYSTONE_RPC_PORT: String(node.port) });
  const payment = async (txid: string) =>
    (
      (await owner.query(
        `SELECT "status", "block_hash", "height", "reason" FROM "waystone_payment" WHERE "txid" = $1`,
        [txid],
      )) as { status: string; block_hash: string | null; height: number | null; reason: string | null }[]
    )[0];
  /**
   * Runs the job once a second until `done` holds. No deadline of its own (A38), and it ends with the test
   * (test/support/poll.ts); every minute it prints what it still waits for.
   */
  const runUntil = async (what: string, done: () => Promise<boolean>) => {
    const signal = testEnded();
    for (let n = 1; ; n++) {
      throwIfEnded(signal);
      await run();
      const holds = await done();
      // Also after the step: a test that is over never goes on with what the job did.
      throwIfEnded(signal);
      if (holds) {
        return;
      }
      if (n % 60 === 0) {
        console.warn(`still waiting for ${what}`);
      }
      await sleep(1000);
    }
  };
  const queueRecord = async (txid: string) => {
    const response = await fetch(`http://127.0.0.1:${submitPort}/v1/submit/${txid}`, {
      headers: { authorization: `Bearer ${(await readFile(tokenPath, 'utf8')).trim()}` },
    });
    return response.json();
  };

  beforeAll(async () => {
    producerDir = await mkdtemp(join(tmpdir(), 'waystone-producer-'));
    const auth = siteCommand(['rpcauth', 'producer', join(producerDir, 'rpc.json')]).stdout.trim();
    node = new Node(1, [`-rpcauth=${auth}`, PRODUCER_RPC_WHITELIST]);
    await node.start();
    tokenPath = join(producerDir, 'submit.token');
    siteCommand(['submit-token', tokenPath]);
    submitPort = await freePort();
    producerProcess = spawn(process.execPath, [site, 'producer'], {
      env: {
        ...process.env,
        PRODUCER_DIR: producerDir,
        PRODUCER_PORT: String(await freePort()),
        WAYSTONE_RPC_PORT: String(node.port),
        WAYSTONE_SUBMIT_TOKEN_FILE: tokenPath,
        WAYSTONE_SUBMIT_PORT: String(submitPort),
        WAYSTONE_BLOCK_INTERVAL_S: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve) =>
      producerProcess.stdout?.on('data', (data) => /producer on/.test(String(data)) && resolve()),
    );
    owner = await freshSchema();
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    service = new WaystoneLiveService(api);
    db = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    log = new MemoryLogger();
    const job = waystoneSharedJob(
      db,
      new WaystoneNodeClient(
        node.port,
        node.syncLoginPath,
        undefined,
        undefined,
        TEST_TIMEOUT_MS,
        WAYSTONE_SHARED_NODE_METHODS,
      ),
      new WaystoneSubmitClient(submitPort, tokenPath, undefined, undefined, TEST_TIMEOUT_MS),
      log,
    );
    run = runOf(job, owner);
  });

  afterAll(async () => {
    if (producerProcess) {
      producerProcess.kill('SIGTERM');
      await new Promise((resolve) => producerProcess.once('exit', resolve));
    }
    await node?.stop();
    await rm(producerDir, { recursive: true, force: true });
    await db?.close();
    await api?.destroy();
    await owner?.destroy();
    // eslint-disable-next-line no-console
    console.log(`waystone producer evidence ${JSON.stringify(evidence, null, 2)}`);
  });

  it('funds by the operator, submits the wallet spend to the queue, confirms it by its block, and takes a rejection as final', async () => {
    const own = await directWallet(service, ACCOUNT, MNEMONICS.a);
    await runUntil('the node', async () => (await node.rpc<number>('getblockcount')) > 0);
    await own.address();
    // The operator funds the address with one producer coinbase; the operator's harness matures it.
    expect(siteCommand(['fund', own.ownAddress], fundEnv()).status).toBe(0);
    let funding: { blockhash: string; height: number } | undefined;
    // No deadline of its own (A38), and it ends with the test (test/support/poll.ts).
    const fundingWait = testEnded();
    while (!funding) {
      throwIfEnded(fundingWait);
      await sleep(1000);
      funding = await readFile(join(producerDir, 'fund-last.json'), 'utf8')
        .then((text) => JSON.parse(text))
        .catch(() => undefined);
      throwIfEnded(fundingWait);
    }
    evidence.funding = funding;
    await node.rpc('generatetoaddress', 100, BURN_ADDRESS);
    await runUntil('the matured coinbase', async () => {
      const account = await own.account();
      return account.utxos.some((utxo: any) => utxo.confirmations >= 100);
    });

    // The published wallet's spend, through wallet-api's prepare and submit; the sync job hands it to the queue.
    const sent = await own.send({ destination: BURN_ADDRESS, amountSats: 100_000 });
    await runUntil('the confirmation', async () => (await payment(sent.txid)).status === 'confirmed');
    const confirmed = await payment(sent.txid);
    // The producer sets `mined` only once it has the answer of `generateblock`, which may come after the node's block:
    // its record is read while it is `queued`, with no deadline of its own (A38); the wait ends with the test. Any other
    // status ends it, so a final `rejected` fails at once with the record shown.
    let record: { txid?: string; status?: string; blockhash?: string } = {};
    await pollUntil(async () => {
      record = await queueRecord(sent.txid);
      return record.status !== undefined && record.status !== 'queued';
    }, 1000);
    expect(record).toMatchObject({ txid: sent.txid, status: 'mined', blockhash: confirmed.block_hash });
    expect(await node.rpc('getblockhash', confirmed.height)).toBe(confirmed.block_hash);
    evidence.confirmed = { txid: sent.txid, block: confirmed.block_hash, height: confirmed.height, queue: record };

    // A payment with signatures that do not verify: wallet-api refuses it and queues nothing.
    const prepared = await service.prepare(ACCOUNT, {
      destination: BURN_ADDRESS,
      amountSats: 5000,
    });
    const signedTx = signedTransaction(prepared.unsignedTx, (index) => [
      TRIPLE_SIG,
      prepared.inputs[index].leafScript,
      prepared.inputs[index].controlBlock,
    ]);
    await expect(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx })).rejects.toMatchObject({
      response: { code: 'WaystoneWitnessInvalid' },
    });
    // Stored all the same, past that check, the queue's node refuses it alone, and the queue rejects it for good;
    // wallet-api records the reason.
    const bad = { txid: txidOf(parseTransaction(fromHex(prepared.unsignedTx))) };
    await owner.query(
      `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx", "rules_version")
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)`,
      [prepared.prepareId, ACCOUNT, bad.txid, signedTx, WAYSTONE_RULES_VERSION],
    );
    await runUntil('the rejection', async () => (await payment(bad.txid)).status === 'rejected');
    const rejected = await payment(bad.txid);
    expect(rejected.reason).toMatch(/script-verify|Invalid|signature/i);
    expect((await queueRecord(bad.txid)).status).toBe('rejected');
    evidence.rejected = rejected;
  });

  it('shows the gap of a reorg: the queue keeps its record mined, so the payment stays queued and is reported', async () => {
    const [row] = (await owner.query(
      `SELECT "txid", "block_hash" FROM "waystone_payment" WHERE "status" = 'confirmed'`,
    )) as { txid: string; block_hash: string }[];
    await node.rpc('invalidateblock', row.block_hash);
    await runUntil('the payment queued again', async () => (await payment(row.txid)).status === 'queued');
    await runUntil('the report', async () =>
      log.messages('warn').includes('waystone queue reports a payment mined in a block outside the best chain'),
    );
    expect((await payment(row.txid)).status).toBe('queued');
    expect((await queueRecord(row.txid)).status).toBe('mined');
    evidence.reorg = { txid: row.txid, invalidated: row.block_hash, queue: 'mined', payment: 'queued' };
  });
});

/**
 * The acceptance of the welcome grant against the real producer of waystoneinfo/waystone.info (`WAYSTONE_SITE`, its
 * `bin/site.mjs`: its own node login limited to its six methods, its private submission queue with a bearer token from
 * `site.mjs submit-token`, one block per second, and the operator's funding with `site.mjs fund`), with two published
 * `WaystoneTripleWallet`s (README.md, "The key") over wallet-api's HTTP routes and the real passkey
 * confirmation:
 *
 * - the operator reserve is a fresh key of this run, funded once by the producer (`site.mjs fund`, one coinbase),
 *   matured by the harness; the sync job signs the grants from it, the producer's queue takes them;
 * - two new wallets of fresh seeds register their stable address, one of them twice: 10000 sats exactly once each;
 * - A pays B 3000, B pays A 2000, each with the fee of one input (1670 sats) and the established confirmation;
 * - replays change nothing: the same registration, the same submit with the same confirmation (409), the identical hex
 *   to the producer's queue again (its record, no second transaction);
 * - every amount is read from the node's blocks of the best chain. Only public test values are printed: heights,
 *   txids, fees and balances.
 */
describeWithProducer(
  'the welcome grant and a transfer between two stable wallets through the producer of waystoneinfo/waystone.info',
  () => {
    const site = process.env.WAYSTONE_SITE as string;
    const ORIGIN = 'http://localhost:3000';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bundle = require(process.env.WAYSTONE_WALLET_BUNDLE as string);
    const { WaystoneTripleWallet, KeyRing, generateMnemonic, wordlist } = bundle;
    let node: Node;
    let producerProcess: ChildProcess;
    let producerDir: string;
    let tokenPath: string;
    let submitPort: number;
    let owner: DataSource;
    let db: SyncDatabase;
    let app: INestApplication;
    let baseUrl: string;
    let log: MemoryLogger;
    let run: () => Promise<unknown>;
    // Fresh keys of this run only: the operator reserve (a random scalar; the next one in the unlikely case it is none).
    let reserve: GrantReserve;
    const evidence: Record<string, unknown> = {};

    const siteCommand = (args: string[], env: Record<string, string> = {}) =>
      spawnSync(process.execPath, [site, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
    /** What `site.mjs fund` asks the node with: the producer's login and the port of the node. */
    const fundEnv = () => ({ PRODUCER_DIR: producerDir, WAYSTONE_RPC_PORT: String(node.port) });

    /**
     * Runs the job once a second until `done` holds. No deadline of its own (A38), and it ends with the test
     * (test/support/poll.ts); every minute it prints what it still waits for.
     */
    const runUntil = async (what: string, done: () => Promise<boolean>) => {
      const signal = testEnded();
      for (let n = 1; ; n++) {
        throwIfEnded(signal);
        await run();
        const holds = await done();
        // Also after the step: a test that is over never goes on with what the job did.
        throwIfEnded(signal);
        if (holds) {
          return;
        }
        if (n % 60 === 0) {
          console.warn(`still waiting for ${what}`);
        }
        await sleep(1000);
      }
    };

    async function http(token: string, method: string, path: string, body?: unknown): Promise<any> {
      const response = await fetch(`${baseUrl}/v1/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      const json = text ? JSON.parse(text) : undefined;
      if (!response.ok) {
        throw Object.assign(new Error(`${response.status} ${json?.code}`), {
          code: json?.code,
          status: response.status,
        });
      }
      return json;
    }

    const queueSubmit = async (hex: string) => {
      const signal = testEnded();
      const token = (await readFile(tokenPath, 'utf8')).trim();
      // A test that ended while the token was read sends nothing (test/support/poll.ts).
      throwIfEnded(signal);
      const response = await fetch(`http://127.0.0.1:${submitPort}/v1/submit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ hex }),
      });
      // A 503 may carry no JSON; its body is never read.
      const body = (await response.json().catch(() => ({}))) as { txid: string; status: string };
      return { status: response.status, body };
    };

    /** A registered passkey account of a fresh seed and its stable wallet; the gate is the established confirmation. */
    async function stableWallet() {
      const passkey = new TestAuthenticator('localhost', ORIGIN);
      const begin = await fetch(`${baseUrl}/v1/wallet/register/begin`, { method: 'POST' }).then((r) => r.json());
      const finish = await fetch(`${baseUrl}/v1/wallet/register/finish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challengeId: begin.challengeId, response: passkey.register(begin.challenge) }),
      }).then((r) => r.json());
      const token = finish.token as string;
      const live = 'wallet/waystone/regtest/live';
      const submits: unknown[] = [];
      const wallet = await WaystoneTripleWallet.open({
        api: {
          waystoneLiveAddress: (request: unknown) => http(token, 'POST', `${live}/address`, request),
          waystoneLiveAccount: () => http(token, 'GET', `${live}/account`),
          waystoneLivePrepare: (request: unknown) => http(token, 'POST', `${live}/prepare`, request),
          waystoneLiveSubmit: (request: unknown) => {
            submits.push(request);
            return http(token, 'POST', `${live}/submit`, request);
          },
        },
        keys: KeyRing.fromMnemonic(generateMnemonic(wordlist, 128), { bitcoinNetwork: 'testnet4' }),
        env: 'dev',
        regtestEnvs: ['dev'],
        config: { features: { waystoneRegtest: true, transactionPasskeyConfirmation: true } },
        confirmPayment: async (payment: { blockchain: string; prepareId: string; txid: string }) => {
          const begun = await http(
            token,
            'POST',
            `wallet/bitcoin/${payment.blockchain}/prepare/${payment.prepareId}/confirm/begin`,
          );
          expect([begun.kind, begun.prepareId, begun.txid]).toEqual(['passkey', payment.prepareId, payment.txid]);
          return { challengeId: begun.challengeId, response: passkey.authenticate(begun.challenge) };
        },
      });
      return { wallet, token, accountId: finish.accountId as string, submits };
    }

    const grantOf = async (accountId: string) =>
      (
        await owner.query(
          `SELECT "status", "txid", "signed_tx", "fee_sats", "block_hash", "height" FROM "waystone_grant"
          WHERE "wallet_account_id" = $1`,
          [accountId],
        )
      )[0] as {
        status: string;
        txid: string;
        signed_tx: string;
        fee_sats: string;
        block_hash: string;
        height: number;
      };
    const paymentOf = async (txid: string) =>
      (
        await owner.query(`SELECT "status", "block_hash", "height" FROM "waystone_payment" WHERE "txid" = $1`, [txid])
      )[0] as { status: string; block_hash: string; height: number } | undefined;
    const scriptOf = async (accountId: string) =>
      (
        await owner.query(`SELECT "script_pubkey" FROM "waystone_live_address" WHERE "wallet_account_id" = $1`, [
          accountId,
        ])
      )[0].script_pubkey as string;

    /** The block of the best chain at `height` holds `txid` once, with the output of `sats` to `scriptPubKey`. */
    async function inBlock(txid: string, height: number, sats: number, scriptPubKey: string) {
      const block = await node.rpc<{ hash: string; confirmations: number; tx: any[] }>(
        'getblock',
        await node.rpc<string>('getblockhash', height),
        2,
      );
      const found = block.tx.filter((entry) => entry.txid === txid);
      expect(found).toHaveLength(1);
      expect(
        found[0].vout.some((out: any) => Math.round(out.value * 1e8) === sats && out.scriptPubKey.hex === scriptPubKey),
      ).toBe(true);
      expect(block.confirmations).toBeGreaterThanOrEqual(1);
      return block;
    }

    beforeAll(async () => {
      producerDir = await mkdtemp(join(tmpdir(), 'waystone-grant-producer-'));
      const auth = siteCommand(['rpcauth', 'producer', join(producerDir, 'rpc.json')]).stdout.trim();
      node = new Node(1, [`-rpcauth=${auth}`, PRODUCER_RPC_WHITELIST]);
      await node.start();
      tokenPath = join(producerDir, 'submit.token');
      expect(siteCommand(['submit-token', tokenPath]).status).toBe(0);
      submitPort = await freePort();
      producerProcess = spawn(process.execPath, [site, 'producer'], {
        env: {
          ...process.env,
          PRODUCER_DIR: producerDir,
          PRODUCER_PORT: String(await freePort()),
          WAYSTONE_RPC_PORT: String(node.port),
          WAYSTONE_SUBMIT_TOKEN_FILE: tokenPath,
          WAYSTONE_SUBMIT_PORT: String(submitPort),
          WAYSTONE_BLOCK_INTERVAL_S: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await new Promise<void>((resolve) =>
        producerProcess.stdout?.on('data', (data) => /producer on/.test(String(data)) && resolve()),
      );
      owner = await freshSchema();
      Object.assign(process.env, {
        ENVIRONMENT: 'loc',
        DATABASE_URL: testDatabaseUrl(),
        WALLET_SESSION_SECRET: 'waystone-producer-regtest-session-secret-32',
        PASSKEY_RP_ID: 'localhost',
        PASSKEY_ORIGIN: ORIGIN,
        WAYSTONE_REGTEST_MODE: 'shared',
      });
      const { AppModule } = await import('../../../src/app.module');
      const { configureWalletApp } = await import('../../../src/app-setup');
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(WalletFamilies)
        .useValue(allFamiliesOn())
        // The test sets the switches itself: every feature on, customFeeRate off (no fee estimate is seeded).
        .overrideProvider(WalletFeatures)
        .useValue(featuresWith({ customFeeRate: false }))
        .compile();
      app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
      configureWalletApp(app, 'loc', ORIGIN);
      await app.listen(0, '127.0.0.1');
      baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
      for (;;) {
        try {
          reserve = GrantReserve.fromHex(randomBytes(32).toString('hex'));
          break;
        } catch {
          // a value of at least the curve order: draw again
        }
      }
      db = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
      log = new MemoryLogger();
      const job = waystoneSharedJob(
        db,
        new WaystoneNodeClient(
          node.port,
          node.syncLoginPath,
          undefined,
          undefined,
          TEST_TIMEOUT_MS,
          WAYSTONE_SHARED_NODE_METHODS,
        ),
        new WaystoneSubmitClient(submitPort, tokenPath, undefined, undefined, TEST_TIMEOUT_MS),
        log,
        Date.now,
        reserve,
        true,
        { tipCheckMs: TEST_TIMEOUT_MS },
      );
      run = runOf(job, owner);
    });

    afterAll(async () => {
      await app?.close();
      if (producerProcess) {
        producerProcess.kill('SIGTERM');
        await new Promise((resolve) => producerProcess.once('exit', resolve));
      }
      await node?.stop();
      await rm(producerDir, { recursive: true, force: true });
      await db?.close();
      await owner?.destroy();
      delete process.env.WAYSTONE_REGTEST_MODE;
      // Only public test values: heights, txids, fees and balances.
      // eslint-disable-next-line no-console
      console.log(`waystone welcome grant acceptance ${JSON.stringify(evidence, null, 2)}`);
    });

    it('pays each new wallet 10000 exactly once from a reserve the producer funded, and moves 3000 and 2000 between them', async () => {
      await runUntil('the node', async () => (await node.rpc<number>('getblockcount')) > 0);
      // The operator funds the fresh reserve with one producer coinbase; the operator's harness matures it.
      expect(siteCommand(['fund', reserve.address], fundEnv()).status).toBe(0);
      let funding: { height: number } | undefined;
      // No deadline of its own (A38), and it ends with the test (test/support/poll.ts).
      const fundingWait = testEnded();
      while (!funding) {
        throwIfEnded(fundingWait);
        await sleep(1000);
        funding = await readFile(join(producerDir, 'fund-last.json'), 'utf8')
          .then((text) => JSON.parse(text))
          .catch(() => undefined);
        throwIfEnded(fundingWait);
      }
      expect(funding?.height).toEqual(expect.any(Number));
      await node.rpc('generatetoaddress', 100, BURN_ADDRESS);
      evidence.reserveFundedAtHeight = funding?.height;

      // Two new wallets of fresh seeds; A registers twice (another unlock): one grant each, never two.
      const a = await stableWallet();
      const b = await stableWallet();
      const first = await a.wallet.address();
      expect(await a.wallet.address()).toEqual(first);
      await b.wallet.address();
      expect(first.welcomeGrant).toMatchObject({ amountSats: 10_000 });
      await runUntil('both grants confirmed', async () => {
        const grants = [await grantOf(a.accountId), await grantOf(b.accountId)];
        return grants.every((grant) => grant?.status === 'confirmed');
      });
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_grant"`)).toEqual([{ n: 2 }]);
      const grants = [];
      for (const wallet of [a, b]) {
        const grant = await grantOf(wallet.accountId);
        await inBlock(grant.txid, grant.height, 10_000, await scriptOf(wallet.accountId));
        grants.push({ txid: grant.txid, height: grant.height, feeSats: Number(grant.fee_sats), amountSats: 10_000 });
        // A replay of the identical grant transaction to the producer's queue: its record, no second transaction.
        // The producer decodes it at its node with a limit of 30 s of its own and answers 503 when that runs out: the
        // replay is sent again while it does, with no deadline of its own (A38); the wait ends with the test, and a
        // test that is over sends no further replay: the check comes right before each submission, after the pause.
        const replayWait = testEnded();
        throwIfEnded(replayWait);
        let replay = await queueSubmit(grant.signed_tx);
        while (replay.status === 503) {
          throwIfEnded(replayWait);
          await sleep(1000);
          throwIfEnded(replayWait);
          replay = await queueSubmit(grant.signed_tx);
        }
        throwIfEnded(replayWait);
        expect(replay.body.txid).toBe(grant.txid);
        expect(replay.status).toBeLessThan(300);
      }
      evidence.grants = grants;
      // Registering again pays nothing more.
      expect((await a.wallet.address()).welcomeGrant).toMatchObject({ status: 'confirmed', amountSats: 10_000 });
      await run();
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_grant"`)).toEqual([{ n: 2 }]);
      expect((await a.wallet.account()).balanceSats).toBe(10_000);
      expect((await b.wallet.account()).balanceSats).toBe(10_000);

      // A pays B 3000 with the established confirmation; the same submit again is a replay (409), nothing more.
      const ab = await a.wallet.send({ destination: b.wallet.ownAddress, amountSats: 3000 });
      await expect(
        http(a.token, 'POST', 'wallet/waystone/regtest/live/submit', a.submits.at(-1)),
      ).rejects.toMatchObject({
        status: 409,
        code: 'WaystonePrepareUsed',
      });
      await runUntil('A to B confirmed', async () => (await paymentOf(ab.txid))?.status === 'confirmed');
      const ba = await b.wallet.send({ destination: a.wallet.ownAddress, amountSats: 2000 });
      await runUntil('B to A confirmed', async () => (await paymentOf(ba.txid))?.status === 'confirmed');

      const transfers = [];
      for (const [sent, to, amountSats] of [
        [ab, b, 3000],
        [ba, a, 2000],
      ] as const) {
        const row = (await paymentOf(sent.txid)) as { height: number };
        await inBlock(sent.txid, row.height, amountSats, await scriptOf(to.accountId));
        transfers.push({ txid: sent.txid, height: row.height, amountSats, feeSats: FEE });
      }
      const accountA = await a.wallet.account();
      const accountB = await b.wallet.account();
      expect(accountA.balanceSats).toBe(10_000 - 3000 - FEE + 2000);
      expect(accountB.balanceSats).toBe(10_000 + 3000 - 2000 - FEE);
      expect(accountA.payments).toEqual([
        expect.objectContaining({ txid: ab.txid, status: 'confirmed', amountSats: 3000, feeSats: FEE }),
      ]);
      expect(accountB.payments).toEqual([
        expect.objectContaining({ txid: ba.txid, status: 'confirmed', amountSats: 2000, feeSats: FEE }),
      ]);
      for (const account of [accountA, accountB]) {
        expect(account.utxos.every((utxo: any) => utxo.confirmations >= 1)).toBe(true);
        expect(account.incoming.every((entry: any) => entry.confirmations >= 1)).toBe(true);
      }
      expect(accountA.incoming.map((entry: any) => entry.kind).sort()).toEqual(['change', 'received', 'welcomeGrant']);
      expect(accountB.incoming.map((entry: any) => entry.kind).sort()).toEqual(['change', 'received', 'welcomeGrant']);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_payment"`)).toEqual([{ n: 2 }]);
      evidence.transfers = transfers;
      evidence.balances = { a: accountA.balanceSats, b: accountB.balanceSats };
    });
  },
);
