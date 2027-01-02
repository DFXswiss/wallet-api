import { DataSource, QueryFailedError } from 'typeorm';
import { PREPARE_RETENTION_MS, PREPARE_SWEEP_BATCH } from '../../src/bitcoin/bitcoin-limits';
import { BITCOIN_SPEND_ADVISORY_LOCK, BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { ADDRESS_REQUEST_CHANNEL, NOTIFY_ADDRESS_REQUEST } from '../../src/bitcoin/chain/address-request';
import { walletCodeAsync } from '../bitcoin-fixtures';

const REGTEST = 'BitcoinRegtest';
const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';

/** A store whose transactions record their statements; one that takes a lock fails with `error` when it is given. */
function recording(error?: Error) {
  const sent: [string, unknown[] | undefined][] = [];
  const query = async (sql: string, parameters?: unknown[]) => {
    sent.push([sql, parameters]);
    if (error && sql.includes('pg_advisory_xact_lock')) {
      throw error;
    }
    return [];
  };
  const transaction = (work: (manager: unknown) => Promise<unknown>) => work({ query });
  return { sent, store: new BitcoinSendStore({ transaction } as unknown as DataSource) };
}

const failure = (code: string) => new QueryFailedError('SELECT', [], Object.assign(new Error('failed'), { code }));

// The wait that is handed to Postgres, not the time that passes: no test judges a time (REVIEW.md, "Response times").
// The locks themselves, taken by another transaction: bitcoin-send.store.db-spec.ts.
describe('the lock waits of BitcoinSendStore', () => {
  const setsWait = (wait: string) => [`SELECT set_config('lock_timeout', $1, true)`, [wait]];

  it('hands the wait of the caller to its transaction before the first lock, never a longer one than its own', async () => {
    for (const [waitMs, wait] of [
      [undefined, '5000ms'],
      [100, '100ms'],
      [60_000, '5000ms'],
    ] as const) {
      const { sent, store } = recording();
      await store.underSpendLock(REGTEST, ACCOUNT, async () => undefined, waitMs);
      expect(sent[0]).toEqual(setsWait(wait));
      expect(sent.slice(1).map(([sql]) => sql.includes('pg_advisory_xact_lock'))).toEqual([true, true]);
    }
  });

  it('hands the wait to the transaction that asks for addresses again before its first lock', async () => {
    const { sent, store } = recording();
    await expect(store.watchAgain(REGTEST, ACCOUNT, ['address'], 10, 100)).resolves.toBe('asked');
    expect(sent[0]).toEqual(setsWait('100ms'));
    expect(sent[1][0]).toContain('pg_advisory_xact_lock');
    expect(sent.some(([sql]) => sql.includes('INSERT INTO "btc_watched_address"'))).toBe(true);
  });

  it('wakes the sync service in the transaction that asks for an address it has to read, and only then', async () => {
    const wake = [NOTIFY_ADDRESS_REQUEST, [ADDRESS_REQUEST_CHANNEL, REGTEST]];
    for (const due of [true, false]) {
      const sent: [string, unknown[] | undefined][] = [];
      let transactions = 0;
      const query = async (sql: string, parameters?: unknown[]) => {
        sent.push([sql, parameters]);
        return sql.includes('AS "due"') ? [{ address: 'address', status: 'pending', visible: false, due }] : [];
      };
      const transaction = async (work: (manager: unknown) => Promise<unknown>) => {
        transactions++;
        return work({ query });
      };
      const store = new BitcoinSendStore({ transaction } as unknown as DataSource);
      for (const ask of [
        () => store.watchAgain(REGTEST, ACCOUNT, ['address'], 10, 100),
        () => store.watch(REGTEST, ACCOUNT, ['address'], 10),
      ]) {
        sent.splice(0);
        transactions = 0;
        await ask();
        expect(transactions).toBe(1);
        // What the address job of the sync service never reads is not due either (`BitcoinStore`, the due addresses).
        expect(sent.find(([sql]) => sql.includes('AS "due"'))?.[0]).toContain(
          `NOT (w."status" = 'error' AND w."scripthash" IS NULL)`,
        );
        // After the rows it announces are written; the data source itself has no `query` here, so it is the transaction's.
        expect(sent.filter(([sql]) => sql.includes('pg_notify'))).toEqual(due ? [wake] : []);
        expect(sent.findIndex(([sql]) => sql.includes('INSERT INTO "btc_address_request"'))).toBeGreaterThan(0);
        if (due) {
          expect(sent[sent.length - 1]).toEqual(wake);
        }
      }
    }
  });

  // What the statement keeps: bitcoin-send.store.db-spec.ts.
  it('sweeps each blockchain in a transaction of its own, under the spend lock a submit holds', async () => {
    const taken = failure('55P03');
    const other = failure('42601');
    for (const [error, swept] of [
      [undefined, [REGTEST, 'BitcoinTestnet4']],
      // The lock of the first one is not free: left to the next sweep, the other one is swept.
      [taken, ['BitcoinTestnet4']],
      [other, []],
    ] as const) {
      const transactions: [string, unknown[] | undefined][][] = [];
      const store = new BitcoinSendStore({
        query: async () => [{ blockchain: REGTEST }, { blockchain: 'BitcoinTestnet4' }],
        transaction: async (work: (manager: unknown) => Promise<unknown>) => {
          const sent: [string, unknown[] | undefined][] = [];
          transactions.push(sent);
          return work({
            query: async (sql: string, parameters?: unknown[]) => {
              if (error && transactions.length === 1 && sql.includes('pg_advisory_xact_lock')) {
                throw error;
              }
              sent.push([sql, parameters]);
              return [{ read: PREPARE_SWEEP_BATCH - 1 }];
            },
          });
        },
      } as unknown as DataSource);
      await (error === other ? expect(store.sweepEnded()).rejects.toBe(other) : store.sweepEnded());
      const done = transactions.filter((sent) => sent.length > 1);
      expect(done).toEqual(
        swept.map((blockchain) => [
          setsWait('5000ms'),
          [expect.stringContaining('pg_advisory_xact_lock'), [BITCOIN_SPEND_ADVISORY_LOCK, blockchain]],
          [
            expect.stringContaining('DELETE FROM "bitcoin_prepared_payment"'),
            [PREPARE_RETENTION_MS, blockchain, PREPARE_SWEEP_BATCH],
          ],
        ]),
      );
    }
  });

  it('sweeps in batches and gives the spend lock back after each: a transaction of its own per batch', async () => {
    const batches = [PREPARE_SWEEP_BATCH, PREPARE_SWEEP_BATCH, 3];
    const locks: number[] = [];
    let open = 0;
    const store = new BitcoinSendStore({
      query: async () => [{ blockchain: REGTEST }],
      transaction: async (work: (manager: unknown) => Promise<unknown>) => {
        expect(++open).toBe(1);
        let taken = 0;
        const result = await work({
          query: async (sql: string) => {
            taken += sql.includes('pg_advisory_xact_lock') ? 1 : 0;
            return sql.includes('DELETE FROM') ? [{ read: batches.shift() }] : [];
          },
        });
        locks.push(taken);
        open--;
        return result;
      },
    } as unknown as DataSource);
    await store.sweepEnded();
    expect(batches).toEqual([]);
    expect(locks).toEqual([1, 1, 1]);
  });

  it('answers a lock that is not free in time as busy, and passes every other error on', async () => {
    const late = recording(failure('55P03'));
    await expect(late.store.watchAgain(REGTEST, ACCOUNT, ['address'], 10, 100)).resolves.toBe('busy');
    expect(late.sent).toHaveLength(2);
    expect(await walletCodeAsync(() => late.store.underSpendLock(REGTEST, ACCOUNT, async () => undefined))).toEqual({
      status: 503,
      code: 'SpendLockBusy',
    });
    const other = failure('42601');
    await expect(recording(other).store.watchAgain(REGTEST, ACCOUNT, ['address'], 10, 100)).rejects.toBe(other);
  });
});
