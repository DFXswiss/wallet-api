import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { decodeSparkAddress } from '../../src/addresses/spark-address';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { SPARK_TABLES } from '../../src/migrations/1798200000000-SparkWallet';
import { SPARK_CHANNELS, SparkStore, isOpenIdentityConflict } from '../../src/spark/spark.store';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';
const IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const OTHER_IDENTITY = `03${'11'.repeat(32)}`;

/** A connection that acts as `role` for every statement: what the endpoints or the sync service may do. */
async function asRoleSource(role: string): Promise<DataSource> {
  const source = new DataSource({ type: 'postgres', url: testDatabaseUrl(), extra: { max: 1 } });
  await source.initialize();
  await source.query(`SET ROLE "${role}"`);
  return source;
}

/** Runs `sql` as `role` in a transaction that is rolled back; answers the error message or 'ok'. */
async function tryAs(source: DataSource, role: string, sql: string, params: unknown[] = []): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    await runner.query(`SET LOCAL ROLE "${role}"`);
    await runner.query(sql, params);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

describe('Spark tables, grants and the store of the endpoints (step S1)', () => {
  let owner: DataSource;
  let api: DataSource;
  let sync: DataSource;
  let store: SparkStore;
  let listener: Client;
  const notifications: { channel: string; payload: string | undefined }[] = [];

  beforeAll(async () => {
    owner = await freshSchema();
    for (const account of [ACCOUNT, OTHER]) {
      await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    }
    api = await asRoleSource(API_ROLE);
    sync = await asRoleSource(SYNC_ROLE);
    store = new SparkStore(api);
    listener = new Client({ connectionString: testDatabaseUrl() });
    await listener.connect();
    listener.on('notification', (message) =>
      notifications.push({ channel: message.channel, payload: message.payload }),
    );
    for (const channel of Object.values(SPARK_CHANNELS)) {
      await listener.query(`LISTEN ${channel}`);
    }
  });

  afterAll(async () => {
    await listener?.end();
    await api?.destroy();
    await sync?.destroy();
    await owner?.destroy();
  });

  beforeEach(() => {
    notifications.length = 0;
  });

  /** Waits until the notifications of the last statements have arrived. */
  async function notified(count: number): Promise<{ channel: string; payload: string | undefined }[]> {
    for (let i = 0; i < 100 && notifications.length < count; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return [...notifications];
  }

  describe('grants', () => {
    it('lets each side write only its own tables and columns', async () => {
      const checks: [string, string, string, string][] = [
        // [role, statement, expected, why]
        [
          SYNC_ROLE,
          `INSERT INTO spark_session (wallet_account_id, identity_public_key) VALUES ('${ACCOUNT}', '${IDENTITY}')`,
          'denied',
          'the session is the device’s',
        ],
        [
          API_ROLE,
          `INSERT INTO spark_wallet_state (wallet_account_id, status) VALUES ('${ACCOUNT}', 'ready')`,
          'denied',
          'the wallet state is the SDK’s',
        ],
        [
          API_ROLE,
          `INSERT INTO spark_payment (wallet_account_id, id, direction, method, status, amount_sats, paid_at) VALUES ('${ACCOUNT}', 'p', 'send', 'spark', 'completed', 1, now())`,
          'denied',
          'payments come from the SDK',
        ],
        [
          API_ROLE,
          `INSERT INTO spark_sign_request (wallet_account_id, job, signer, method, request, expires_at) VALUES ('${ACCOUNT}', 'claim', 'spark', 'prepareClaim', '{}', now())`,
          'denied',
          'sign requests come from the SDK',
        ],
        [API_ROLE, `UPDATE spark_sign_request SET request = '{}'`, 'denied', 'the endpoints never change a request'],
        [
          API_ROLE,
          `UPDATE spark_sign_request SET answer = '{}', status = 'answered', answered_at = now()`,
          'ok',
          'the endpoints store the answer',
        ],
        [
          SYNC_ROLE,
          `INSERT INTO spark_receive_request (wallet_account_id, method) VALUES ('${ACCOUNT}', 'bolt11')`,
          'denied',
          'only the user starts a receive',
        ],
        [
          API_ROLE,
          `UPDATE spark_receive_request SET payment_request = 'lnbc1'`,
          'denied',
          'the invoice comes from the SDK',
        ],
        [
          SYNC_ROLE,
          `UPDATE spark_receive_request SET payment_request = 'lnbc1', status = 'ready'`,
          'ok',
          'the SDK answers a receive',
        ],
        [
          SYNC_ROLE,
          `INSERT INTO spark_send_request (wallet_account_id, destination) VALUES ('${ACCOUNT}', 'x')`,
          'denied',
          'only the user starts a send',
        ],
        [API_ROLE, `UPDATE spark_send_request SET package = '{}'`, 'denied', 'the package comes from the SDK'],
        [SYNC_ROLE, `UPDATE spark_send_request SET signature = '{}'`, 'denied', 'only the device signs'],
        [
          SYNC_ROLE,
          `UPDATE spark_send_request SET package = '{}', status = 'prepared'`,
          'ok',
          'the SDK prepares the package',
        ],
        [
          API_ROLE,
          `UPDATE spark_send_request SET signature = '{}', status = 'signed'`,
          'ok',
          'the device signs the package',
        ],
        [SYNC_ROLE, `SELECT * FROM passkey_address`, 'denied', 'the sync service reads the identity from the session'],

        // The endpoints keep the session, but never delete it or move it to another account.
        [API_ROLE, `DELETE FROM spark_session`, 'denied', 'a session is ended, never deleted'],
        [API_ROLE, `UPDATE spark_session SET wallet_account_id = '${OTHER}'`, 'denied', 'a session keeps its account'],
        [
          API_ROLE,
          `UPDATE spark_session SET identity_public_key = '${IDENTITY}', last_seen_at = now(), ended_at = now(), started_at = now()`,
          'ok',
          'the device renews and ends its session',
        ],
        [
          API_ROLE,
          `INSERT INTO spark_session (wallet_account_id, identity_public_key, ended_at) VALUES ('${ACCOUNT}', '${IDENTITY}', now())`,
          'denied',
          'a session starts open',
        ],

        // The sync service only expires a sign request; the answer is the device's.
        [SYNC_ROLE, `UPDATE spark_sign_request SET status = 'expired'`, 'ok', 'the sync service expires a request'],
        [SYNC_ROLE, `UPDATE spark_sign_request SET answer = '{}'`, 'denied', 'only the device answers'],
        [SYNC_ROLE, `UPDATE spark_sign_request SET refusal_code = 'x'`, 'denied', 'only the device refuses'],
        [SYNC_ROLE, `UPDATE spark_sign_request SET answered_at = now()`, 'denied', 'only the device answers'],
        [
          SYNC_ROLE,
          `INSERT INTO spark_sign_request (wallet_account_id, job, signer, method, request, expires_at, status, answer)
           VALUES ('${ACCOUNT}', 'claim', 'spark', 'm', '{}', now(), 'answered', '{}')`,
          'denied',
          'a sign request starts without an answer',
        ],
        [
          API_ROLE,
          `UPDATE spark_send_request SET status = 'refused', error_code = 'user-declined'`,
          'ok',
          'the device refuses a package',
        ],

        // The endpoints insert the request only, never a value the SDK writes.
        [
          API_ROLE,
          `INSERT INTO spark_receive_request (wallet_account_id, method, amount_sats, description) VALUES ('${ACCOUNT}', 'bolt11', 1, 'x')`,
          'ok',
          'the user starts a receive',
        ],
        [
          API_ROLE,
          `INSERT INTO spark_receive_request (wallet_account_id, method, payment_request) VALUES ('${ACCOUNT}', 'bolt11', 'lnbc1')`,
          'denied',
          'the endpoints cannot insert an invoice',
        ],
        [
          API_ROLE,
          `INSERT INTO spark_receive_request (wallet_account_id, method, status) VALUES ('${ACCOUNT}', 'bolt11', 'ready')`,
          'denied',
          'the endpoints cannot insert a receive as ready',
        ],
        [
          API_ROLE,
          `INSERT INTO spark_receive_request (wallet_account_id, method, error_code) VALUES ('${ACCOUNT}', 'bolt11', 'x')`,
          'denied',
          'the endpoints cannot insert an error code',
        ],
        [
          API_ROLE,
          `INSERT INTO spark_send_request (wallet_account_id, destination, amount_sats) VALUES ('${ACCOUNT}', 'x', 1)`,
          'ok',
          'the user starts a send',
        ],
        ...(
          [
            ['package', `'{}'`],
            ['status', `'published'`],
            ['amount_sat', '1'],
            ['fee_sat', '1'],
            ['target', `'{}'`],
            ['payment_id', `'p'`],
            ['published_at', 'now()'],
            ['expires_at', 'now()'],
            ['signature', `'{}'`],
          ] as const
        ).map(
          ([column, value]) =>
            [
              API_ROLE,
              `INSERT INTO spark_send_request (wallet_account_id, destination, ${column}) VALUES ('${ACCOUNT}', 'x', ${value})`,
              'denied',
              `the endpoints cannot insert a send with ${column}`,
            ] as [string, string, string, string],
        ),
      ];
      const results = [];
      for (const [role, sql, expected, why] of checks) {
        const result = await tryAs(owner, role, sql);
        results.push({
          role,
          why,
          result: result === 'ok' ? 'ok' : result.includes('permission denied') ? 'denied' : result,
        });
        expect({ role, why, result: results[results.length - 1].result }).toEqual({ role, why, result: expected });
      }
    });

    it('lets both sides read every Spark table', async () => {
      for (const table of SPARK_TABLES) {
        expect(await tryAs(owner, API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
        expect(await tryAs(owner, SYNC_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      }
    });

    it('lets only the endpoints use the identity challenges', async () => {
      const insert = `INSERT INTO spark_identity_challenge
        (wallet_account_id, purpose, identity_public_key, challenge, expires_at)
        VALUES ('${ACCOUNT}', 'session', '${IDENTITY}', '${'ab'.repeat(32)}', now())`;
      for (const sql of [insert, 'SELECT * FROM spark_identity_challenge', 'DELETE FROM spark_identity_challenge']) {
        expect(await tryAs(owner, API_ROLE, sql)).toBe('ok');
        expect(await tryAs(owner, SYNC_ROLE, sql)).toContain('permission denied');
      }
    });
  });

  describe('identity challenges', () => {
    const CHALLENGE = 'ab'.repeat(32);

    it('takes a challenge once, only for its account, purpose and identity, and only before it expires', async () => {
      const { expiresAt } = await store.issueIdentityChallenge(ACCOUNT, 'session', IDENTITY, CHALLENGE, 120);
      expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 100_000);
      expect(await store.takeIdentityChallenge(OTHER, 'session', IDENTITY, CHALLENGE)).toBe(false);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'address', IDENTITY, CHALLENGE)).toBe(false);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'session', IDENTITY, 'cd'.repeat(32))).toBe(false);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'session', IDENTITY, CHALLENGE)).toBe(true);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'session', IDENTITY, CHALLENGE)).toBe(false);

      // For another identity: taken, but not valid.
      await store.issueIdentityChallenge(ACCOUNT, 'session', IDENTITY, CHALLENGE, 120);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'session', OTHER_IDENTITY, CHALLENGE)).toBe(false);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'session', IDENTITY, CHALLENGE)).toBe(false);

      // Expired: taken, but not valid.
      await store.issueIdentityChallenge(ACCOUNT, 'session', IDENTITY, CHALLENGE, 0);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'session', IDENTITY, CHALLENGE)).toBe(false);
      expect(await owner.query(`SELECT count(*)::int AS n FROM spark_identity_challenge`)).toEqual([{ n: 0 }]);
    });

    it('keeps one challenge per account and purpose: a new one replaces the old one', async () => {
      await store.issueIdentityChallenge(ACCOUNT, 'address', IDENTITY, CHALLENGE, 120);
      await store.issueIdentityChallenge(ACCOUNT, 'address', OTHER_IDENTITY, 'cd'.repeat(32), 120);
      await store.issueIdentityChallenge(ACCOUNT, 'session', IDENTITY, 'ef'.repeat(32), 120);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'address', IDENTITY, CHALLENGE)).toBe(false);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'address', OTHER_IDENTITY, 'cd'.repeat(32))).toBe(true);
      expect(await store.takeIdentityChallenge(ACCOUNT, 'session', IDENTITY, 'ef'.repeat(32))).toBe(true);
    });

    it('refuses a malformed challenge or identity', async () => {
      await expect(store.issueIdentityChallenge(ACCOUNT, 'session', IDENTITY, 'xyz', 120)).rejects.toThrow(
        /check constraint/,
      );
      await expect(store.issueIdentityChallenge(ACCOUNT, 'session', 'not-a-key', CHALLENGE, 120)).rejects.toThrow(
        /check constraint/,
      );
    });
  });

  describe('sessions', () => {
    it('reads the stored Spark address of the account only', async () => {
      expect(await store.storedSparkAddress(ACCOUNT)).toBeUndefined();
      await owner.query(`INSERT INTO passkey_address (wallet_account_id, chain, address) VALUES ($1, 'spark', $2)`, [
        ACCOUNT,
        VALID_SPARK_ADDRESS,
      ]);
      expect(await store.storedSparkAddress(ACCOUNT)).toBe(VALID_SPARK_ADDRESS);
      expect(await store.storedSparkAddress(OTHER)).toBeUndefined();
    });

    it('starts, renews, ends and restarts a session, and notifies the sync service each time', async () => {
      expect(await store.session(ACCOUNT)).toBeUndefined();
      expect(await store.touchSession(ACCOUNT)).toBe(false);

      const first = await store.upsertSession(ACCOUNT, IDENTITY);
      expect(first).toMatchObject({ identityPublicKey: IDENTITY, endedAt: null });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const renewed = await store.upsertSession(ACCOUNT, IDENTITY);
      expect(renewed.startedAt).toEqual(first.startedAt);
      expect(renewed.lastSeenAt.getTime()).toBeGreaterThanOrEqual(first.lastSeenAt.getTime());
      expect(await store.touchSession(ACCOUNT)).toBe(true);

      await store.endSession(ACCOUNT);
      expect((await store.session(ACCOUNT))?.endedAt).toBeInstanceOf(Date);
      expect(await store.touchSession(ACCOUNT)).toBe(false);
      await store.endSession(ACCOUNT);

      await new Promise((resolve) => setTimeout(resolve, 20));
      const restarted = await store.upsertSession(ACCOUNT, IDENTITY);
      expect(restarted.endedAt).toBeNull();
      expect(restarted.startedAt.getTime()).toBeGreaterThan(first.startedAt.getTime());

      await new Promise((resolve) => setTimeout(resolve, 20));
      const changed = await store.upsertSession(ACCOUNT, OTHER_IDENTITY);
      expect(changed.startedAt.getTime()).toBeGreaterThan(restarted.startedAt.getTime());
      await store.upsertSession(ACCOUNT, IDENTITY);

      // Five starts or renewals and one end; the second end changed nothing and stays silent.
      const received = await notified(6);
      expect(received.filter((entry) => entry.channel === SPARK_CHANNELS.session)).toHaveLength(6);
      expect(new Set(received.map((entry) => entry.payload))).toEqual(new Set([ACCOUNT]));
    });

    it('refuses an identity that is not a compressed key', async () => {
      await expect(store.upsertSession(OTHER, 'not-a-key')).rejects.toThrow(/check constraint/);
    });

    // Regression (wallet-api:spark:identity-binding-without-proof-of-possession): two accounts could hold open sessions
    // on one identity, so the sync service opened two SDK instances on it.
    it('lets one identity have one open session across accounts; a stale one of another account is ended', async () => {
      // ACCOUNT holds an open, live session on IDENTITY (the test above).
      const conflict = await store.upsertSession(OTHER, IDENTITY).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(isOpenIdentityConflict(conflict)).toBe(true);

      // Still live: nothing is ended.
      await store.endStaleSessions(OTHER, IDENTITY, 60);
      expect((await store.session(ACCOUNT))?.endedAt).toBeNull();

      // Not seen for two minutes: ended (and the sync service is told), so the identity is free.
      await owner.query(
        `UPDATE spark_session SET last_seen_at = now() - interval '2 minutes' WHERE wallet_account_id = $1`,
        [ACCOUNT],
      );
      notifications.length = 0;
      await store.endStaleSessions(OTHER, IDENTITY, 60);
      expect((await store.session(ACCOUNT))?.endedAt).toBeInstanceOf(Date);
      expect(await notified(1)).toEqual([{ channel: SPARK_CHANNELS.session, payload: ACCOUNT }]);
      // The account's own session is never ended this way.
      await store.upsertSession(OTHER, IDENTITY);
      await owner.query(
        `UPDATE spark_session SET last_seen_at = now() - interval '2 minutes' WHERE wallet_account_id = $1`,
        [OTHER],
      );
      await store.endStaleSessions(OTHER, IDENTITY, 60);
      expect((await store.session(OTHER))?.endedAt).toBeNull();

      // Back to ACCOUNT holding the identity, as the tests below expect.
      await store.endSession(OTHER);
      await store.upsertSession(ACCOUNT, IDENTITY);
    });

    it('reads the wallet state the sync service keeps', async () => {
      expect(await store.walletState(ACCOUNT)).toBeUndefined();
      await sync.query(
        `INSERT INTO spark_wallet_state (wallet_account_id, status, balance_sats, synced_at) VALUES ($1, 'ready', 2500, now())`,
        [ACCOUNT],
      );
      expect(await store.walletState(ACCOUNT)).toMatchObject({ status: 'ready', balanceSats: 2500, errorCode: null });
      await sync.query(
        `UPDATE spark_wallet_state SET balance_sats = NULL, synced_at = NULL WHERE wallet_account_id = $1`,
        [ACCOUNT],
      );
      expect(await store.walletState(ACCOUNT)).toMatchObject({ balanceSats: null, syncedAt: null });
    });
  });

  describe('sign requests', () => {
    async function signRequest(account: string, expiresIn: string, method = 'prepareClaim'): Promise<string> {
      const [row] = await sync.query(
        `INSERT INTO spark_sign_request (wallet_account_id, job, signer, method, request, expires_at)
         VALUES ($1, 'claim', 'spark', $2, '{"transferId":"t"}', now() + $3::interval) RETURNING id`,
        [account, method, expiresIn],
      );
      return row.id;
    }

    it('hands out the pending, unexpired requests of the account, oldest first', async () => {
      const first = await signRequest(ACCOUNT, '1 hour', 'first');
      const second = await signRequest(ACCOUNT, '1 hour', 'second');
      await signRequest(ACCOUNT, '-1 second', 'expired');
      await signRequest(OTHER, '1 hour', 'other account');
      const rows = await store.pendingSignRequests(ACCOUNT, 20);
      expect(rows.map((row) => row.method)).toEqual(['first', 'second']);
      expect(rows[0]).toMatchObject({
        id: first,
        job: 'claim',
        jobRef: null,
        signer: 'spark',
        request: { transferId: 't' },
      });
      expect(await store.pendingSignRequests(ACCOUNT, 1)).toHaveLength(1);
      await store.closeSignRequest(ACCOUNT, first, { answer: null });
      await store.closeSignRequest(ACCOUNT, second, { answer: null });
    });

    it('stores an answer or a refusal once, only for the account, and notifies the sync service', async () => {
      const answered = await signRequest(ACCOUNT, '1 hour');
      const refused = await signRequest(ACCOUNT, '1 hour');
      const expired = await signRequest(ACCOUNT, '-1 second');
      const foreign = await signRequest(OTHER, '1 hour');

      expect(await store.closeSignRequest(ACCOUNT, answered, { answer: [{ share: 'ab' }] })).toBe(true);
      expect(await store.closeSignRequest(ACCOUNT, answered, { answer: [] })).toBe(false);
      expect(await store.closeSignRequest(ACCOUNT, refused, { refusalCode: 'policy' })).toBe(true);
      expect(await store.closeSignRequest(ACCOUNT, expired, { answer: {} })).toBe(false);
      expect(await store.closeSignRequest(ACCOUNT, foreign, { answer: {} })).toBe(false);

      const rows = await owner.query(
        `SELECT id, status, answer, refusal_code, answered_at IS NOT NULL AS answered FROM spark_sign_request WHERE id = ANY($1)`,
        [[answered, refused, expired, foreign]],
      );
      const byId = Object.fromEntries(rows.map((row: { id: string }) => [row.id, row]));
      expect(byId[answered]).toMatchObject({
        status: 'answered',
        answer: [{ share: 'ab' }],
        refusal_code: null,
        answered: true,
      });
      expect(byId[refused]).toMatchObject({ status: 'refused', answer: null, refusal_code: 'policy', answered: true });
      expect(byId[expired]).toMatchObject({ status: 'pending', answered: false });
      expect(byId[foreign]).toMatchObject({ status: 'pending', answered: false });

      const ids = [answered, refused, expired, foreign];
      await notified(2);
      expect(notifications.filter((entry) => ids.includes(entry.payload as string))).toEqual([
        { channel: SPARK_CHANNELS.signAnswer, payload: answered },
        { channel: SPARK_CHANNELS.signAnswer, payload: refused },
      ]);

      expect(await store.signRequestStatus(ACCOUNT, answered)).toEqual({ status: 'answered', expired: false });
      expect(await store.signRequestStatus(ACCOUNT, expired)).toEqual({ status: 'pending', expired: true });
      expect(await store.signRequestStatus(ACCOUNT, foreign)).toBeUndefined();
    });
  });

  describe('payments', () => {
    it('lists the payments of the account, newest first, with sats as numbers', async () => {
      await sync.query(
        `INSERT INTO spark_payment (wallet_account_id, id, direction, method, status, amount_sats, fee_sats, paid_at, details)
         VALUES ($1, 'old', 'receive', 'lightning', 'completed', 1000, 0, now() - interval '1 day', '{"description":"tea"}'),
                ($1, 'new', 'send', 'spark', 'pending', 2100000000000000, 3, now(), '{}'),
                ($2, 'foreign', 'send', 'spark', 'completed', 1, 0, now(), '{}')`,
        [ACCOUNT, OTHER],
      );
      const rows = await store.payments(ACCOUNT, 0, 20);
      expect(rows.map((row) => row.id)).toEqual(['new', 'old']);
      expect(rows[0]).toMatchObject({
        direction: 'send',
        status: 'pending',
        amountSats: 2_100_000_000_000_000,
        feeSats: 3,
      });
      expect(rows[1]).toMatchObject({ details: { description: 'tea' } });
      expect((await store.payments(ACCOUNT, 1, 20)).map((row) => row.id)).toEqual(['old']);
    });
  });

  describe('receive and send requests', () => {
    it('creates receive requests up to the open limit and notifies the sync service', async () => {
      const first = await store.createReceive(ACCOUNT, { method: 'bolt11', amountSats: 1000, description: 'tea' }, 2);
      expect(first).toMatchObject({ method: 'bolt11', amountSats: 1000, description: 'tea', status: 'requested' });
      const second = await store.createReceive(
        ACCOUNT,
        { method: 'sparkAddress', amountSats: null, description: null },
        2,
      );
      expect(second).toMatchObject({ amountSats: null, description: null });
      expect(
        await store.createReceive(ACCOUNT, { method: 'bolt11', amountSats: null, description: null }, 2),
      ).toBeUndefined();
      expect(
        await store.createReceive(OTHER, { method: 'bolt11', amountSats: null, description: null }, 2),
      ).toBeDefined();

      // A request the sync service has answered no longer counts as open.
      await sync.query(`UPDATE spark_receive_request SET status = 'ready', payment_request = 'lnbc1' WHERE id = $1`, [
        first?.id,
      ]);
      expect(
        await store.createReceive(ACCOUNT, { method: 'bolt11', amountSats: null, description: null }, 2),
      ).toBeDefined();
      expect(await store.receive(ACCOUNT, first?.id as string)).toMatchObject({
        status: 'ready',
        paymentRequest: 'lnbc1',
      });
      expect(await store.receive(OTHER, first?.id as string)).toBeUndefined();

      const received = await notified(4);
      expect(received.filter((entry) => entry.channel === SPARK_CHANNELS.receive)).toHaveLength(4);
    });

    it('creates send requests up to the open limit and stores the signature of a prepared package once', async () => {
      const send = (await store.createSend(ACCOUNT, { destination: 'spark1x', amountSats: 1000 }, 2)) as {
        id: string;
      };
      expect(send).toMatchObject({
        destination: 'spark1x',
        amountSats: 1000,
        status: 'requested',
        package: null,
      });
      // One unsettled send per invoice: a second one to the same invoice is refused, also below the open limit.
      const unprepared = (await store.createSend(ACCOUNT, { destination: 'lnbc1', amountSats: null }, 3)) as {
        id: string;
      };
      expect(await store.createSend(ACCOUNT, { destination: 'lnbc1', amountSats: null }, 3)).toBeUndefined();
      expect(await store.hasUnsettledSendTo(ACCOUNT, 'lnbc1')).toBe(true);
      expect(await store.hasUnsettledSendTo(OTHER, 'lnbc1')).toBe(false);
      expect(await store.createSend(OTHER, { destination: 'lnbc1', amountSats: null }, 3)).toBeDefined();
      // A Spark address may have several open sends.
      expect(await store.createSend(ACCOUNT, { destination: 'spark1x', amountSats: 5 }, 3)).toBeDefined();
      expect(await store.createSend(ACCOUNT, { destination: 'x', amountSats: null }, 3)).toBeUndefined();

      // Not prepared yet: nothing to sign.
      expect(await store.signSend(ACCOUNT, send.id, { type: 'transfer' })).toBe(false);

      await sync.query(
        `UPDATE spark_send_request SET status = 'prepared', package = '{"type":"transfer"}', amount_sat = 1000, fee_sat = 3,
           target = '{"type":"lightning"}', prepared_at = now(), expires_at = now() + interval '1 hour' WHERE id = $1`,
        [send.id],
      );
      expect(await store.signSend(OTHER, send.id, {})).toBe(false);
      expect(await store.signSend(ACCOUNT, send.id, { type: 'transfer', signed: { ok: 1 } })).toBe(true);
      expect(await store.signSend(ACCOUNT, send.id, {})).toBe(false);
      expect(await store.send(ACCOUNT, send.id)).toMatchObject({
        status: 'signed',
        package: { type: 'transfer' },
        amountSat: 1000,
        feeSat: 3,
        target: { type: 'lightning' },
      });
      expect((await store.send(ACCOUNT, send.id))?.signedAt).toBeInstanceOf(Date);

      // An expired package can no longer be signed.
      await sync.query(
        `UPDATE spark_send_request SET status = 'prepared', package = '{}', expires_at = now() - interval '1 second' WHERE id = $1`,
        [unprepared.id],
      );
      expect(await store.signSend(ACCOUNT, unprepared.id, {})).toBe(false);
      expect(await store.send(OTHER, send.id)).toBeUndefined();

      // All three sends are still open. Only a prepared send can be refused, and only by its account.
      expect(await store.createSend(ACCOUNT, { destination: 'x', amountSats: null }, 3)).toBeUndefined();
      expect(await store.refuseSend(ACCOUNT, send.id, 'user-declined')).toBe(false);
      expect(await store.refuseSend(OTHER, unprepared.id, 'user-declined')).toBe(false);
      expect(await store.refuseSend(ACCOUNT, unprepared.id, 'user-declined')).toBe(true);
      expect(await store.send(ACCOUNT, unprepared.id)).toMatchObject({ status: 'refused', errorCode: 'user-declined' });
      // A refused send no longer counts as open, nor against its invoice.
      expect(await store.hasUnsettledSendTo(ACCOUNT, 'lnbc1')).toBe(false);
      expect(await store.createSend(ACCOUNT, { destination: 'lnbc1', amountSats: null }, 3)).toBeDefined();

      await notified(5);
      const ids = [send.id, unprepared.id];
      expect(
        notifications
          .filter((entry) => entry.channel === SPARK_CHANNELS.send && ids.includes(entry.payload as string))
          .map((entry) => entry.payload),
      ).toEqual([send.id, unprepared.id, send.id, unprepared.id]);
    });

    it('creates only one of two sends to the same invoice that arrive at the same time', async () => {
      const second = await asRoleSource(API_ROLE);
      try {
        const results = await Promise.all([
          store.createSend(OTHER, { destination: 'lnbc1race', amountSats: null }, 10),
          new SparkStore(second).createSend(OTHER, { destination: 'lnbc1race', amountSats: null }, 10),
        ]);
        expect(results.filter((row) => row !== undefined)).toHaveLength(1);
        expect(
          await owner.query(`SELECT count(*)::int AS n FROM spark_send_request WHERE destination = 'lnbc1race'`),
        ).toEqual([{ n: 1 }]);
      } finally {
        await second.destroy();
      }
    });

    it('keeps the open cap when many requests of one account arrive at the same time', async () => {
      const racer = '00000000-0000-4000-8000-0000000000a3';
      await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [racer]);
      // Each request on a connection of its own (as concurrent HTTP requests are), all at once.
      const sources = await Promise.all(Array.from({ length: 20 }, () => asRoleSource(API_ROLE)));
      try {
        const stores = sources.map((source) => new SparkStore(source));
        const all = <T>(create: (store: SparkStore, index: number) => Promise<T | undefined>) =>
          Promise.allSettled(Array.from({ length: 40 }, (_, index) => create(stores[index % stores.length], index)));
        const [sends, receives] = await Promise.all([
          all((one, index) => one.createSend(racer, { destination: `spark1race${index}`, amountSats: 1 }, 10)),
          all((one) => one.createReceive(racer, { method: 'sparkAddress', amountSats: null, description: null }, 10)),
        ]);
        for (const results of [sends, receives]) {
          expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
          expect(results.filter((result) => result.status === 'fulfilled' && result.value !== undefined)).toHaveLength(
            10,
          );
        }
        expect(
          await owner.query(
            `SELECT (SELECT count(*)::int FROM spark_send_request WHERE wallet_account_id = $1) AS sends,
                    (SELECT count(*)::int FROM spark_receive_request WHERE wallet_account_id = $1) AS receives`,
            [racer],
          ),
        ).toEqual([{ sends: 10, receives: 10 }]);
      } finally {
        await Promise.all(sources.map((source) => source.destroy()));
      }
    });
  });

  it('ends all but the most recently seen open session of an identity before it adds the unique index', async () => {
    // Back to before SparkIdentityProof; it need not be the last migration, the later ones return below as well.
    while ((await owner.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SparkIdentityProof%'`)).length > 0) {
      await owner.undoLastMigration();
    }
    expect(await owner.query(`SELECT to_regclass('spark_identity_challenge') AS t`)).toEqual([{ t: null }]);
    await owner.query(`DELETE FROM spark_session`);
    await owner.query(
      `INSERT INTO spark_session (wallet_account_id, identity_public_key, last_seen_at, ended_at) VALUES
         ($1, $3, now() - interval '1 minute', NULL),
         ($2, $3, now(), NULL)`,
      [ACCOUNT, OTHER, IDENTITY],
    );
    await owner.runMigrations();
    expect(
      await owner.query(
        `SELECT wallet_account_id AS account, ended_at IS NULL AS open FROM spark_session ORDER BY wallet_account_id`,
      ),
    ).toEqual([
      { account: ACCOUNT, open: false },
      { account: OTHER, open: true },
    ]);
  });

  it('migrates down and up again', async () => {
    while ((await owner.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SparkWallet%'`)).length > 0) {
      await owner.undoLastMigration();
    }
    for (const table of SPARK_TABLES) {
      expect(await owner.query(`SELECT to_regclass($1) AS t`, [table])).toEqual([{ t: null }]);
    }
    await owner.runMigrations();
    for (const table of SPARK_TABLES) {
      expect(await tryAs(owner, API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
    }
  });
});
