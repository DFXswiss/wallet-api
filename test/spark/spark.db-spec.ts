import { SPARK_SEND_CONFIRMATION_COLUMNS } from '../../src/migrations/1799440000000-SparkSendConfirmation';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { decodeSparkAddress } from '../../src/addresses/spark-address';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { SPARK_TABLES } from '../../src/migrations/1798200000000-SparkWallet';
import {
  SPARK_CLIENT_REQUEST_INDEX,
  SPARK_FIAT_CHECK,
  SPARK_RENEW_TRIGGER,
  SPARK_SEND_RENEW_API_INSERT,
  SPARK_SEND_RENEW_COLUMNS,
} from '../../src/migrations/1799380000000-SparkSendRenew';
import {
  SPARK_CONFIRM_CHECK,
  SPARK_SIGN_CONTEXT_API_UPDATE,
  SPARK_SIGN_CONTEXT_COLUMNS,
  SPARK_SIGN_CONTEXT_SYNC_UPDATE,
} from '../../src/migrations/1799390000000-SparkSendSignContext';
import {
  SPARK_ANSWER_TOO_LARGE_CODE,
  SPARK_CHANNELS,
  SendRow,
  SparkStore,
  isOpenIdentityConflict,
} from '../../src/spark/spark.store';
import { SPARK_SEND_LOOKUP_COLUMNS } from '../../src/migrations/1799410000000-SparkSendLookup';
import { OPEN_CRYPTO_PAY_ID_COLUMN } from '../../src/migrations/1799556360000-OpenCryptoPaySend';
import {
  SPARK_RECEIVE_FIAT_CHECK,
  SPARK_RECEIVE_FIAT_COLUMNS,
  SparkReceiveFiat1799420000000,
} from '../../src/migrations/1799420000000-SparkReceiveFiat';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { pollUntil, testEnded, throwIfEnded } from '../support/poll';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';
const IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const OTHER_IDENTITY = `03${'11'.repeat(32)}`;
/** The channel of the test's own marks, apart from every channel of the application. */
const MARK_CHANNEL = 'spark_db_spec_mark';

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

/** Creates a send without a request id or a fiat amount; answers its row, or undefined when it was refused. */
async function createSend(
  store: SparkStore,
  account: string,
  destination: string,
  amountSats: number | null,
  maxOpen: number,
): Promise<SendRow | undefined> {
  return (await store.createSend(account, { destination, amountSats, clientRequestId: null, fiat: null }, maxOpen))
    ?.row;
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
    listener.on('notification', (message) => {
      // A mark never enters the list the tests count. It is noted only in the entry of the wait that sent it, and only
      // while that wait is still open and its caller not ended; a late or foreign mark is dropped.
      if (message.channel === MARK_CHANNEL) {
        const wait = message.payload === undefined ? undefined : openMarks.get(message.payload);
        if (wait && !wait.signal.aborted) wait.arrived = true;
        return;
      }
      notifications.push({ channel: message.channel, payload: message.payload });
    });
    for (const channel of [...Object.values(SPARK_CHANNELS), MARK_CHANNEL]) {
      await listener.query(`LISTEN ${channel}`);
    }
  });

  // Jest does not stop a hook that timed out: `afterEach` and `afterAll` abort the signal of the hook's run before the
  // teardown, so its wait ends at its next step and never forgets the notifications of a later test.
  let hookRun: AbortController | undefined;
  // Each mark has a payload of its own and goes on a channel of its own, and each wait owns the entry of its own mark: a
  // mark whose statement was still running when its caller ended can arrive later, but it neither ends the wait of
  // another mark nor counts as a notification, and no wait ever writes the entry of another.
  let marks = 0;
  const openMarks = new Map<string, { signal: AbortSignal; arrived: boolean }>();

  afterAll(async () => {
    hookRun?.abort();
    await listener?.end();
    await api?.destroy();
    await sync?.destroy();
    await owner?.destroy();
  });

  beforeEach(() => {
    hookRun = new AbortController();
    return forgetNotifications(hookRun.signal);
  });

  afterEach(() => hookRun?.abort());

  /**
   * Forgets the notifications of every statement so far, also those still on their way: PostgreSQL delivers in the
   * order of the commits, so after the mark none of them can arrive. Ends without forgetting once `signal` is aborted:
   * an ended caller changes no shared state, neither before its first step nor after a step it resumes from.
   */
  async function forgetNotifications(signal: AbortSignal = testEnded()): Promise<void> {
    throwIfEnded(signal);
    marks += 1;
    const mark = `mark-${marks}`;
    const wait = { signal, arrived: false };
    openMarks.set(mark, wait);
    try {
      await owner.query('SELECT pg_notify($1, $2)', [MARK_CHANNEL, mark]);
      await pollUntil(() => {
        throwIfEnded(signal);
        return wait.arrived;
      }, 10);
      // Checked right before the clearing, with no step between them: an ended caller never clears the list.
      throwIfEnded(signal);
      notifications.length = 0;
    } finally {
      // Only the entry this wait set: the mark is unique, so no other wait's entry is ever removed.
      openMarks.delete(mark);
    }
  }

  /** The time of the database's clock. */
  async function databaseTime(): Promise<number> {
    const [{ now }] = await owner.query('SELECT clock_timestamp() AS "now"');
    return now.getTime();
  }

  /**
   * Waits until the notifications of the last statements have arrived. No deadline of its own, and it ends with the
   * test (test/support/poll.ts).
   */
  async function notified(count: number): Promise<{ channel: string; payload: string | undefined }[]> {
    await pollUntil(() => notifications.length >= count, 10);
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

    it('lets the endpoints insert the request id and the fiat amount of a send, and nothing more', async () => {
      const insert = (columns: string, values: string) =>
        `INSERT INTO spark_send_request (wallet_account_id, destination, ${columns}) VALUES ('${ACCOUNT}', 'x', ${values})`;
      const fiat = `'10.50', 'chf', 72000, now()`;
      const checks: [string, string, string, string][] = [
        [
          API_ROLE,
          insert('client_request_id', `'00000000-0000-4000-8000-0000000000c1'`),
          'ok',
          'the device names its request',
        ],
        [
          API_ROLE,
          insert('fiat_amount, fiat_currency, fiat_price, fiat_price_time', fiat),
          'ok',
          'the endpoints convert a fiat amount',
        ],
        [API_ROLE, insert('requested_at', 'now()'), 'denied', 'the database sets when a send was requested'],
        [
          API_ROLE,
          `UPDATE spark_send_request SET requested_at = now()`,
          'denied',
          'only a renewal restarts the timeout',
        ],
        [API_ROLE, `UPDATE spark_send_request SET client_request_id = NULL`, 'denied', 'a send keeps its request id'],
        ...['fiat_amount', 'fiat_currency', 'fiat_price', 'fiat_price_time'].map(
          (column) =>
            [
              API_ROLE,
              `UPDATE spark_send_request SET ${column} = NULL`,
              'denied',
              `a send keeps its ${column}: it is converted once`,
            ] as [string, string, string, string],
        ),
        ...SPARK_SEND_RENEW_COLUMNS.map(
          (column) =>
            [
              SYNC_ROLE,
              `UPDATE spark_send_request SET ${column} = NULL`,
              'denied',
              `the sync service never writes ${column}`,
            ] as [string, string, string, string],
        ),
        // The renewal itself needs no grant of its own: status and updated_at, which the endpoints may write already.
        [
          API_ROLE,
          `UPDATE spark_send_request SET status = 'requested', updated_at = now() WHERE status = 'prepared'`,
          'ok',
          'the device renews a prepared send',
        ],
      ];
      for (const [role, sql, expected, why] of checks) {
        const result = await tryAs(owner, role, sql);
        expect({
          role,
          why,
          result: result === 'ok' ? 'ok' : result.includes('permission denied') ? 'denied' : result,
        }).toEqual({ role, why, result: expected });
      }
      // The whole of what the endpoints may write to a send, column by column.
      const privileges: { privilege: string; columns: string[] }[] = await owner.query(
        `SELECT privilege_type AS privilege, array_agg(column_name::text ORDER BY column_name::text) AS columns
         FROM information_schema.column_privileges
         WHERE table_name = 'spark_send_request' AND grantee = $1 AND privilege_type <> 'SELECT'
         GROUP BY privilege_type ORDER BY privilege_type`,
        [API_ROLE],
      );
      expect(privileges).toEqual([
        {
          privilege: 'INSERT',
          columns: [
            'amount_sats',
            'destination',
            'wallet_account_id',
            ...SPARK_SEND_RENEW_API_INSERT,
            // The lookup of a send of a scanned link (migration SparkSendLookup, test/spark/spark-send-lookup.db-spec.ts).
            ...SPARK_SEND_LOOKUP_COLUMNS,
            // The swap through DFX a send pays (migration DfxSwap, test/spark/spark-send-lookup.db-spec.ts).
            'swap',
            // The OpenCryptoPay payment it pays (test/open-crypto-pay/open-crypto-pay.db-spec.ts).
            OPEN_CRYPTO_PAY_ID_COLUMN,
          ].sort(),
        },
        {
          privilege: 'UPDATE',
          columns: [
            'error_code',
            'signature',
            'signed_at',
            'status',
            'updated_at',
            ...SPARK_SIGN_CONTEXT_API_UPDATE,
            // The passkey confirmation of a send (migration 1799440000000-SparkSendConfirmation).
            ...SPARK_SEND_CONFIRMATION_COLUMNS,
          ].sort(),
        },
      ]);
      expect([...SPARK_SEND_RENEW_API_INSERT]).toEqual([
        'client_request_id',
        'fiat_amount',
        'fiat_currency',
        'fiat_price',
        'fiat_price_time',
      ]);
    });

    it('keeps the fiat columns of a send all set or all empty', async () => {
      const partial = await tryAs(
        owner,
        API_ROLE,
        `INSERT INTO spark_send_request (wallet_account_id, destination, fiat_amount) VALUES ('${ACCOUNT}', 'x', 1)`,
      );
      expect(partial).toContain(SPARK_FIAT_CHECK);
      for (const [column, value] of [
        ['fiat_amount', '0'],
        ['fiat_currency', `'gbp'`],
        ['fiat_price', '0'],
      ]) {
        const values = { fiat_amount: '1', fiat_currency: `'chf'`, fiat_price: '1', [column]: value };
        const result = await tryAs(
          owner,
          API_ROLE,
          `INSERT INTO spark_send_request (wallet_account_id, destination, fiat_amount, fiat_currency, fiat_price, fiat_price_time)
           VALUES ('${ACCOUNT}', 'x', ${values.fiat_amount}, ${values.fiat_currency}, ${values.fiat_price}, now())`,
        );
        expect(result).toContain('violates check constraint');
      }
    });

    it('lets the endpoints insert the fiat amount of a receive request, and nothing more (migration SparkReceiveFiat)', async () => {
      const insert = (method: string, amount: string, fiat: string) =>
        `INSERT INTO spark_receive_request (wallet_account_id, method, amount_sats, fiat_amount, fiat_currency, fiat_price, fiat_price_time)
         VALUES ('${ACCOUNT}', '${method}', ${amount}, ${fiat})`;
      const fiat = `'10.50', 'chf', 72000, now()`;
      const checks: [string, string, string, string][] = [
        [API_ROLE, insert('bolt11', '14584', fiat), 'ok', 'the endpoints convert a fiat amount of an invoice'],
        ...SPARK_RECEIVE_FIAT_COLUMNS.map(
          (column) =>
            [
              API_ROLE,
              `UPDATE spark_receive_request SET ${column} = NULL`,
              'denied',
              `a receive keeps its ${column}: it is converted once`,
            ] as [string, string, string, string],
        ),
        ...SPARK_RECEIVE_FIAT_COLUMNS.map(
          (column) =>
            [
              SYNC_ROLE,
              `UPDATE spark_receive_request SET ${column} = NULL`,
              'denied',
              `the sync service never writes ${column}`,
            ] as [string, string, string, string],
        ),
      ];
      for (const [role, sql, expected, why] of checks) {
        const result = await tryAs(owner, role, sql);
        expect({
          role,
          why,
          result: result === 'ok' ? 'ok' : result.includes('permission denied') ? 'denied' : result,
        }).toEqual({ role, why, result: expected });
      }
      const privileges: { privilege: string; columns: string[] }[] = await owner.query(
        `SELECT privilege_type AS privilege, array_agg(column_name::text ORDER BY column_name::text) AS columns
         FROM information_schema.column_privileges
         WHERE table_name = 'spark_receive_request' AND grantee = $1 AND privilege_type <> 'SELECT'
         GROUP BY privilege_type ORDER BY privilege_type`,
        [API_ROLE],
      );
      expect(privileges).toEqual([
        {
          privilege: 'INSERT',
          columns: ['amount_sats', 'description', 'method', 'wallet_account_id', ...SPARK_RECEIVE_FIAT_COLUMNS].sort(),
        },
      ]);
      expect([...SPARK_RECEIVE_FIAT_COLUMNS]).toEqual([
        'fiat_amount',
        'fiat_currency',
        'fiat_price',
        'fiat_price_time',
      ]);
    });

    it('keeps the fiat columns of a receive request all set or all empty, and only on an invoice with an amount', async () => {
      const partial = await tryAs(
        owner,
        API_ROLE,
        `INSERT INTO spark_receive_request (wallet_account_id, method, amount_sats, fiat_amount) VALUES ('${ACCOUNT}', 'bolt11', 1, 1)`,
      );
      expect(partial).toContain(SPARK_RECEIVE_FIAT_CHECK);
      for (const [method, amount] of [
        ['sparkAddress', '1'],
        ['bolt11', 'NULL'],
      ]) {
        const result = await tryAs(
          owner,
          API_ROLE,
          `INSERT INTO spark_receive_request (wallet_account_id, method, amount_sats, fiat_amount, fiat_currency, fiat_price, fiat_price_time)
           VALUES ('${ACCOUNT}', '${method}', ${amount}, 1, 'chf', 1, now())`,
        );
        expect({ method, amount, result }).toEqual({
          method,
          amount,
          result: expect.stringContaining(SPARK_RECEIVE_FIAT_CHECK),
        });
      }
      for (const [column, value] of [
        ['fiat_amount', '0'],
        ['fiat_currency', `'gbp'`],
        ['fiat_price', '0'],
      ]) {
        const values = { fiat_amount: '1', fiat_currency: `'chf'`, fiat_price: '1', [column]: value };
        const result = await tryAs(
          owner,
          API_ROLE,
          `INSERT INTO spark_receive_request (wallet_account_id, method, amount_sats, fiat_amount, fiat_currency, fiat_price, fiat_price_time)
           VALUES ('${ACCOUNT}', 'bolt11', 1, ${values.fiat_amount}, ${values.fiat_currency}, ${values.fiat_price}, now())`,
        );
        expect(result).toContain('violates check constraint');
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
      const before = await databaseTime();
      const { expiresAt } = await store.issueIdentityChallenge(ACCOUNT, 'session', IDENTITY, CHALLENGE, 120);
      const after = await databaseTime();
      expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 120_000);
      expect(expiresAt.getTime()).toBeLessThanOrEqual(after + 120_000);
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
      await forgetNotifications();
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

  describe('a send closed for the size of its signature', () => {
    it('ends failed with answer-too-large, as a refused sign request ends it; every other code ends it refused', async () => {
      const account = '00000000-0000-4000-8000-0000000000f6';
      await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
      const [tooLarge, declined, resembling, unprepared] = await owner.query(
        `INSERT INTO spark_send_request (wallet_account_id, destination, status, package, expires_at)
         VALUES ($1, 'sp1a', 'prepared', '{}', now() + interval '10 minutes'),
                ($1, 'sp1b', 'prepared', '{}', now() + interval '10 minutes'),
                ($1, 'sp1c', 'prepared', '{}', now() + interval '10 minutes'),
                ($1, 'sp1d', 'requested', NULL, NULL) RETURNING id`,
        [account],
      );
      expect(SPARK_ANSWER_TOO_LARGE_CODE).toBe('answer-too-large');
      expect(await store.refuseSend(account, tooLarge.id, 'answer-too-large')).toBe(true);
      expect(await store.send(account, tooLarge.id)).toMatchObject({ status: 'failed', errorCode: 'answer-too-large' });
      // It is closed: a second close, with whatever code, changes nothing.
      expect(await store.refuseSend(account, tooLarge.id, 'user-declined')).toBe(false);
      expect(await store.signSend(account, tooLarge.id, {})).toBe(false);
      expect(await store.send(account, tooLarge.id)).toMatchObject({ status: 'failed', errorCode: 'answer-too-large' });
      // Only that one code: any other, also one that resembles it, ends the send refused.
      expect(await store.refuseSend(account, declined.id, 'user-declined')).toBe(true);
      expect(await store.send(account, declined.id)).toMatchObject({ status: 'refused', errorCode: 'user-declined' });
      expect(await store.refuseSend(account, resembling.id, 'answer-too-large-x')).toBe(true);
      expect(await store.send(account, resembling.id)).toMatchObject({
        status: 'refused',
        errorCode: 'answer-too-large-x',
      });
      // As before, only a prepared send is closed, and only by its account.
      expect(await store.refuseSend(account, unprepared.id, 'answer-too-large')).toBe(false);
      expect(await store.refuseSend(OTHER, tooLarge.id, 'answer-too-large')).toBe(false);
      expect(await store.send(account, unprepared.id)).toMatchObject({ status: 'requested', errorCode: null });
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
      expect(rows[0]).toEqual({
        id: 'new',
        direction: 'send',
        method: 'spark',
        status: 'pending',
        amountSats: 2_100_000_000_000_000,
        feeSats: 3,
        paidAt: expect.any(Date),
        invoice: null,
        description: null,
        sendDestination: null,
      });
      expect(rows[1]).toMatchObject({ method: 'lightning', description: 'tea', invoice: null });
      expect((await store.payments(ACCOUNT, 1, 20)).map((row) => row.id)).toEqual(['old']);
    });

    it('lists Lightning and Spark payments only, and pages over those', async () => {
      await sync.query(`DELETE FROM spark_payment`);
      await sync.query(
        `INSERT INTO spark_payment (wallet_account_id, id, direction, method, status, amount_sats, fee_sats, paid_at, details)
         VALUES ($1, 'l1', 'receive', 'lightning', 'completed', 10, 0, now() - interval '5 minutes', '{"invoice":"lnbc1x"}'),
                ($1, 't1', 'receive', 'token', 'completed', 999, 0, now() - interval '4 minutes', '{}'),
                ($1, 'd1', 'receive', 'deposit', 'completed', 999, 0, now() - interval '3 minutes', '{}'),
                ($1, 'w1', 'send', 'withdraw', 'completed', 999, 0, now() - interval '2 minutes', '{}'),
                ($1, 'u1', 'send', 'unknown', 'failed', 999, 0, now() - interval '1 minute', '{}'),
                ($1, 's1', 'send', 'spark', 'failed', 20, 1, now(), '{}')`,
        [ACCOUNT],
      );
      expect((await store.payments(ACCOUNT, 0, 20)).map((row) => [row.id, row.method, row.invoice])).toEqual([
        ['s1', 'spark', null],
        ['l1', 'lightning', 'lnbc1x'],
      ]);
      // The offset counts listed payments: the second page starts at the Lightning payment, not at a token.
      expect((await store.payments(ACCOUNT, 1, 1)).map((row) => row.id)).toEqual(['l1']);
      expect(await store.payments(ACCOUNT, 2, 20)).toEqual([]);
    });

    it('names the destination of the send that made a payment: of this account only, the newest send', async () => {
      await sync.query(`DELETE FROM spark_payment`);
      await sync.query(
        `INSERT INTO spark_payment (wallet_account_id, id, direction, method, status, amount_sats, fee_sats, paid_at, details)
         VALUES ($1, 'sent', 'send', 'spark', 'completed', 20, 1, now(), '{}'),
                ($1, 'received', 'receive', 'spark', 'completed', 20, 0, now() - interval '1 minute', '{}')`,
        [ACCOUNT],
      );
      await owner.query(
        `INSERT INTO spark_send_request (wallet_account_id, destination, status, payment_id, created_at)
         VALUES ($1, 'spark1older', 'failed', 'sent', now() - interval '1 hour'),
                ($1, 'spark1newer', 'published', 'sent', now()),
                ($2, 'spark1foreign', 'published', 'sent', now() + interval '1 hour'),
                ($2, 'spark1foreign', 'published', 'received', now())`,
        [ACCOUNT, OTHER],
      );
      expect((await store.payments(ACCOUNT, 0, 20)).map((row) => [row.id, row.sendDestination])).toEqual([
        ['sent', 'spark1newer'],
        ['received', null],
      ]);
    });
  });

  describe('receive and send requests', () => {
    it('creates receive requests up to the open limit and notifies the sync service', async () => {
      const first = await store.createReceive(
        ACCOUNT,
        { method: 'bolt11', amountSats: 1000, description: 'tea', fiat: null },
        2,
      );
      expect(first).toMatchObject({ method: 'bolt11', amountSats: 1000, description: 'tea', status: 'requested' });
      const second = await store.createReceive(
        ACCOUNT,
        { method: 'sparkAddress', amountSats: null, description: null, fiat: null },
        2,
      );
      expect(second).toMatchObject({ amountSats: null, description: null });
      expect(
        await store.createReceive(ACCOUNT, { method: 'bolt11', amountSats: null, description: null, fiat: null }, 2),
      ).toBeUndefined();
      expect(
        await store.createReceive(OTHER, { method: 'bolt11', amountSats: null, description: null, fiat: null }, 2),
      ).toBeDefined();

      // A request the sync service has answered no longer counts as open.
      await sync.query(`UPDATE spark_receive_request SET status = 'ready', payment_request = 'lnbc1' WHERE id = $1`, [
        first?.id,
      ]);
      expect(
        await store.createReceive(ACCOUNT, { method: 'bolt11', amountSats: null, description: null, fiat: null }, 2),
      ).toBeDefined();
      expect(await store.receive(ACCOUNT, first?.id as string)).toMatchObject({
        status: 'ready',
        paymentRequest: 'lnbc1',
      });
      expect(await store.receive(OTHER, first?.id as string)).toBeUndefined();

      const received = await notified(4);
      expect(received.filter((entry) => entry.channel === SPARK_CHANNELS.receive)).toHaveLength(4);
    });

    it('stores and answers the fiat amount of a receive request, and none for one in sats', async () => {
      const priceTime = new Date('2026-12-17T10:00:00.000Z');
      const fiat = { amount: '10.5', currency: 'eur', price: 70123.45, priceTime };
      const created = await store.createReceive(
        ACCOUNT,
        { method: 'bolt11', amountSats: 14974, description: null, fiat },
        100,
      );
      const stored = { amount: '10.50', currency: 'eur', price: 70123.45, priceTime };
      expect(created).toMatchObject({ amountSats: 14974, fiat: stored });
      expect(await store.receive(ACCOUNT, created?.id as string)).toMatchObject({ amountSats: 14974, fiat: stored });
      const plain = await store.createReceive(
        ACCOUNT,
        { method: 'bolt11', amountSats: 1000, description: null, fiat: null },
        100,
      );
      expect(plain?.fiat).toBeNull();
      expect((await store.receive(ACCOUNT, plain?.id as string))?.fiat).toBeNull();
    });

    it('migrates the fiat columns of a receive request down and up again', async () => {
      const runner = owner.createQueryRunner();
      const columns = async () =>
        (
          await owner.query(
            `SELECT column_name FROM information_schema.columns
             WHERE table_name = 'spark_receive_request' AND column_name LIKE 'fiat%' ORDER BY column_name`,
          )
        ).map((row: { column_name: string }) => row.column_name);
      try {
        await new SparkReceiveFiat1799420000000().down(runner);
        expect(await columns()).toEqual([]);
        await new SparkReceiveFiat1799420000000().up(runner);
        expect(await columns()).toEqual([...SPARK_RECEIVE_FIAT_COLUMNS]);
      } finally {
        await runner.release();
      }
    });

    it('answers the payment of the invoice of a receive request once the sync service has stored it', async () => {
      const INVOICE = 'lnbc1paidinvoice';
      const created = await store.createReceive(
        OTHER,
        { method: 'bolt11', amountSats: 1000, description: null, fiat: null },
        100,
      );
      expect(created).toMatchObject({ paidAt: null, paymentId: null });
      const id = created?.id as string;
      const payment = (paymentId: string, values: string) =>
        sync.query(
          `INSERT INTO spark_payment (wallet_account_id, id, direction, method, status, amount_sats, paid_at, details)
           VALUES ($1, '${paymentId}', ${values})`,
          [OTHER],
        );
      const lightning = (invoice: string) => `'{"type":"lightning","invoice":"${invoice}"}'`;
      const at = `'2026-12-11T12:00:00Z'`;
      // A payment of the invoice before the request has it does not count: the request has no invoice yet.
      await payment('early', `'receive', 'lightning', 'completed', 1000, ${at}, ${lightning(INVOICE)}`);
      expect(await store.receive(OTHER, id)).toMatchObject({ paymentRequest: null, paidAt: null, paymentId: null });
      await sync.query(`DELETE FROM spark_payment WHERE id = 'early'`);
      await sync.query(`UPDATE spark_receive_request SET status = 'ready', payment_request = $2 WHERE id = $1`, [
        id,
        INVOICE,
      ]);
      const unpaid = { paymentRequest: INVOICE, paidAt: null, paymentId: null };
      expect(await store.receive(OTHER, id)).toMatchObject(unpaid);
      // What is no payment of this invoice to this account: a send, another invoice, a pending or failed payment,
      // a payment without an invoice, and a payment of another account.
      await payment('sent', `'send', 'lightning', 'completed', 1000, ${at}, ${lightning(INVOICE)}`);
      await payment('other', `'receive', 'lightning', 'completed', 1000, ${at}, ${lightning('lnbc1other')}`);
      await payment('pending', `'receive', 'lightning', 'pending', 1000, ${at}, ${lightning(INVOICE)}`);
      await payment('failed', `'receive', 'lightning', 'failed', 1000, ${at}, ${lightning(INVOICE)}`);
      await payment('spark', `'receive', 'spark', 'completed', 1000, ${at}, '{"type":"spark"}'`);
      await sync.query(
        `INSERT INTO spark_payment (wallet_account_id, id, direction, method, status, amount_sats, paid_at, details)
         VALUES ($1, 'theirs', 'receive', 'lightning', 'completed', 1000, ${at}, ${lightning(INVOICE)})`,
        [ACCOUNT],
      );
      expect(await store.receive(OTHER, id)).toMatchObject(unpaid);
      // The pending payment completes: paid, with its time and its id. The invoice is compared without letter case.
      await sync.query(
        `UPDATE spark_payment SET status = 'completed', details = ${lightning(INVOICE.toUpperCase())}
        WHERE wallet_account_id = $1 AND id = 'pending'`,
        [OTHER],
      );
      expect(await store.receive(OTHER, id)).toMatchObject({
        id,
        status: 'ready',
        paymentRequest: INVOICE,
        paidAt: new Date('2026-12-11T12:00:00.000Z'),
        paymentId: 'pending',
      });
      // A second payment of the same invoice does not change the answer: the earliest one counts.
      await payment(
        'later',
        `'receive', 'lightning', 'completed', 1000, '2026-12-11T13:00:00Z', ${lightning(INVOICE)}`,
      );
      expect((await store.receive(OTHER, id))?.paymentId).toBe('pending');
      expect(await store.receive(ACCOUNT, id)).toBeUndefined();
      // A Spark address is not paid once: a request for one never answers a payment.
      const address = await store.createReceive(
        OTHER,
        { method: 'sparkAddress', amountSats: null, description: null, fiat: null },
        100,
      );
      await sync.query(`UPDATE spark_receive_request SET status = 'ready', payment_request = $2 WHERE id = $1`, [
        address?.id,
        INVOICE,
      ]);
      expect(await store.receive(OTHER, address?.id as string)).toMatchObject({ paidAt: null, paymentId: null });
      await sync.query(`DELETE FROM spark_payment WHERE wallet_account_id = $1`, [OTHER]);
      await sync.query(`DELETE FROM spark_payment WHERE id = 'theirs'`);
    });

    it('reads the current prices of bitcoin the sync service keeps', async () => {
      await sync.query(`DELETE FROM price_quote`);
      expect(await store.priceQuotes()).toEqual([]);
      const sourceTime = new Date('2026-12-11T12:00:00.000Z');
      const syncedAt = new Date('2026-12-11T12:00:05.000Z');
      await sync.query(
        `INSERT INTO price_quote (asset, currency, price, source_time, synced_at) VALUES
           ('btc', 'usd', 90233.5, $1, $2), ('btc', 'chf', 72514.31, $1, $2), ('eth', 'chf', 3000, $1, $2)`,
        [sourceTime, syncedAt],
      );
      expect(await store.priceQuotes()).toEqual([
        { currency: 'chf', price: 72514.31, sourceTime, syncedAt },
        { currency: 'usd', price: 90233.5, sourceTime, syncedAt },
      ]);
      expect(await tryAs(owner, API_ROLE, `UPDATE price_quote SET price = 1`)).toContain('permission denied');
      await sync.query(`DELETE FROM price_quote`);
    });

    it('creates send requests up to the open limit and stores the signature of a prepared package once', async () => {
      const send = (await createSend(store, ACCOUNT, 'spark1x', 1000, 2)) as SendRow;
      expect(send).toMatchObject({
        destination: 'spark1x',
        amountSats: 1000,
        status: 'requested',
        package: null,
      });
      // One unsettled send per invoice: a second one to the same invoice is refused, also below the open limit.
      const unprepared = (await createSend(store, ACCOUNT, 'lnbc1', null, 3)) as SendRow;
      expect(await createSend(store, ACCOUNT, 'lnbc1', null, 3)).toBeUndefined();
      expect(await store.unsettledSendTo(ACCOUNT, 'lnbc1')).toBe(unprepared.id);
      expect(await store.unsettledSendTo(OTHER, 'lnbc1')).toBeUndefined();
      expect(await createSend(store, OTHER, 'lnbc1', null, 3)).toBeDefined();
      // A Spark address may have several open sends.
      expect(await createSend(store, ACCOUNT, 'spark1x', 5, 3)).toBeDefined();
      expect(await createSend(store, ACCOUNT, 'x', null, 3)).toBeUndefined();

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
      expect(await createSend(store, ACCOUNT, 'x', null, 3)).toBeUndefined();
      expect(await store.refuseSend(ACCOUNT, send.id, 'user-declined')).toBe(false);
      expect(await store.refuseSend(OTHER, unprepared.id, 'user-declined')).toBe(false);
      expect(await store.refuseSend(ACCOUNT, unprepared.id, 'user-declined')).toBe(true);
      expect(await store.send(ACCOUNT, unprepared.id)).toMatchObject({ status: 'refused', errorCode: 'user-declined' });
      // A refused send no longer counts as open, nor against its invoice.
      expect(await store.unsettledSendTo(ACCOUNT, 'lnbc1')).toBeUndefined();
      expect(await createSend(store, ACCOUNT, 'lnbc1', null, 3)).toBeDefined();

      // Five sends created, one signed and one refused.
      await notified(7);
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
          createSend(store, OTHER, 'lnbc1race', null, 10),
          createSend(new SparkStore(second), OTHER, 'lnbc1race', null, 10),
        ]);
        expect(results.filter((row) => row !== undefined)).toHaveLength(1);
        expect(
          await owner.query(`SELECT count(*)::int AS n FROM spark_send_request WHERE destination = 'lnbc1race'`),
        ).toEqual([{ n: 1 }]);
      } finally {
        await second.destroy();
      }
    });

    describe('request ids, fiat amounts and renewals', () => {
      const REQUEST = '00000000-0000-4000-8000-0000000000c9';
      const PRICE_TIME = new Date('2026-12-01T12:00:00.000Z');
      let account: string;
      let accounts = 0;

      /** A fresh account for each test, so the open cap and the invoices of the tests above do not count. */
      beforeEach(async () => {
        accounts += 1;
        account = `00000000-0000-4000-8000-0000000b${String(accounts).padStart(4, '0')}`;
        await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
      });

      /** What the sync service writes when it has built the package. */
      async function prepare(id: string, expires = `now() + interval '1 hour'`): Promise<void> {
        await sync.query(
          `UPDATE spark_send_request SET status = 'prepared', package = '{"type":"transfer"}', amount_sat = 1000,
             fee_sat = 3, target = '{"type":"lightning"}', payment_id = 'transfer-1', prepared_at = now(),
             expires_at = ${expires}, updated_at = now() WHERE id = $1`,
          [id],
        );
      }

      async function status(id: string): Promise<string> {
        const [row] = await owner.query(`SELECT status FROM spark_send_request WHERE id = $1`, [id]);
        return row.status;
      }

      it('stores the request id and the fiat amount with its price, and answers the send of an id used before', async () => {
        const fiat = { amount: '10.5', currency: 'chf', price: 72514.31, priceTime: PRICE_TIME };
        const first = await store.createSend(
          account,
          { destination: 'spark1x', amountSats: 14_480, clientRequestId: REQUEST, fiat },
          10,
        );
        expect(first).toMatchObject({
          created: true,
          row: {
            destination: 'spark1x',
            amountSats: 14_480,
            clientRequestId: REQUEST,
            // numeric(12, 2): the amount as the database keeps it.
            fiat: { amount: '10.50', currency: 'chf', price: 72514.31, priceTime: PRICE_TIME },
            status: 'requested',
          },
        });
        const id = first?.row.id as string;
        // The same id again answers the stored send, whatever the request says now, and stores nothing.
        const again = await store.createSend(
          account,
          { destination: 'spark1y', amountSats: 1, clientRequestId: REQUEST, fiat: null },
          10,
        );
        expect(again).toEqual({ created: false, row: first?.row });
        // Also at the open cap, and after the send has ended.
        await sync.query(`UPDATE spark_send_request SET status = 'failed', error_code = 'x' WHERE id = $1`, [id]);
        expect(
          await store.createSend(
            account,
            { destination: 'spark1x', amountSats: 14_480, clientRequestId: REQUEST, fiat },
            0,
          ),
        ).toMatchObject({ created: false, row: { id, status: 'failed' } });
        expect(await store.sendByClientRequest(account, REQUEST)).toMatchObject({ id, clientRequestId: REQUEST });
        expect(await store.send(account, id)).toMatchObject({ clientRequestId: REQUEST, fiat: { amount: '10.50' } });
        expect(await store.sendByClientRequest(OTHER, REQUEST)).toBeUndefined();
        expect(await store.sendByClientRequest(account, '00000000-0000-4000-8000-0000000000c8')).toBeUndefined();
        expect(
          await owner.query(`SELECT count(*)::int AS n FROM spark_send_request WHERE wallet_account_id = $1`, [
            account,
          ]),
        ).toEqual([{ n: 1 }]);

        // Another account may use the same id: it is unique per account.
        expect(
          await store.createSend(
            OTHER,
            { destination: 'spark1x', amountSats: 1, clientRequestId: REQUEST, fiat: null },
            100,
          ),
        ).toMatchObject({ created: true, row: { clientRequestId: REQUEST, fiat: null } });
        // A send without an id is never taken for another one without an id.
        const plain = await createSend(store, account, 'spark1x', 1, 10);
        expect(plain).toMatchObject({ clientRequestId: null, fiat: null });
        expect((await createSend(store, account, 'spark1x', 1, 10))?.id).not.toBe(plain?.id);
        // The index, not only the lookup, keeps an id unique per account.
        const duplicate = await tryAs(
          owner,
          API_ROLE,
          `INSERT INTO spark_send_request (wallet_account_id, destination, client_request_id) VALUES ($1, 'x', $2)`,
          [account, REQUEST],
        );
        expect(duplicate).toContain(SPARK_CLIENT_REQUEST_INDEX);
      });

      it('stores only one send for two requests with one id that arrive at the same time', async () => {
        const second = await asRoleSource(API_ROLE);
        try {
          const request = { destination: 'spark1race', amountSats: 7, clientRequestId: REQUEST, fiat: null };
          const results = await Promise.all([
            store.createSend(account, request, 10),
            new SparkStore(second).createSend(account, request, 10),
          ]);
          expect(results.map((result) => result?.created).sort()).toEqual([false, true]);
          expect(results[0]?.row.id).toBe(results[1]?.row.id);
          expect(
            await owner.query(`SELECT count(*)::int AS n FROM spark_send_request WHERE wallet_account_id = $1`, [
              account,
            ]),
          ).toEqual([{ n: 1 }]);
        } finally {
          await second.destroy();
        }
      });

      it('reads the current price the sync service keeps, per currency', async () => {
        await sync.query(`DELETE FROM price_quote`);
        expect(await store.quote('chf')).toBeUndefined();
        await sync.query(
          `INSERT INTO price_quote (asset, currency, price, source_time, synced_at) VALUES
             ('btc', 'chf', 72514.31, $1, $2), ('btc', 'eur', 77810.2, $1, $2), ('eth', 'usd', 3000, $1, $2)`,
          [PRICE_TIME, new Date(PRICE_TIME.getTime() + 5000)],
        );
        expect(await store.quote('chf')).toEqual({
          price: 72514.31,
          sourceTime: PRICE_TIME,
          syncedAt: new Date(PRICE_TIME.getTime() + 5000),
          simulated: false,
        });
        await sync.query(`UPDATE price_quote SET simulated = true WHERE asset = 'btc' AND currency = 'eur'`);
        expect(await store.quote('eur')).toMatchObject({ price: 77810.2, simulated: true });
        // Only the price of bitcoin converts a send.
        expect(await store.quote('usd')).toBeUndefined();
        expect(await tryAs(owner, API_ROLE, `UPDATE price_quote SET price = 1`)).toContain('permission denied');
      });

      it('renews a prepared send: requested again, without the old package, with the request timeout restarted', async () => {
        const send = (await createSend(store, account, 'spark1x', 1000, 10)) as SendRow;
        await owner.query(
          `UPDATE spark_send_request SET created_at = now() - interval '1 day', requested_at = now() - interval '1 day'
           WHERE id = $1`,
          [send.id],
        );
        // Not prepared yet: nothing to renew.
        expect(await store.renewSend(account, send.id, 10)).toBe(false);
        await prepare(send.id);
        expect(await store.send(account, send.id)).toMatchObject({ status: 'prepared', paymentId: 'transfer-1' });
        await forgetNotifications();
        const [{ preparedUpdate }] = await owner.query(
          'SELECT updated_at::text AS "preparedUpdate" FROM spark_send_request WHERE id = $1',
          [send.id],
        );
        expect(await store.renewSend(OTHER, send.id, 10)).toBe(false);
        expect(await store.renewSend(account, send.id, 10)).toBe(true);
        expect(await store.send(account, send.id)).toMatchObject({
          id: send.id,
          destination: 'spark1x',
          amountSats: 1000,
          status: 'requested',
          package: null,
          amountSat: null,
          feeSat: null,
          target: null,
          paymentId: null,
          errorCode: null,
          preparedAt: null,
          signedAt: null,
          expiresAt: null,
        });
        // The renewal's own statement wrote updated_at, and its trigger requested_at from the same transaction clock: the
        // timeout restarted exactly at the renewal, however long the work took.
        expect(
          await owner.query(
            `SELECT updated_at > $2::timestamptz AS renewed, requested_at = updated_at AS restarted,
                    created_at < now() - interval '23 hours' AS kept, signature IS NULL AS unsigned
             FROM spark_send_request WHERE id = $1`,
            [send.id, preparedUpdate],
          ),
        ).toEqual([{ renewed: true, restarted: true, kept: true, unsigned: true }]);
        expect((await notified(1)).filter((entry) => entry.channel === SPARK_CHANNELS.send)).toEqual([
          { channel: SPARK_CHANNELS.send, payload: send.id },
        ]);
        // Requested already: a second renewal changes nothing.
        expect(await store.renewSend(account, send.id, 10)).toBe(false);
        // The sync service prepares it again, and only then can the device sign.
        expect(await store.signSend(account, send.id, { signed: 1 })).toBe(false);
        await prepare(send.id);
        expect(await store.signSend(account, send.id, { signed: 1 })).toBe(true);
      });

      it('answers the status and the version of a send of the account, which every write changes', async () => {
        const send = (await createSend(store, account, 'spark1x', 1000, 10)) as SendRow;
        const requested = await store.sendVersion(account, send.id);
        expect(requested).toEqual({ status: 'requested', version: expect.stringMatching(/^[0-9]+$/) });
        expect(await store.sendVersion(OTHER, send.id)).toBeUndefined();
        expect(await store.sendVersion(account, '00000000-0000-4000-8000-00000000dead')).toBeUndefined();
        await prepare(send.id);
        const prepared = (await store.sendVersion(account, send.id)) as { status: string; version: string };
        expect(prepared.status).toBe('prepared');
        expect(prepared.version).not.toBe(requested?.version);
        // A write under the same status one microsecond later, which a JavaScript date would not tell apart.
        await owner.query(
          `UPDATE spark_send_request SET updated_at = updated_at + interval '1 microsecond' WHERE id = $1`,
          [send.id],
        );
        expect(await store.sendVersion(account, send.id)).toEqual({
          status: 'prepared',
          version: String(BigInt(prepared.version) + 1n),
        });
      });

      it('answers the status and the version of many sends in one read, each only with its own account', async () => {
        const first = (await createSend(store, account, 'spark1x', 1000, 10)) as SendRow;
        const second = (await createSend(store, account, 'spark1y', 1000, 10)) as SendRow;
        await prepare(second.id);
        const versions = await store.sendVersions([
          { accountId: account, id: first.id },
          { accountId: account, id: second.id },
          // The same send twice (two waits of it), another account's view of it, and an unknown id.
          { accountId: account, id: second.id },
          { accountId: OTHER, id: first.id },
          { accountId: account, id: '00000000-0000-4000-8000-00000000dead' },
        ]);
        expect(versions).toEqual(
          new Map([
            [first.id, await store.sendVersion(account, first.id)],
            [second.id, await store.sendVersion(account, second.id)],
          ]),
        );
        expect(await store.sendVersions([])).toEqual(new Map());
        // A send named only with another account is not answered.
        expect(await store.sendVersions([{ accountId: OTHER, id: second.id }])).toEqual(new Map());
      });

      it('confirms a prepared send with the passkey once, signs only its confirmed package, and a renewal clears it', async () => {
        const send = (await createSend(store, account, 'spark1x', 1000, 10)) as SendRow;
        await prepare(send.id);
        const target = { amountSat: 1000, feeSat: 3, swapSats: null };
        const used: unknown[][] = [];
        const use = async (tx: { query(sql: string, parameters?: unknown[]): Promise<unknown> }) => {
          used.push([await tx.query('SELECT 1 AS "inTransaction"')]);
        };
        // Without a confirmation, a signature that needs one is not stored.
        expect(await store.signSend(account, send.id, { signed: 1 }, true)).toBe(false);
        // Bound to another fee, to another account or to a swap: the use is rolled back, nothing is confirmed.
        for (const [who, bound] of [
          [account, { ...target, feeSat: 4 }],
          [OTHER, target],
          [account, { ...target, swapSats: 16 }],
        ] as const) {
          await expect(store.confirmSendWith(who, send.id, bound, use)).rejects.toMatchObject({
            response: { code: 'TransactionConfirmationInvalid' },
          });
        }
        await forgetNotifications();
        await store.confirmSendWith(account, send.id, target, use);
        expect(await store.send(account, send.id)).toMatchObject({
          passkeyConfirmation: { amountSat: 1000, feeSat: 3 },
          confirmedAt: null,
        });
        expect(used).toHaveLength(4);
        expect((await notified(1)).filter((entry) => entry.channel === SPARK_CHANNELS.send)).toEqual([
          { channel: SPARK_CHANNELS.send, payload: send.id },
        ]);
        // Once: a second confirmation of the same send changes nothing.
        await expect(store.confirmSendWith(account, send.id, target, use)).rejects.toMatchObject({
          response: { code: 'TransactionConfirmationInvalid' },
        });
        // A renewal clears the confirmation; the package prepared anew is not signed under the old one.
        expect(await store.renewSend(account, send.id, 10)).toBe(true);
        expect(await store.send(account, send.id)).toMatchObject({ passkeyConfirmation: null });
        await prepare(send.id);
        expect(await store.signSend(account, send.id, { signed: 1 }, true)).toBe(false);
        await store.confirmSendWith(account, send.id, target, use);
        expect(await store.signSend(account, send.id, { signed: 1 }, true)).toBe(true);
      });

      it('confirms a send that waits for its leaf swap for the swap in the same statement', async () => {
        const send = (await createSend(store, account, 'spark1x', 1000, 10)) as SendRow;
        await sync.query(
          `UPDATE spark_send_request SET status = 'prepared', amount_sat = 1000, fee_sat = 3, swap_sats = 16,
             prepared_at = now(), expires_at = now() + interval '1 hour', updated_at = now() WHERE id = $1`,
          [send.id],
        );
        await store.confirmSendWith(
          account,
          send.id,
          { amountSat: 1000, feeSat: 3, swapSats: 16 },
          async () => undefined,
        );
        const row = (await store.send(account, send.id)) as SendRow;
        expect(row.confirmedAt).toBeInstanceOf(Date);
        expect(row.passkeyConfirmation).toMatchObject({ amountSat: 1000, feeSat: 3 });
      });

      // Open question 5: a package that ran out must not keep its invoice from the user for ever.
      it('lets the user on when the package of an invoice ran out: the invoice stays held, and the send is renewed', async () => {
        const send = (await createSend(store, account, 'lnbc1held', null, 10)) as SendRow;
        await prepare(send.id, `now() - interval '1 second'`);
        // The package can no longer be signed, and the sync service has not set the send `expired` yet.
        expect(await store.signSend(account, send.id, {})).toBe(false);
        expect(await status(send.id)).toBe('prepared');
        // A second send to the invoice is refused, and names the send that holds it.
        expect(await createSend(store, account, 'lnbc1held', null, 10)).toBeUndefined();
        expect(await store.unsettledSendTo(account, 'lnbc1held')).toBe(send.id);
        // Renewing that send is the way on: no second row, the same invoice, a new package to come.
        expect(await store.renewSend(account, send.id, 10)).toBe(true);
        expect(await store.send(account, send.id)).toMatchObject({ status: 'requested', package: null });
        expect(await store.unsettledSendTo(account, 'lnbc1held')).toBe(send.id);
        expect(
          await owner.query(`SELECT count(*)::int AS n FROM spark_send_request WHERE wallet_account_id = $1`, [
            account,
          ]),
        ).toEqual([{ n: 1 }]);
      });

      it('renews a send the sync service set expired, unless its invoice or the open cap is taken by now', async () => {
        const expire = (id: string) =>
          sync.query(`UPDATE spark_send_request SET status = 'expired', updated_at = now() WHERE id = $1`, [id]);
        const send = (await createSend(store, account, 'lnbc1again', null, 10)) as SendRow;
        await prepare(send.id, `now() - interval '1 second'`);
        await expire(send.id);
        // An expired send no longer holds its invoice: a second send to it is stored.
        const second = (await createSend(store, account, 'lnbc1again', null, 10)) as SendRow;
        expect(second.id).not.toBe(send.id);
        // The first one cannot come back while the second holds the invoice.
        expect(await store.renewSend(account, send.id, 10)).toBe(false);
        expect(await status(send.id)).toBe('expired');
        expect(await store.unsettledSendTo(account, 'lnbc1again')).toBe(second.id);
        // Once the second has ended, it can; then it holds the invoice again.
        await prepare(second.id);
        expect(await store.refuseSend(account, second.id, 'user-declined')).toBe(true);
        // At the open cap an expired send stays closed (a prepared one is open already and is renewed all the same).
        const other = (await createSend(store, account, 'spark1x', 1, 10)) as SendRow;
        expect(await store.renewSend(account, send.id, 1)).toBe(false);
        await prepare(other.id);
        expect(await store.renewSend(account, other.id, 1)).toBe(true);
        expect(await store.renewSend(account, send.id, 2)).toBe(true);
        expect(await store.send(account, send.id)).toMatchObject({
          status: 'requested',
          package: null,
          expiresAt: null,
        });
        expect(await store.unsettledSendTo(account, 'lnbc1again')).toBe(send.id);
        expect(await createSend(store, account, 'lnbc1again', null, 10)).toBeUndefined();
        // A send to a Spark address shares no invoice: its expired send is renewed next to another open one.
        const address = (await createSend(store, account, 'spark1x', 1, 10)) as SendRow;
        await prepare(address.id, `now() - interval '1 second'`);
        await expire(address.id);
        expect(await store.renewSend(account, address.id, 10)).toBe(true);
      });

      it('lists the sends that are not final and those that ended within the window, newest first, bounded', async () => {
        const limits = { unfinished: 50, final: 20, finalSeconds: 86_400 };
        const insert = async (status: string, created: string, updated: string, request: string | null = null) =>
          (
            await owner.query(
              `INSERT INTO spark_send_request (wallet_account_id, destination, amount_sats, status, client_request_id,
                 created_at, updated_at)
               VALUES ($1, 'spark1x', 5, $2, $3, now() - $4::interval, now() - $5::interval) RETURNING id`,
              [account, status, request, created, updated],
            )
          )[0].id as string;
        expect(await store.listSends(account, false, limits)).toEqual([]);
        const requested = await insert('requested', '1 minute', '1 minute', REQUEST);
        const prepared = await insert('prepared', '2 minutes', '2 minutes');
        const signed = await insert('signed', '3 minutes', '3 minutes');
        const publishing = await insert('publishing', '4 minutes', '4 minutes');
        // Not final however old: its outcome is still open.
        const unknown = await insert('unknown', '3 days', '2 days');
        // Final: listed while they ended within the window, by when they ended, not by when they were made.
        const published = await insert('published', '2 days', '5 minutes');
        const failed = await insert('failed', '6 minutes', '6 minutes');
        const refused = await insert('refused', '7 minutes', '7 minutes');
        const expired = await insert('expired', '8 minutes', '8 minutes');
        const longAgo = await insert('published', '2 days', '25 hours');
        await insert('requested', '1 minute', '1 minute').then((id) =>
          owner.query(`UPDATE spark_send_request SET wallet_account_id = $1 WHERE id = $2`, [OTHER, id]),
        );

        const all = await store.listSends(account, false, limits);
        expect(all.map((send) => send.id)).toEqual([
          requested,
          prepared,
          signed,
          publishing,
          failed,
          refused,
          expired,
          published,
          unknown,
        ]);
        expect(all[0]).toMatchObject({ id: requested, status: 'requested', clientRequestId: REQUEST, amountSats: 5 });
        expect(all.map((send) => send.id)).not.toContain(longAgo);
        // Each row is the one the single read answers.
        expect(all[7]).toEqual(await store.send(account, published));

        expect((await store.listSends(account, true, limits)).map((send) => send.id)).toEqual([
          requested,
          prepared,
          signed,
          publishing,
          unknown,
        ]);
        // The window and both bounds: the final sends that ended last, the newest of those that are not final.
        expect(
          (await store.listSends(account, false, { ...limits, finalSeconds: 390 })).map((send) => send.id),
        ).toEqual([requested, prepared, signed, publishing, failed, published, unknown]);
        expect((await store.listSends(account, false, { ...limits, final: 2 })).map((send) => send.id)).toEqual([
          requested,
          prepared,
          signed,
          publishing,
          failed,
          published,
          unknown,
        ]);
        expect(
          (await store.listSends(account, false, { ...limits, unfinished: 2, final: 0 })).map((send) => send.id),
        ).toEqual([requested, prepared]);
        expect(await store.listSends(OTHER, true, { ...limits, unfinished: 0 })).toEqual([]);
      });

      it('never renews a send the device signed or that has ended: it is published at most once', async () => {
        const closed: [string, string][] = [
          ['signed', `status = 'signed', signature = '{}', signed_at = now()`],
          ['publishing', `status = 'publishing', signature = '{}', signed_at = now()`],
          ['published', `status = 'published', signature = '{}', signed_at = now(), published_at = now()`],
          ['unknown', `status = 'unknown', signature = '{}', signed_at = now()`],
          ['failed', `status = 'failed', error_code = 'x'`],
          ['refused', `status = 'refused', error_code = 'user-declined'`],
          // Signed, but not claimed for its publish in time: the sync service set it expired.
          ['expired', `status = 'expired', signature = '{}', signed_at = now()`],
        ];
        for (const [name, set] of closed) {
          const send = (await createSend(store, account, 'spark1x', 1000, 100)) as SendRow;
          await prepare(send.id);
          await owner.query(`UPDATE spark_send_request SET ${set} WHERE id = $1`, [send.id]);
          expect({ name, renewed: await store.renewSend(account, send.id, 100) }).toEqual({ name, renewed: false });
          expect(await status(send.id)).toBe(name);
          expect(await store.send(account, send.id)).toMatchObject({ package: { type: 'transfer' } });
          // The database refuses the way back to `requested` for every role, also the owner of the tables.
          const forced = await tryAs(
            owner,
            SYNC_ROLE,
            `UPDATE spark_send_request SET status = 'requested' WHERE id = $1`,
            [send.id],
          );
          expect(forced).toContain('only a prepared or expired send without a signature is renewed');
          await expect(
            owner.query(`UPDATE spark_send_request SET status = 'requested' WHERE id = $1`, [send.id]),
          ).rejects.toThrow('only a prepared or expired send without a signature is renewed');
          expect(await status(send.id)).toBe(name);
        }
        // A signature without its time counts as a signature as well.
        const odd = (await createSend(store, account, 'spark1x', 1000, 100)) as SendRow;
        await prepare(odd.id);
        await owner.query(`UPDATE spark_send_request SET signature = '{}' WHERE id = $1`, [odd.id]);
        expect(await store.renewSend(account, odd.id, 100)).toBe(false);
        expect(await status(odd.id)).toBe('prepared');
        await expect(
          owner.query(`UPDATE spark_send_request SET status = 'requested' WHERE id = $1`, [odd.id]),
        ).rejects.toThrow('only a prepared or expired send without a signature is renewed');
      });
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
          all((one, index) => createSend(one, racer, `spark1race${index}`, 1, 10)),
          all((one) =>
            one.createReceive(racer, { method: 'sparkAddress', amountSats: null, description: null, fiat: null }, 10),
          ),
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

  describe('the sign context and the confirmation of a send (migration SparkSendSignContext)', () => {
    /** A prepared, unexpired send of ACCOUNT with `values` (`<columns> = <values>`). */
    const insert = async (values: string) => {
      const [columns, to] = values.split('=');
      const rows = await owner.query(
        `INSERT INTO spark_send_request (wallet_account_id, destination, status, expires_at, ${columns})
         VALUES ($1, 'spark1swap', 'prepared', now() + interval '1 minute', ${to}) RETURNING id`,
        [ACCOUNT],
      );
      return rows[0].id as string;
    };
    const row = async (id: string) =>
      (
        await owner.query(
          `SELECT status, package, sign_context, swap_sats, confirmed_at, swap_started_at FROM spark_send_request
           WHERE id = $1`,
          [id],
        )
      )[0];

    beforeAll(async () => {
      await owner.query(`DELETE FROM spark_send_request`);
    });

    it('lets the endpoints write the confirmation only, and the sync service everything but the confirmation', async () => {
      const update = (column: string, value: string) => `UPDATE spark_send_request SET "${column}" = ${value}`;
      const values: Record<string, string> = {
        sign_context: `'{}'`,
        swap_sats: '1',
        confirmed_at: 'now()',
        swap_started_at: 'now()',
      };
      expect(Object.keys(values).sort()).toEqual([...SPARK_SIGN_CONTEXT_COLUMNS].sort());
      for (const column of SPARK_SIGN_CONTEXT_COLUMNS) {
        const byApi = (SPARK_SIGN_CONTEXT_API_UPDATE as readonly string[]).includes(column);
        const bySync = (SPARK_SIGN_CONTEXT_SYNC_UPDATE as readonly string[]).includes(column);
        // Each column has exactly one writer.
        expect([column, byApi !== bySync]).toEqual([column, true]);
        const refused = `permission denied for table spark_send_request`;
        const change = update(column, values[column]);
        expect([column, await tryAs(owner, API_ROLE, change)]).toEqual([column, byApi ? 'ok' : refused]);
        expect([column, await tryAs(owner, SYNC_ROLE, change)]).toEqual([column, bySync ? 'ok' : refused]);
        // Neither side inserts one of them.
        const add = `INSERT INTO spark_send_request (wallet_account_id, destination, "${column}") VALUES ($1, 'x', ${values[column]})`;
        expect(await tryAs(owner, API_ROLE, add, [ACCOUNT])).toBe(refused);
        expect(await tryAs(owner, SYNC_ROLE, add, [ACCOUNT])).toBe(refused);
      }
      expect(SPARK_SIGN_CONTEXT_API_UPDATE).toEqual(['confirmed_at']);
    });

    it('keeps a confirmation to sends that name a swap, and a taken swap to confirmed sends', async () => {
      const set = (values: string) => {
        const [columns, to] = values.split('=');
        return owner
          .query(
            `INSERT INTO spark_send_request (wallet_account_id, destination, ${columns}) VALUES ($1, 'x', ${to})`,
            [ACCOUNT],
          )
          .then(
            () => 'ok',
            (error: Error) => error.message,
          );
      };
      expect(await set('confirmed_at = now()')).toContain(SPARK_CONFIRM_CHECK);
      expect(await set('swap_sats, swap_started_at = 5, now()')).toContain(SPARK_CONFIRM_CHECK);
      expect(await set('swap_sats = 0')).toContain('violates check constraint');
      expect(await set('swap_sats = -1')).toContain('violates check constraint');
      expect(await set('swap_sats = 5')).toBe('ok');
      expect(await set('swap_sats, confirmed_at = 5, now()')).toBe('ok');
      expect(await set('swap_sats, confirmed_at, swap_started_at = 5, now(), now()')).toBe('ok');
      await owner.query(`DELETE FROM spark_send_request`);
    });

    it('stores the confirmation of a prepared send that waits for its swap once, and notifies the sync service', async () => {
      const waiting = await insert('swap_sats = 1100');
      expect(await store.confirmSend(OTHER, waiting)).toBe(false);
      expect(await notified(0)).toEqual([]);
      expect(await store.confirmSend(ACCOUNT, waiting)).toBe(true);
      expect(await notified(1)).toEqual([{ channel: SPARK_CHANNELS.send, payload: waiting }]);
      const first = (await row(waiting)).confirmed_at as Date;
      expect(first).toBeInstanceOf(Date);
      // A second confirmation changes nothing and notifies nobody.
      expect(await store.confirmSend(ACCOUNT, waiting)).toBe(false);
      expect((await row(waiting)).confirmed_at).toEqual(first);
      expect(await notified(1)).toHaveLength(1);
      expect(await store.send(ACCOUNT, waiting)).toMatchObject({
        swapSats: 1100,
        confirmedAt: first,
        signContext: null,
      });
    });

    it.each([
      ['without a swap to confirm', `package = '{}'`, ''],
      ['that has its package already', `swap_sats, package = 5, '{}'`, ''],
      ['that has run out', 'swap_sats = 5', `expires_at = now() - interval '1 second'`],
      ['that is requested', 'swap_sats = 5', `status = 'requested'`],
      ['that failed', 'swap_sats = 5', `status = 'failed'`],
      ['that was refused', 'swap_sats = 5', `status = 'refused'`],
    ])('stores no confirmation for a send %s', async (_label, values, change) => {
      const id = await insert(values);
      if (change) {
        await owner.query(`ALTER TABLE spark_send_request DISABLE TRIGGER USER`);
        await owner.query(`UPDATE spark_send_request SET ${change} WHERE id = $1`, [id]);
        await owner.query(`ALTER TABLE spark_send_request ENABLE TRIGGER USER`);
      }
      expect(await store.confirmSend(ACCOUNT, id)).toBe(false);
      expect((await row(id)).confirmed_at).toBeNull();
      expect(await notified(0)).toEqual([]);
    });

    it('takes no signature for a prepared send that has no package', async () => {
      const waiting = await insert('swap_sats = 1100');
      expect(await store.signSend(ACCOUNT, waiting, { type: 'transfer' })).toBe(false);
      expect((await row(waiting)).status).toBe('prepared');
      // It can still be declined.
      expect(await store.refuseSend(ACCOUNT, waiting, 'user-declined')).toBe(true);
    });

    it('clears context, swap and confirmation when a send is renewed: the next swap needs a new confirmation', async () => {
      const swapped = await insert(
        `swap_sats, confirmed_at, swap_started_at, package, sign_context = 1100, now(), now(), '{"type":"transfer"}', '{"purpose":"send"}'`,
      );
      expect(await store.send(ACCOUNT, swapped)).toMatchObject({
        swapSats: 1100,
        signContext: { purpose: 'send' },
        package: { type: 'transfer' },
      });
      expect(await store.renewSend(ACCOUNT, swapped, 10)).toBe(true);
      expect(await row(swapped)).toEqual({
        status: 'requested',
        package: null,
        sign_context: null,
        swap_sats: null,
        confirmed_at: null,
        swap_started_at: null,
      });
      expect(await store.confirmSend(ACCOUNT, swapped)).toBe(false);
    });

    it('adds the columns to rows that exist, and takes them away again with the renewal as it was', async () => {
      const columns = async () =>
        (
          await owner.query(
            `SELECT column_name FROM information_schema.columns
             WHERE table_name = 'spark_send_request' AND column_name = ANY($1::text[]) ORDER BY column_name`,
            [[...SPARK_SIGN_CONTEXT_COLUMNS]],
          )
        ).map((entry: { column_name: string }) => entry.column_name);
      const check = async () =>
        (await owner.query(`SELECT 1 FROM pg_constraint WHERE conname = $1`, [SPARK_CONFIRM_CHECK])).length;
      expect(await columns()).toEqual([...SPARK_SIGN_CONTEXT_COLUMNS].sort());
      expect(await check()).toBe(1);
      // Undo the migrations from the last one back to SparkSendSignContext (later ones stand on it).
      while ((await owner.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SparkSendSignContext%'`)).length > 0) {
        await owner.undoLastMigration();
      }
      expect(await owner.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SparkSendSignContext%'`)).toEqual([]);
      expect(await columns()).toEqual([]);
      expect(await check()).toBe(0);
      // The renewal of the migration before works without the columns.
      await owner.query(`DELETE FROM spark_send_request`);
      const [old] = await owner.query(
        `INSERT INTO spark_send_request (wallet_account_id, destination, status, package)
         VALUES ($1, 'spark1old', 'prepared', '{}') RETURNING id`,
        [ACCOUNT],
      );
      await owner.query(`UPDATE spark_send_request SET status = 'requested' WHERE id = $1`, [old.id]);
      expect(await owner.query(`SELECT status, package FROM spark_send_request WHERE id = $1`, [old.id])).toEqual([
        { status: 'requested', package: null },
      ]);
      await owner.runMigrations();
      expect(await columns()).toEqual([...SPARK_SIGN_CONTEXT_COLUMNS].sort());
      // A send stored before the migration has none of them, and is read as a send without a swap.
      expect(await store.send(ACCOUNT, old.id)).toMatchObject({ signContext: null, swapSats: null, confirmedAt: null });
    });
  });

  it('adds the renewal of a send to rows that exist, and takes it away again', async () => {
    const present = async () => ({
      columns: (
        await owner.query(
          `SELECT column_name FROM information_schema.columns
           WHERE table_name = 'spark_send_request' AND column_name = ANY($1::text[]) ORDER BY column_name`,
          [[...SPARK_SEND_RENEW_COLUMNS]],
        )
      ).map((row: { column_name: string }) => row.column_name),
      index: (await owner.query(`SELECT to_regclass($1) AS t`, [`"${SPARK_CLIENT_REQUEST_INDEX}"`]))[0].t !== null,
      trigger: (await owner.query(`SELECT 1 FROM pg_trigger WHERE tgname = $1`, [SPARK_RENEW_TRIGGER])).length,
      function: (await owner.query(`SELECT 1 FROM pg_proc WHERE proname = $1`, [SPARK_RENEW_TRIGGER])).length,
    });
    expect(await present()).toEqual({
      columns: [...SPARK_SEND_RENEW_COLUMNS].sort(),
      index: true,
      trigger: 1,
      function: 1,
    });
    // SparkSendRenew is not the last migration: revert every later one with it.
    while ((await owner.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SparkSendRenew%'`)).length > 0) {
      await owner.undoLastMigration();
    }
    expect(await owner.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SparkSendRenew%'`)).toEqual([]);
    expect(await present()).toEqual({ columns: [], index: false, trigger: 0, function: 0 });
    await owner.query(`DELETE FROM spark_send_request`);
    const [old] = await owner.query(
      `INSERT INTO spark_send_request (wallet_account_id, destination, status, created_at)
       VALUES ($1, 'spark1old', 'prepared', now() - interval '3 hours') RETURNING id`,
      [ACCOUNT],
    );
    const [signed] = await owner.query(
      `INSERT INTO spark_send_request (wallet_account_id, destination, status, signature, signed_at)
       VALUES ($1, 'spark1old', 'signed', '{}', now()) RETURNING id`,
      [ACCOUNT],
    );
    // Without the migration nothing in the database keeps a signed send from going back to requested.
    const back = `UPDATE spark_send_request SET status = 'requested' WHERE id = '${signed.id}'`;
    expect(await tryAs(owner, API_ROLE, back)).toBe('ok');
    await owner.runMigrations();
    expect(await tryAs(owner, API_ROLE, back)).toContain('only a prepared or expired send without a signature');
    expect(
      await owner.query(
        `SELECT requested_at = created_at AS same, client_request_id, fiat_amount FROM spark_send_request WHERE id = $1`,
        [old.id],
      ),
    ).toEqual([{ same: true, client_request_id: null, fiat_amount: null }]);
    // A send stored before the migration is renewed like any other.
    expect(await store.renewSend(ACCOUNT, old.id, 10)).toBe(true);
    expect(await store.send(ACCOUNT, old.id)).toMatchObject({ status: 'requested', clientRequestId: null, fiat: null });
  });

  it('ends all but the most recently seen open session of an identity before it adds the unique index', async () => {
    // SparkIdentityProof is not the last migration: revert every later one with it.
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
