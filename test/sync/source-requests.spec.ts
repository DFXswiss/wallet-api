import {
  SOURCE_CACHE_MS,
  SOURCE_REQUEST_MS,
  SourceRequestStore,
  UncachedRequests,
  recorded,
  requestKey,
} from '../../src/sync/prices/source-requests';
import { MemoryRequests, RecordingDb } from './support/fakes';

const URL_A = new URL('https://prices.example/api/v3/simple/price?ids=bitcoin&vs_currencies=chf');
const NOW = new Date('2027-01-02T10:00:00.000Z');
const ASKED = '2027-01-02 10:00:00.123456+00';

describe('the record of the requests to the price source', () => {
  it('names a URL by its SHA-256, so the table holds no address of the source', () => {
    expect(requestKey(URL_A)).toMatch(/^[0-9a-f]{64}$/);
    expect(requestKey(URL_A)).toBe(requestKey(new URL(URL_A.toString())));
    expect(requestKey(URL_A)).not.toBe(requestKey(new URL(`${URL_A}&x=1`)));
    // Longer than the cache is not needed, and a request is given up before its note is.
    expect([SOURCE_CACHE_MS, SOURCE_REQUEST_MS]).toEqual([60_000, 20_000]);
  });

  it('notes each request before it is sent, and its end with the time of the database', async () => {
    const db = new RecordingDb((sql) =>
      sql.includes('RETURNING "answered_at"') ? [{ answered_at: NOW }] : [{ asked_at: ASKED }],
    );
    const requests = new SourceRequestStore(db);
    const claim = await requests.begin(URL_A);
    expect(claim).toEqual({ request: requestKey(URL_A), askedAt: ASKED });
    // The regular request is noted whatever was asked before.
    expect(db.calls[0].sql).toContain('INSERT INTO "price_source_request"');
    expect(db.calls[0].sql).toContain('ON CONFLICT ("request") DO UPDATE SET "asked_at" = EXCLUDED."asked_at"');
    expect(db.calls[0].sql).not.toContain('WHERE');
    expect(db.calls[0].params).toEqual([requestKey(URL_A)]);
    await expect(requests.answered(claim)).resolves.toEqual(NOW);
    // The clock of the database, and only the own note is taken back: a later request keeps its own.
    expect(db.calls[1].sql).toContain('"answered_at" = clock_timestamp()');
    expect(db.calls[1].sql).toContain('CASE WHEN "asked_at" = $2::timestamptz THEN NULL ELSE "asked_at" END');
    expect(db.calls[1].params).toEqual([requestKey(URL_A), ASKED]);
    await requests.failed(claim);
    expect(db.calls[2].sql).toContain('SET "asked_at" = NULL WHERE "request" = $1 AND "asked_at" = $2::timestamptz');
    expect(db.calls[2].sql).not.toContain('answered_at');
    expect(db.calls[2].params).toEqual([requestKey(URL_A), ASKED]);
  });

  it('decides and notes a fresh request in one statement, by the clock of the database', async () => {
    const rows: unknown[][] = [[{ asked_at: ASKED }], []];
    const db = new RecordingDb(() => rows.shift()!);
    const requests = new SourceRequestStore(db);
    await expect(requests.beginFresh(URL_A)).resolves.toEqual({ request: requestKey(URL_A), askedAt: ASKED });
    // No row came back: an answer is in the cache, or a request is under way.
    await expect(requests.beginFresh(URL_A)).resolves.toBeNull();
    const [{ sql, params }] = db.calls;
    expect(sql).toContain('ON CONFLICT ("request") DO UPDATE SET "asked_at" = EXCLUDED."asked_at"');
    expect(sql).toContain(`r."answered_at" <= clock_timestamp() - $2 * interval '1 millisecond'`);
    expect(sql).toContain(`r."asked_at" <= clock_timestamp() - $3 * interval '1 millisecond'`);
    expect(params).toEqual([requestKey(URL_A), SOURCE_CACHE_MS, SOURCE_REQUEST_MS]);
  });

  it('records nothing before the migration of the asset prices, and still reads the time of the database', async () => {
    const db = new RecordingDb(() => [{ now: NOW.toISOString() }]);
    const requests = new SourceRequestStore(db, { prices: async () => false });
    const none = { request: requestKey(URL_A), askedAt: null };
    await expect(requests.begin(URL_A)).resolves.toEqual(none);
    await expect(requests.beginFresh(URL_A)).resolves.toEqual(none);
    await requests.failed(none);
    expect(db.calls).toEqual([]);
    await expect(requests.answered(none)).resolves.toEqual(NOW);
    expect(db.calls.map((call) => call.sql)).toEqual(['SELECT now() AS "now"']);
  });

  it('has no pause for the simulator, which has no cache, and reads the time of the database', async () => {
    const db = new RecordingDb(() => [{ now: NOW }]);
    const requests = new UncachedRequests(db);
    const claim = await requests.begin(URL_A);
    expect(claim).toEqual({ request: requestKey(URL_A), askedAt: null });
    await expect(requests.beginFresh(URL_A)).resolves.toEqual(claim);
    await expect(requests.beginFresh(URL_A)).resolves.toEqual(claim);
    await requests.failed();
    expect(db.calls).toEqual([]);
    await expect(requests.answered()).resolves.toEqual(NOW);
  });

  it('ends a request in the record whatever became of it, and tells the failure of the request', async () => {
    let now = NOW.getTime();
    const requests = new MemoryRequests(() => now);
    const sent = await recorded(requests, await requests.begin(URL_A), async () => {
      now += 700;
      return 'body';
    });
    // The time the answer was read at, not the one the request began at.
    expect(sent).toEqual({ body: 'body', readAt: new Date(NOW.getTime() + 700) });
    await expect(requests.beginFresh(URL_A)).resolves.toBeNull();
    // A failed request filled no cache: its note is taken back, and the failure is the one of the request.
    const other = new URL(`${URL_A}&x=1`);
    const failing = recorded(requests, await requests.begin(other), () => Promise.reject(new Error('502')));
    await expect(failing).rejects.toThrow('502');
    await expect(requests.beginFresh(other)).resolves.not.toBeNull();
    // Also when the note cannot be taken back.
    const broken = { answered: jest.fn(), failed: jest.fn().mockRejectedValue(new Error('database down')) };
    const claim = { request: 'x', askedAt: null };
    await expect(recorded(broken, claim, () => Promise.reject(new Error('503')))).rejects.toThrow('503');
    expect(broken.failed).toHaveBeenCalledWith(claim);
    expect(broken.answered).not.toHaveBeenCalled();
  });

  it('keeps the rules of the store in the record of the tests', async () => {
    let now = 0;
    const requests = new MemoryRequests(() => now);
    const first = (await requests.beginFresh(URL_A))!;
    // Under way: no second one, until the first is given up.
    await expect(requests.beginFresh(URL_A)).resolves.toBeNull();
    now += SOURCE_REQUEST_MS;
    const second = (await requests.beginFresh(URL_A))!;
    // The answer of the first leaves the note of the second.
    await requests.answered(first);
    await requests.failed(first);
    now += SOURCE_CACHE_MS - 1;
    await expect(requests.beginFresh(URL_A)).resolves.toBeNull();
    await requests.answered(second);
    now += SOURCE_CACHE_MS;
    await expect(requests.beginFresh(URL_A)).resolves.not.toBeNull();
    // A note of a URL nobody asked for is not there to take back.
    await requests.failed({ request: 'unknown', askedAt: '0#0' });
    await requests.answered({ request: 'other', askedAt: '0#0' });
    expect(requests.begun).toHaveLength(3);
    expect(new MemoryRequests()).toBeInstanceOf(MemoryRequests);
  });
});
