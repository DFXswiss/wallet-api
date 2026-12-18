/**
 * The shared mode of the live Waystone path against a real patched node (README.md, "Live regtest path"; mode
 * `shared`). Run by hand, like the other regtest tests (`npm run test:sync:regtest`), with:
 *
 * - `WAYSTONE_BITCOIND`: `bitcoind` of Bitcoin Core 31.3 with `waystone-experimental-v31.3.patch` of DFXswiss/packages
 *   (`WAYSTONE_HARNESS=1 bash packages/waystone/harness/regtest-node/run.sh build`);
 * - `WAYSTONE_WALLET_BUNDLE`: `@dfx.swiss/wallet` as one CommonJS file, for example
 *   `echo "export { WaystoneLiveWallet } from '@dfx.swiss/wallet';" > entry.mjs &&
 *   npx esbuild entry.mjs --bundle --platform=node --format=cjs --outfile=wallet.cjs` after
 *   `npm install @dfx.swiss/wallet@1.2.0-beta.1 esbuild` in a directory of its own (the package is published for
 *   bundlers);
 * - `SYNC_TEST_DATABASE_URL`: a Postgres database the test wipes.
 *
 * The node plays the shared network: one regtest node with `-waystoneexperimental=1` and, as on the shared network, a
 * login of its own for the sync service, limited by `rpcwhitelist` to the read methods of the shared mode. The test
 * itself plays the operator and the block producer, outside wallet-api: it funds the wallet's address with one
 * coinbase, mines blocks to the burn address, and runs a stand-in of the producer's private submission queue that
 * mines what it was handed with `generateblock`. wallet-api's sync job only reads the node and talks to the queue.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Server, createServer } from 'node:http';
import { AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { SyncDatabase } from '../../../src/sync/database';
import {
  NODE_TIMEOUT_MS,
  WAYSTONE_SHARED_NODE_METHODS,
  WaystoneNodeClient,
} from '../../../src/sync/waystone/waystone-node-client';
import { MAX_BLOCKS_PER_RUN, waystoneSharedJob } from '../../../src/sync/waystone/waystone-shared-job';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { BURN_ADDRESS } from '../../../src/waystone/live/live-keys';
import { WaystoneLiveService } from '../../../src/waystone/live/live.service';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

jest.setTimeout(300_000);

const ACCOUNT = '00000000-0000-4000-8000-00000000c501';
const EXPLORER = 'https://waystone.info/';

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One patched regtest node in a directory of its own, with the cookie for the harness and a login for the sync. */
class Node {
  private process?: ChildProcess;
  dir = '';
  port = 0;
  syncLoginPath = '';

  constructor(private readonly experimental: 0 | 1) {}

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
      ],
      { stdio: 'ignore' },
    );
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        await this.rpc('getblockcount');
        return;
      } catch {
        await sleep(500);
      }
    }
    throw new Error('the node did not start');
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
    await rm(this.dir, { recursive: true, force: true });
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

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { WaystoneLiveWallet } = require(process.env.WAYSTONE_WALLET_BUNDLE as string);

  const walletApi = (account: string) => ({
    waystoneLiveAddress: (request: any) => service.registerAddress(account, request),
    waystoneLiveFaucet: () => service.requestFaucet(account),
    waystoneLiveAccount: () => service.account(account, EXPLORER, 'shared'),
    waystoneLivePrepare: (request: any) => service.prepare(account, request),
    waystoneLiveSubmit: (request: any) => service.submit(account, request),
  });
  const newWallet = (account: string, keyType: string) =>
    new WaystoneLiveWallet({
      api: walletApi(account),
      env: 'dev',
      regtestEnvs: ['dev'],
      config: { features: { waystoneRegtest: true } },
      keyType,
    });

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
        NODE_TIMEOUT_MS,
        WAYSTONE_SHARED_NODE_METHODS,
      ),
      new WaystoneSubmitClient(producer.port, producer.tokenPath),
      log,
    );
    run = () => job.run();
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
    expect((await node.rpc('getblockchaininfo')).waystone_experimental).toBe(true);
  });

  it('funds the wallet with one producer coinbase, relays a published wallet spend through the queue, and confirms it by its block', async () => {
    const wallet = newWallet(ACCOUNT, 'secp521r1');
    const other = newWallet(ACCOUNT, 'secp256k1+secp521r1');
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
    expect(after.utxos.map((utxo: any) => utxo.amountSats)).toEqual([5_000_000_000 - 100_000 - 1000]);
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

  it('catches up in bounded steps and confirms a payment deep in the new blocks', async () => {
    const wallet = newWallet(ACCOUNT, 'secp521r1');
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
    await vanilla.start();
    try {
      const job = waystoneSharedJob(
        db,
        new WaystoneNodeClient(
          vanilla.port,
          vanilla.syncLoginPath,
          undefined,
          undefined,
          NODE_TIMEOUT_MS,
          WAYSTONE_SHARED_NODE_METHODS,
        ),
        new WaystoneSubmitClient(producer.port, producer.tokenPath),
        log,
      );
      const before = producer.posts.length;
      await job.run();
      expect(await owner.query(`SELECT "status", "reason" FROM "waystone_node_state"`)).toEqual([
        { status: 'unavailable', reason: 'node is not the patched Waystone regtest node' },
      ]);
      expect(producer.posts.length).toBe(before);
    } finally {
      await vanilla.stop();
    }
    await run();
    expect(await owner.query(`SELECT "status" FROM "waystone_node_state"`)).toEqual([{ status: 'ok' }]);
  });
});
