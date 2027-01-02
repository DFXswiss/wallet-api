// The events that end a waiting `GET /v1/wallet/spark/send/:id` on Postgres: the triggers of the migration
// `1799573280000-SparkSendWait`, and two processes of wallet-api, each with its own pool, listener, watch and service,
// whose waits end by what the sync service or another process writes. Needs SYNC_TEST_DATABASE_URL, a database the test
// wipes.
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionService } from '../../src/auth/session.service';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { LiveConnection, LiveConnectionSource, poolConnectionSource } from '../../src/live-events/live-events.listener';
import {
  SPARK_SEND_WAIT_FUNCTION,
  SPARK_SEND_WAIT_TRIGGERS,
  SparkSendWait1799573280000,
} from '../../src/migrations/1799573280000-SparkSendWait';
import { SparkSendEvents } from '../../src/spark/spark-send-events';
import { SPARK_SEND_WAIT_CHANNEL } from '../../src/spark/spark-send-wait.channel';
import { SparkSendWatch } from '../../src/spark/spark-send-watch';
import { SparkService } from '../../src/spark/spark.service';
import { SparkStore } from '../../src/spark/spark.store';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const SECRET = 'spark-send-wait-db-spec-secret-32-chars!';
/** The channel of the test's own marks. */
const MARKS = 'spark_send_wait_test_mark';
const CHANGE = `UPDATE spark_send_request SET status = 'signed', signature = '{}', signed_at = now(), updated_at = now() WHERE id = $1`;

const CHANGE_BY_SYNC = `UPDATE spark_send_request SET status = 'expired', updated_at = now() WHERE id = $1`;

async function source(role: string): Promise<DataSource> {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return new DataSource({
    type: 'postgres',
    url: url.toString(),
    entities: [
      WalletAccount,
      PasskeyCredential,
      PasskeyChallenge,
      PasskeyAddress,
      PasskeyDiagnostic,
      BitcoinPreparedPayment,
    ],
  }).initialize();
}

describe('the events of a waiting GET send/:id on Postgres', () => {
  let owner: DataSource;
  let sync: DataSource;
  let sessions: SessionService;
  const processes: Awaited<ReturnType<typeof startProcess>>[] = [];

  /** One process of wallet-api: everything of its own but the database. */
  async function startProcess() {
    const api = await source(API_ROLE);
    const store = new SparkStore(api);
    const accounts = new SessionAccountService(sessions, api.getRepository(WalletAccount), api);
    const log = { log: jest.fn(), warn: jest.fn() };
    const watch = new SparkSendWatch(store, (list) => accounts.liveSessionIds(list), undefined, undefined, log);
    const pool = poolConnectionSource(api);
    // The test can hold back the next connect of the listener and end the connection it uses.
    const connections = {
      gate: undefined as Promise<void> | undefined,
      current: undefined as LiveConnection | undefined,
      async open(): Promise<LiveConnection> {
        await this.gate;
        return (this.current = await pool.open());
      },
    };
    const events = new SparkSendEvents(allFamiliesOn(), connections as LiveConnectionSource, watch, undefined, log);
    const service = new SparkService(store, featuresWith({}), undefined, undefined, undefined, watch);
    events.onModuleInit();
    await pollUntil(() => events.listening);
    type Entry = { wait?: unknown; woken: boolean };
    const registrations = (watch as unknown as { entries: Map<string, Set<Entry>> }).entries;
    const count = (is: (entry: Entry) => boolean) =>
      new Set([...registrations.values()].flatMap((set) => [...set]).filter(is)).size;
    return {
      api,
      store,
      accounts,
      service,
      connections,
      events,
      log,
      comparisons: jest.spyOn(store, 'sendVersions'),
      /** The requests whose wait runs now. */
      waiting: () => count((entry) => entry.wait !== undefined),
      /** The requests that took an event before their wait began. */
      woken: () => count((entry) => entry.woken),
    };
  }

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [ACCOUNT]);
    sync = await source(SYNC_ROLE);
    sessions = new SessionService(new JwtService(), new ConfigService({ WALLET_SESSION_SECRET: SECRET }));
    processes.push(await startProcess(), await startProcess());
  });

  afterAll(async () => {
    for (const { api, events } of processes) {
      events.onModuleDestroy();
      await api.destroy();
    }
    await sync?.destroy();
    await owner?.destroy();
  });

  async function preparedSend(): Promise<string> {
    const [{ id }] = await owner.query(
      `INSERT INTO spark_send_request (wallet_account_id, destination, amount_sats, status, package, amount_sat, fee_sat,
         prepared_at, expires_at)
       VALUES ($1, $2, 1000, 'prepared', '{"type":"transfer"}', 1000, 3, now(), now() + interval '1 hour') RETURNING id`,
      [ACCOUNT, VALID_SPARK_ADDRESS],
    );
    return id;
  }

  /** A request of 20 s in a process, with the session check of the route. */
  async function request(process: (typeof processes)[number], id: string, token: string) {
    const session = await process.accounts.session(token);
    return process.service.awaitSend(ACCOUNT, id, 'prepared', 20, {
      session: session.id,
      expiresAt: session.expiresAt,
      signal: new AbortController().signal,
      checkSwitches: () => undefined,
      recheck: async () => {
        await process.accounts.requireAccountId(token);
      },
      checkSend: () => undefined,
      waiting: () => undefined,
      waited,
    });
  }
  const waited = jest.fn();
  /** No wait ran to its deadline of 20 s: an event or the comparison ended each. */
  const endedEarly = () => waited.mock.calls.every(([ms]) => ms < 20_000);

  it('ends the waits of every process by a change the sync service commits, without a statement of the watch', async () => {
    const id = await preparedSend();
    const token = await sessions.issue(ACCOUNT, owner.manager);
    const answers = processes.map((process) => request(process, id, token));
    await pollUntil(() => processes.every((process) => process.waiting() === 1));
    await sync.query(CHANGE_BY_SYNC, [id]);
    for (const answer of await Promise.all(answers)) {
      expect(answer).toMatchObject({ id, status: 'expired' });
    }
    expect(waited).toHaveBeenCalledTimes(2);
    expect(endedEarly()).toBe(true);
    for (const { comparisons, log } of processes) {
      expect(comparisons).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    }
  });

  it('ends a wait by a change under the same status, and answers 404 for a send that is deleted', async () => {
    const [process] = processes;
    const token = await sessions.issue(ACCOUNT, owner.manager);
    const id = await preparedSend();
    const changed = request(process, id, token);
    await pollUntil(() => process.waiting() === 1);
    await sync.query(`UPDATE spark_send_request SET fee_sat = 4, updated_at = now() WHERE id = $1`, [id]);
    await expect(changed).resolves.toMatchObject({ status: 'prepared', feeSat: 4 });

    const gone = request(process, id, token);
    await pollUntil(() => process.waiting() === 1);
    await owner.query('DELETE FROM spark_send_request WHERE id = $1', [id]);
    await expect(gone).rejects.toMatchObject({ response: { code: 'SparkRequestNotFound' } });
    expect(endedEarly()).toBe(true);
  });

  it('ends the waits of a session in every process with 401 when it signs out in one, and no other session', async () => {
    const id = await preparedSend();
    const token = await sessions.issue(ACCOUNT, owner.manager);
    const otherToken = await sessions.issue(ACCOUNT, owner.manager);
    const ended = processes.map((process) => request(process, id, token));
    const other = request(processes[1], id, otherToken);
    await pollUntil(() => processes[0].waiting() === 1 && processes[1].waiting() === 2);
    const refused = Promise.all(
      ended.map((answer) => expect(answer).rejects.toMatchObject({ response: { code: 'SessionInvalid' } })),
    );
    await processes[0].accounts.endSession(token);
    await refused;
    expect(processes[1].waiting()).toBe(1);
    await owner.query(CHANGE, [id]);
    await expect(other).resolves.toMatchObject({ status: 'signed' });
    expect(endedEarly()).toBe(true);
  });

  it('loses no change that is committed between the first read of the request and the start of its wait', async () => {
    const [process] = processes;
    const id = await preparedSend();
    const token = await sessions.issue(ACCOUNT, owner.manager);
    const send = process.store.send.bind(process.store);
    // The change is committed right after the request read the whole send, and its event arrives before the wait begins.
    jest.spyOn(process.store, 'send').mockImplementationOnce(async (accountId, sendId) => {
      const row = await send(accountId, sendId);
      await owner.query(CHANGE, [id]);
      await pollUntil(() => process.woken() === 1);
      expect(process.waiting()).toBe(0);
      return row;
    });
    await expect(request(process, id, token)).resolves.toMatchObject({ status: 'signed' });
    expect(endedEarly()).toBe(true);
  });

  it('closes the gap of a lost connection with one comparison after the reconnect, and logs what it found', async () => {
    const [process] = processes;
    const { connections, events, log, comparisons } = process;
    const token = await sessions.issue(ACCOUNT, owner.manager);
    const endingToken = await sessions.issue(ACCOUNT, owner.manager);
    const [id, unchangedId] = [await preparedSend(), await preparedSend()];
    const changed = request(process, id, token);
    const ending = request(process, unchangedId, endingToken);
    const unchanged = request(process, unchangedId, token);
    await pollUntil(() => process.waiting() === 3);

    let open!: () => void;
    connections.gate = new Promise((resolve) => (open = resolve));
    const client = connections.current?.client as unknown as { processID: number };
    await owner.query('SELECT pg_terminate_backend($1)', [client.processID]);
    await pollUntil(() => !events.listening);
    // Committed while the process does not listen: no event tells it.
    await owner.query(CHANGE, [id]);
    await process.accounts.endSession(endingToken);
    expect(process.waiting()).toBe(3);
    expect(comparisons).not.toHaveBeenCalled();

    const refused = expect(ending).rejects.toMatchObject({ response: { code: 'SessionInvalid' } });
    open();
    await expect(changed).resolves.toMatchObject({ id, status: 'signed' });
    await refused;
    expect(comparisons).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('2 of 3 waiting send requests'));
    expect(process.waiting()).toBe(1);

    // The new connection takes events again, and no further comparison runs.
    await owner.query(CHANGE, [unchangedId]);
    await expect(unchanged).resolves.toMatchObject({ status: 'signed' });
    expect(comparisons).toHaveBeenCalledTimes(1);
    expect(endedEarly()).toBe(true);
  });

  it('ends a wait whose connection answers statements but delivers no event any more', async () => {
    const [process] = processes;
    const { connections, log, comparisons } = process;
    const id = await preparedSend();
    const token = await sessions.issue(ACCOUNT, owner.manager);
    const silent = connections.current;
    const changed = request(process, id, token);
    await pollUntil(() => process.waiting() === 1);
    await silent?.client.query(`UNLISTEN "${SPARK_SEND_WAIT_CHANNEL}"`);
    await sync.query(CHANGE_BY_SYNC, [id]);
    await expect(changed).resolves.toMatchObject({ id, status: 'expired' });
    expect(endedEarly()).toBe(true);
    expect(connections.current).not.toBe(silent);
    expect(comparisons).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls).toEqual([
      ['spark send wait listener lost: ping timed out'],
      [expect.stringContaining('1 of 1 waiting send requests')],
    ]);
  });

  describe('the triggers', () => {
    let listen: Client;
    let received: string[] = [];
    let lastMark = 0;
    let marks = 0;

    beforeAll(async () => {
      listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      listen.on('notification', ({ channel, payload }) => {
        if (channel === MARKS) {
          lastMark = Number(payload);
        } else if (!payload?.startsWith('ping:')) {
          // The listeners of the two processes ping themselves over the channel.
          received.push(payload ?? '');
        }
      });
      await listen.query(`LISTEN ${SPARK_SEND_WAIT_CHANNEL}`);
      await listen.query(`LISTEN ${MARKS}`);
    });
    afterAll(() => listen?.end());

    /** Postgres delivers in the order of the commits, so all earlier events are there once the mark is. */
    async function settle() {
      const mark = ++marks;
      await listen.query('SELECT pg_notify($1, $2)', [MARKS, String(mark)]);
      await pollUntil(() => lastMark >= mark);
    }

    async function notified(write: () => Promise<unknown>): Promise<string[]> {
      await settle();
      received = [];
      await write();
      await settle();
      return [...received];
    }

    it('notify a change of a send when it is committed, and nothing for a write that is rolled back', async () => {
      const id = await preparedSend();
      const runner = owner.createQueryRunner();
      try {
        expect(
          await notified(async () => {
            await runner.startTransaction();
            await runner.query(CHANGE, [id]);
            await settle();
            // Written, not committed: no event yet.
            expect(received).toEqual([]);
            await runner.commitTransaction();
          }),
        ).toEqual([`send:${id}`]);
        expect(
          await notified(async () => {
            await runner.startTransaction();
            await runner.query('DELETE FROM spark_send_request WHERE id = $1', [id]);
            await runner.rollbackTransaction();
          }),
        ).toEqual([]);
      } finally {
        await runner.release();
      }
      const same = 'UPDATE spark_send_request SET payment_id = NULL WHERE id = $1';
      expect(await notified(() => owner.query(same, [id]))).toEqual([]);
      const erase = 'DELETE FROM spark_send_request WHERE id = $1';
      expect(await notified(() => owner.query(erase, [id]))).toEqual([`send:${id}`]);
    });

    it('notify the end of a session, by a sign-out or a deletion, and no other write of it', async () => {
      const session = async () => {
        const claims = await sessions.verify(await sessions.issue(ACCOUNT, owner.manager));
        return claims.jti;
      };
      const [id, deleted] = [await session(), await session()];
      const use = 'UPDATE wallet_session SET last_used_at = now(), signalled_at = now() WHERE id = $1';
      const end = 'UPDATE wallet_session SET revoked_at = now(), reload_secret = NULL WHERE id = $1';
      const erase = 'DELETE FROM wallet_session WHERE id = $1';
      expect(await notified(() => owner.query(use, [id]))).toEqual([]);
      expect(await notified(() => owner.query(end, [id]))).toEqual([`session:${id}`]);
      expect(await notified(() => owner.query(end, [id]))).toEqual([]);
      expect(await notified(() => owner.query(erase, [id]))).toEqual([]);
      expect(await notified(() => owner.query(erase, [deleted]))).toEqual([`session:${deleted}`]);
    });

    it('go with the migration and come back with it', async () => {
      const present = async () => ({
        triggers: (
          await owner.query(`SELECT tgname FROM pg_trigger WHERE tgname LIKE 'spark\\_send\\_wait\\_%' ORDER BY tgname`)
        ).map((row: { tgname: string }) => row.tgname),
        functions: (await owner.query('SELECT 1 FROM pg_proc WHERE proname = $1', [SPARK_SEND_WAIT_FUNCTION])).length,
      });
      const all = { triggers: SPARK_SEND_WAIT_TRIGGERS.map(({ name }) => name as string).sort(), functions: 1 };
      expect(await present()).toEqual(all);
      const migration = new SparkSendWait1799573280000();
      const runner = owner.createQueryRunner();
      try {
        await migration.down(runner);
        expect(await present()).toEqual({ triggers: [], functions: 0 });
        await migration.up(runner);
      } finally {
        await runner.release();
      }
      expect(await present()).toEqual(all);
    });
  });
});
