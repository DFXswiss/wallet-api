import { createHash, createPrivateKey, sign } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { SyncDatabase } from '../../../src/sync/database';
import { SdkInstance, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import { SESSION_JOB, SignBridge, SignJob, SignRequestStore, proxySigners } from '../../../src/sync/spark/sign-bridge';
import { SparkAddressStore } from '../../../src/sync/spark/spark-address-store';
import { SparkAddresses } from '../../../src/sync/spark/spark-addresses';
import { SparkChainService } from '../../../src/sync/spark/spark-chain-service';
import { decodeSparkValue, encodeSparkValue } from '../../../src/sync/spark/spark-codec';
import { lnurlDomainOf } from '../../../src/sync/spark/spark-config';
import { buildSparkSdk } from '../../../src/sync/spark/spark-sdk-build';
import { KEY_2G, KEY_3G, KEY_G } from '../../spark-address.fixtures';
import { pollUntil, throwIfEnded } from '../../support/poll';
import { MemoryLogger } from '../support/fakes';
import { freshSchema, testDatabaseUrl } from '../support/database';

/**
 * Acceptance of step L2 (docs/lightning-address.md, section 12): the job spark.address registers a wallet's Lightning
 * address with Breez's LNURL server at the sync service's pin (0.28.3, its own Postgres, `--network regtest`), reached
 * as the SDK of the sync service reaches it: `lnurlDomain` = `http://dfx.swiss`, and `dfx.swiss` resolves to the
 * server's private address through a host entry, so every request carries `Host: dfx.swiss`, the domain the register
 * message names. The device is scripted: it answers the sign requests of the job `address` from the database, as the
 * passkey wallet does through wallet-api, with an ECDSA signature by the identity key, a refusal, or silence.
 *
 * Needs, besides SYNC_TEST_DATABASE_URL (a role that may create databases, for the SDK's storage):
 * - SPARK_LNURL_TEST_ADDRESS: the private address of the LNURL server (`docker compose --profile lnurl up -d`,
 *   docker-compose.yml), which listens on port 80 there and allows the domain `dfx.swiss`, with
 *   `--max-registrations-per-day 1`;
 * - a host entry `<SPARK_LNURL_TEST_ADDRESS> dfx.swiss` (for example in /etc/hosts of the runner or container).
 * The test checks both before it starts. The job itself refuses to register while the entry is missing.
 */
const DOMAIN = 'dfx.swiss';
const ACCOUNT_A = '00000000-0000-4000-8000-0000000000a1';
const ACCOUNT_B = '00000000-0000-4000-8000-0000000000b2';
const ACCOUNT_C = '00000000-0000-4000-8000-0000000000c3';
/** The identities and their private keys (1, 2 and 3: G, 2G and 3G), and their derived names on dfx.swiss. */
const WALLETS = {
  [ACCOUNT_A]: { identity: KEY_G, secret: 1n, name: 'f37ee27f7d3264c7' },
  [ACCOUNT_B]: { identity: KEY_2G, secret: 2n, name: 'd5df6289b690fa02' },
  [ACCOUNT_C]: { identity: KEY_3G, secret: 3n, name: '6964893ea52e1414' },
} as const;
type Account = keyof typeof WALLETS;

const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function serverAddress(): string {
  const address = process.env.SPARK_LNURL_TEST_ADDRESS;
  if (!address) {
    throw new Error(
      'SPARK_LNURL_TEST_ADDRESS is required: the private address of the LNURL server of docker-compose.yml (profile lnurl)',
    );
  }
  return address;
}

/** An ECDSA signature by `secret` over SHA-256 of `message`, 64 bytes r || s with a low s (the SDK's compact form). */
function signCompact(secret: bigint, message: Uint8Array): number[] {
  const scalar = Buffer.from(secret.toString(16).padStart(64, '0'), 'hex');
  // SEC 1 ECPrivateKey without the public key: version 1, the scalar, the curve secp256k1.
  const der = Buffer.concat([Buffer.from('302e0201010420', 'hex'), scalar, Buffer.from('a00706052b8104000a', 'hex')]);
  const key = createPrivateKey({ key: der, format: 'der', type: 'sec1' });
  const signature = sign('sha256', message, { key, dsaEncoding: 'ieee-p1363' });
  let s = BigInt(`0x${signature.subarray(32).toString('hex')}`);
  if (s > CURVE_ORDER / 2n) {
    s = CURVE_ORDER - s;
  }
  return [...signature.subarray(0, 32), ...Buffer.from(s.toString(16).padStart(64, '0'), 'hex')];
}

type DeviceMode = 'sign' | 'refuse' | 'silent';

/**
 * The scripted device: answers the pending sign requests of the job `address` of its accounts as the passkey wallet
 * would through wallet-api. Before it signs it checks what section 4 asks of the device: the request names the
 * account's row and is a `signMessage` of the register message of that row's name on the address domain.
 */
class ScriptedDevice {
  readonly modes = new Map<Account, DeviceMode>();
  readonly seen: { account: string; job: string; jobRef: string; method: string; message: string }[] = [];
  private readonly handled = new Set<string>();
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(private readonly owner: DataSource) {}

  start(): void {
    this.timer = setInterval(() => {
      if (!this.busy) {
        this.busy = true;
        void this.answer().finally(() => {
          this.busy = false;
        });
      }
    }, 25);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private async answer(): Promise<void> {
    const requests: {
      id: string;
      wallet_account_id: Account;
      job: string;
      job_ref: string;
      method: string;
      request: unknown;
    }[] = await this.owner.query(
      `SELECT "id", "wallet_account_id", "job", "job_ref", "method", "request" FROM "spark_sign_request"
         WHERE "status" = 'pending' ORDER BY "created_at"`,
    );
    for (const request of requests) {
      const mode = this.modes.get(request.wallet_account_id) ?? 'silent';
      if (mode === 'silent' || this.handled.has(request.id)) {
        continue;
      }
      this.handled.add(request.id);
      const { args } = decodeSparkValue(request.request) as { args: unknown[] };
      const message = Buffer.from(args[0] as Uint8Array);
      const [row] = await this.owner.query(`SELECT "name", "domain" FROM "spark_lightning_address" WHERE "id" = $1`, [
        request.job_ref,
      ]);
      const fields = message.toString('utf8').split('\n');
      const valid =
        request.job === 'address' &&
        request.method === 'signMessage' &&
        row !== undefined &&
        fields.length === 6 &&
        fields[0] === 'breez-lnurl:v2' &&
        fields[1] === 'register' &&
        fields[2] === DOMAIN &&
        fields[2] === row.domain &&
        fields[3] === row.name &&
        fields[4] === createHash('sha256').update(`Pay to ${row.name}@${DOMAIN}`).digest('hex');
      this.seen.push({
        account: request.wallet_account_id,
        job: request.job,
        jobRef: request.job_ref,
        method: request.method,
        message: message.toString('utf8'),
      });
      if (mode === 'sign' && valid) {
        const bytes = signCompact(WALLETS[request.wallet_account_id].secret, message);
        await this.owner.query(
          `UPDATE "spark_sign_request" SET "status" = 'answered', "answer" = $2 WHERE "id" = $1 AND "status" = 'pending'`,
          [request.id, JSON.stringify(encodeSparkValue({ bytes }))],
        );
      } else {
        await this.owner.query(
          `UPDATE "spark_sign_request" SET "status" = 'refused', "refusal_code" = 'refused'
           WHERE "id" = $1 AND "status" = 'pending'`,
          [request.id],
        );
      }
    }
  }
}

describe('the job spark.address against the LNURL server (step L2, real SDK and server on regtest)', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let device: ScriptedDevice;
  let addresses: SparkAddresses;
  const instances: SdkInstance[] = [];
  const wallets = new Map<Account, { sdk: SdkInstance; job: SignJob }>();
  const log = new MemoryLogger();
  // The wait for a device that answers is as long as the jest timeout of each test, so a slow answer never ends as a
  // timeout. The bridge reads these options at every call: the silent device gets a short wait, whose end is what its
  // test checks.
  const SIGN_TIMEOUT_MS = 60_000;
  const SILENT_SIGN_TIMEOUT_MS = 3000;
  const signOptions = { signTimeoutMs: SIGN_TIMEOUT_MS, loginSignTimeoutMs: SIGN_TIMEOUT_MS, pollMs: 25 };

  function storageUrl(): string {
    const url = new URL(testDatabaseUrl());
    url.pathname = `${url.pathname}_spark_sdk_lnurl`;
    return url.toString();
  }

  // Jest does not stop a hook that timed out: `afterAll` aborts this signal, so the set-up ends at its next step.
  const setupEnd = new AbortController();
  let setup: Promise<void> | undefined;

  async function setUp(signal: AbortSignal): Promise<void> {
    const address = serverAddress();
    const resolved = (await lookup(DOMAIN, { all: true })).map((entry) => entry.address);
    if (resolved.length === 0 || resolved.some((entry) => entry !== address)) {
      throw new Error(`${DOMAIN} must resolve to ${address} through a host entry, not to ${resolved.join(', ')}`);
    }
    // The server answers once its migrations ran; the wait has no deadline but that of this hook.
    await pollUntil(async () => {
      const answered = await fetch(`http://${DOMAIN}/.well-known/lnurlp/0000000000000000`, { signal }).then(
        () => true,
        () => false,
      );
      throwIfEnded(signal);
      return answered;
    }, 500);
    owner = await freshSchema();
    throwIfEnded(signal);
    // CONTRIBUTING.md, "Password accounts are equal to PRF accounts", point 5: C is a `password` account, A and B keep
    // the column default `prf`; the job needs no key of the account, so C registers exactly as A does.
    for (const account of Object.keys(WALLETS)) {
      await owner.query('INSERT INTO wallet_account (id, seed_protection) VALUES ($1, $2)', [
        account,
        account === ACCOUNT_C ? 'password' : 'prf',
      ]);
    }
    const name = decodeURIComponent(new URL(storageUrl()).pathname.slice(1));
    const admin = new Client({ connectionString: testDatabaseUrl() });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.query(`CREATE DATABASE "${name}"`);
    } finally {
      await admin.end();
    }
    throwIfEnded(signal);
    // One connection that acts as wallet_sync for every statement of the job, its store and the signer bridge.
    db = new SyncDatabase(new Pool({ connectionString: testDatabaseUrl(), max: 1 }));
    await db.query(`SET ROLE "${SYNC_ROLE}"`);
    const bridge = new SignBridge(new SignRequestStore(db), signOptions);
    const config = { domain: DOMAIN, serverAddress: address };
    addresses = new SparkAddresses({ config, store: new SparkAddressStore(db), log });
    const module = await new SparkSdkLoader().load();
    for (const account of Object.keys(WALLETS) as Account[]) {
      throwIfEnded(signal);
      const wallet = { sdk: undefined as unknown as SdkInstance, job: SESSION_JOB };
      wallet.sdk = await buildSparkSdk(module, {
        network: 'regtest',
        storage: { kind: 'postgres', url: storageUrl() },
        chain: {} as SparkChainService,
        identityPublicKey: WALLETS[account].identity,
        signers: proxySigners(bridge, account, WALLETS[account].identity, () => wallet.job),
        lnurlDomain: lnurlDomainOf(config),
      });
      instances.push(wallet.sdk);
      wallets.set(account, wallet);
    }
    throwIfEnded(signal);
    device = new ScriptedDevice(owner);
    device.start();
  }

  beforeAll(() => {
    setup = setUp(setupEnd.signal);
    return setup;
  }, 120_000);

  afterAll(async () => {
    setupEnd.abort();
    // The step that was under way ends first, so what it opened is closed below; `beforeAll` reported its error.
    await setup?.catch(() => undefined);
    device?.stop();
    await Promise.all(instances.map((sdk) => sdk.disconnect().catch(() => undefined)));
    await db?.close();
    await owner?.destroy();
  }, 120_000);

  /** One run of the job for the account's open wallet, as SparkWallets runs it on the wallet's queue. */
  async function run(account: Account): Promise<void> {
    const wallet = wallets.get(account)!;
    try {
      await addresses.run({
        accountId: account,
        identityPublicKey: WALLETS[account].identity,
        sdk: wallet.sdk,
        setJob: (job) => {
          wallet.job = job;
        },
      });
    } finally {
      wallet.job = SESSION_JOB;
    }
  }

  async function row(account: Account) {
    const [stored] = await owner.query(
      `SELECT "id", "wallet_account_id", "name", "status", "error_code", "attempts", "next_attempt_at"
       FROM "spark_lightning_address" WHERE "identity_public_key" = $1 AND "domain" = $2`,
      [WALLETS[account].identity, DOMAIN],
    );
    return stored;
  }

  /** The time of the database's clock, which sets `next_attempt_at`. */
  async function databaseNow(): Promise<number> {
    const [{ now }] = await owner.query('SELECT now() AS "now"');
    return now.getTime();
  }

  /**
   * The next attempt lies `seconds` after a moment between `before`, read before the run that set it, and now, however
   * long the run took (A38: no time bound).
   */
  async function expectNextAttempt(nextAttemptAt: Date, seconds: number, before: number): Promise<void> {
    expect(nextAttemptAt).toBeInstanceOf(Date);
    expect(nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + seconds * 1000);
    expect(nextAttemptAt.getTime()).toBeLessThanOrEqual((await databaseNow()) + seconds * 1000);
  }

  async function makeDue(account: Account): Promise<void> {
    await owner.query(
      `UPDATE "spark_lightning_address" SET "next_attempt_at" = now() - interval '1 second'
       WHERE "identity_public_key" = $1`,
      [WALLETS[account].identity],
    );
  }

  /** The LNURL server's public lookup of a name, as a payer reads it (through the edge on a deployment). */
  async function lookupName(name: string): Promise<{ status: number; body: unknown }> {
    const response = await fetch(`http://${DOMAIN}/.well-known/lnurlp/${name}`);
    return { status: response.status, body: await response.json() };
  }

  it('registers the derived name of a wallet with scripted device answers', async () => {
    device.modes.set(ACCOUNT_A, 'sign');
    expect(await lookupName(WALLETS[ACCOUNT_A].name)).toMatchObject({ status: 404 });
    await run(ACCOUNT_A);
    const stored = await row(ACCOUNT_A);
    expect(stored).toMatchObject({
      wallet_account_id: ACCOUNT_A,
      name: WALLETS[ACCOUNT_A].name,
      status: 'registered',
      error_code: null,
      attempts: 1,
      next_attempt_at: null,
    });
    // One sign request, of the job address, bound to the row, with the register message of the derived name.
    const requests = device.seen.filter((seen) => seen.account === ACCOUNT_A);
    expect(requests).toEqual([
      { account: ACCOUNT_A, job: 'address', jobRef: stored.id, method: 'signMessage', message: expect.any(String) },
    ]);
    expect(requests[0].message.split('\n').slice(0, 4)).toEqual([
      'breez-lnurl:v2',
      'register',
      DOMAIN,
      'f37ee27f7d3264c7',
    ]);
    // The server answers the address publicly now, with the fixed description.
    const published = await lookupName(WALLETS[ACCOUNT_A].name);
    expect(published.status).toBe(200);
    expect(JSON.stringify(published.body)).toContain(`Pay to f37ee27f7d3264c7@${DOMAIN}`);
    // A registered row is never registered again.
    await run(ACCOUNT_A);
    expect(device.seen.filter((seen) => seen.account === ACCOUNT_A)).toHaveLength(1);
  }, 60_000);

  it('ends a refused register with sign-refused and a silent device with sign-timeout', async () => {
    device.modes.set(ACCOUNT_C, 'refuse');
    const beforeRefused = await databaseNow();
    await run(ACCOUNT_C);
    const refused = await row(ACCOUNT_C);
    expect(refused).toMatchObject({ status: 'failed', error_code: 'sign-refused' });
    // The next attempt is set to a minute after the claim, before the call.
    await expectNextAttempt(refused.next_attempt_at, 60, beforeRefused);
    // Not due yet: nothing happens.
    await run(ACCOUNT_C);
    expect(device.seen.filter((seen) => seen.account === ACCOUNT_C)).toHaveLength(1);

    device.modes.set(ACCOUNT_C, 'silent');
    await makeDue(ACCOUNT_C);
    const beforeTimedOut = await databaseNow();
    signOptions.signTimeoutMs = SILENT_SIGN_TIMEOUT_MS;
    try {
      await run(ACCOUNT_C);
    } finally {
      signOptions.signTimeoutMs = SIGN_TIMEOUT_MS;
    }
    const timedOut = await row(ACCOUNT_C);
    expect(timedOut).toMatchObject({ status: 'failed', error_code: 'sign-timeout', attempts: 2 });
    // Two minutes after the claim, before the wait for the silent device.
    await expectNextAttempt(timedOut.next_attempt_at, 120, beforeTimedOut);
    expect(await lookupName(WALLETS[ACCOUNT_C].name)).toMatchObject({ status: 404 });
  }, 60_000);

  it('ends a second identity with a forced colliding name failed with name-taken (409), never tried again', async () => {
    // Identity B's row holds A's registered name, as two identities whose names collide would.
    await owner.query(
      `INSERT INTO "spark_lightning_address" ("wallet_account_id", "identity_public_key", "domain", "name")
       VALUES ($1, $2, $3, $4)`,
      [ACCOUNT_B, WALLETS[ACCOUNT_B].identity, DOMAIN, WALLETS[ACCOUNT_A].name],
    );
    device.modes.set(ACCOUNT_B, 'sign');
    await run(ACCOUNT_B);
    expect(await row(ACCOUNT_B)).toMatchObject({ status: 'failed', error_code: 'name-taken', next_attempt_at: null });
    expect(log.entries).toContainEqual({
      level: 'error',
      message: 'spark lightning address name taken',
      fields: { account: ACCOUNT_B },
    });
    // The device signed the register of the colliding name: the server refused it, not the proxy.
    expect(device.seen.filter((seen) => seen.account === ACCOUNT_B).map((seen) => seen.message.split('\n')[3])).toEqual(
      [WALLETS[ACCOUNT_A].name],
    );
    await makeDue(ACCOUNT_B);
    await run(ACCOUNT_B);
    expect(device.seen.filter((seen) => seen.account === ACCOUNT_B)).toHaveLength(1);
    // A's address is unchanged.
    expect((await lookupName(WALLETS[ACCOUNT_A].name)).status).toBe(200);
  }, 60_000);

  it('ends a register over the daily limit of the server with rate-limited (429), tried again after a day', async () => {
    device.modes.set(ACCOUNT_C, 'sign');
    await makeDue(ACCOUNT_C);
    await run(ACCOUNT_C);
    const registered = await row(ACCOUNT_C);
    expect(registered).toMatchObject({ status: 'registered', name: WALLETS[ACCOUNT_C].name });
    // The `password` account C registered exactly as the `prf` account A: the same row and one sign request of the
    // job address bound to its row with the register message of its own derived name.
    expect(
      await owner.query(`SELECT "id", "seed_protection" FROM "wallet_account" WHERE "id" = ANY($1) ORDER BY "id"`, [
        [ACCOUNT_A, ACCOUNT_C],
      ]),
    ).toEqual([
      { id: ACCOUNT_A, seed_protection: 'prf' },
      { id: ACCOUNT_C, seed_protection: 'password' },
    ]);
    expect(registered).toMatchObject({ wallet_account_id: ACCOUNT_C, error_code: null, next_attempt_at: null });
    const lastOfC = device.seen.filter((seen) => seen.account === ACCOUNT_C).at(-1)!;
    expect(lastOfC).toMatchObject({ job: 'address', jobRef: registered.id, method: 'signMessage' });
    expect(lastOfC.message.split('\n').slice(0, 4)).toEqual([
      'breez-lnurl:v2',
      'register',
      DOMAIN,
      WALLETS[ACCOUNT_C].name,
    ]);
    expect((await lookupName(WALLETS[ACCOUNT_C].name)).status).toBe(200);
    // The server allows one registration per identity and day (`--max-registrations-per-day 1`): changing the name
    // registered on the server is refused with 429 at the latest at the second change.
    const outcomes: string[] = [];
    for (const name of ['00000000000000c1', '00000000000000c2']) {
      await owner.query(
        `UPDATE "spark_lightning_address" SET "name" = $2, "status" = 'requested', "next_attempt_at" = NULL
         WHERE "identity_public_key" = $1`,
        [WALLETS[ACCOUNT_C].identity, name],
      );
      const before = await databaseNow();
      await run(ACCOUNT_C);
      const stored = await row(ACCOUNT_C);
      outcomes.push(stored.status === 'registered' ? 'registered' : stored.error_code);
      if (stored.status !== 'registered') {
        expect(stored).toMatchObject({ status: 'failed', error_code: 'rate-limited' });
        await expectNextAttempt(stored.next_attempt_at, 24 * 3600, before);
        break;
      }
    }
    expect(outcomes.at(-1)).toBe('rate-limited');
  }, 60_000);
});
