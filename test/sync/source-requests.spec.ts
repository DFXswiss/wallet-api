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
const BEGUN = new Date('2027-01-02T10:00:00.123Z');
const MS = `* interval '1 millisecond'`;

describe('the record of the requests to the price source', () => {
  it('names a URL by its SHA-256, so the table holds no address of the source', () => {
    expect(requestKey(URL_A)).toMatch(/^[0-9a-f]{64}$/);
    expect(requestKey(URL_A)).toBe(requestKey(new URL(URL_A.toString())));
    expect(requestKey(URL_A)).not.toBe(requestKey(new URL(`${URL_A}&x=1`)));
    // An unanswered request holds its URL for the time of a request and the lifetime of the cache after it.
    expect([SOURCE_CACHE_MS, SOURCE_REQUEST_MS]).toEqual([60_000, 80_000]);
  });

  it('notes each request before it is sent, and its end with the time of the database', async () => {
    const db = new RecordingDb((sql) =>
      sql.includes('"read_at"') ? [{ read_at: NOW }] : [{ begun_at: BEGUN, asked_at: ASKED }],
    );
    const requests = new SourceRequestStore(db);
    const claim = await requests.begin(URL_A);
    expect(claim).toEqual({ request: requestKey(URL_A), askedAt: ASKED, recorded: true, begunAt: BEGUN });
    // The clock of the database before the request is sent comes with the note, in the one statement.
    expect(db.calls[0].sql).toMatch(/^WITH n AS \(INSERT INTO "price_source_request"/);
    expect(db.calls[0].sql).toContain(
      'SELECT clock_timestamp() AS "begun_at", (SELECT n."asked_at" FROM n) AS "asked_at"',
    );
    // The note is taken only where none of a request under way is there, whatever was answered before.
    expect(db.calls[0].sql).toContain('INSERT INTO "price_source_request"');
    expect(db.calls[0].sql).toContain('ON CONFLICT ("request") DO UPDATE SET "asked_at" = EXCLUDED."asked_at"');
    expect(db.calls[0].sql).toContain(`WHERE (r."asked_at" IS NULL OR r."asked_at" <= clock_timestamp() - $2 ${MS})`);
    expect(db.calls[0].sql).not.toContain('answered_at');
    expect(db.calls[0].params).toEqual([requestKey(URL_A), SOURCE_REQUEST_MS]);
    await expect(requests.answered(claim, 'fresh')).resolves.toEqual(NOW);
    // The clock of the database, and only the own note is taken back: a later request keeps its own.
    expect(db.calls[1].sql).toContain('"answered_at" = CASE WHEN $3::boolean THEN clock_timestamp() ELSE');
    expect(db.calls[1].sql).toContain('CASE WHEN r."asked_at" = $2::timestamptz THEN NULL ELSE r."asked_at" END');
    expect(db.calls[1].params).toEqual([requestKey(URL_A), ASKED, true, SOURCE_CACHE_MS]);
    await requests.failed(claim);
    expect(db.calls[2].sql).toContain('SET "asked_at" = NULL WHERE "request" = $1 AND "asked_at" = $2::timestamptz');
    expect(db.calls[2].sql).not.toContain('answered_at');
    expect(db.calls[2].params).toEqual([requestKey(URL_A), ASKED]);
  });

  it('leaves the note of a request that is under way, and the request then has none of its own', async () => {
    const db = new RecordingDb((sql) =>
      sql.includes('"read_at"')
        ? [{ read_at: NOW.toISOString() }]
        : [{ begun_at: BEGUN.toISOString(), asked_at: null }],
    );
    const requests = new SourceRequestStore(db);
    const claim = await requests.begin(URL_A);
    // No note came back: the URL is held, and stays held. The request still knows when it was begun.
    expect(claim).toEqual({ request: requestKey(URL_A), askedAt: null, recorded: true, begunAt: BEGUN });
    // Its end is still recorded, and takes no note back: none is its own.
    await expect(requests.answered(claim, 'fresh')).resolves.toEqual(NOW);
    expect(db.calls[1].params).toEqual([requestKey(URL_A), null, true, SOURCE_CACHE_MS]);
    await requests.failed(claim);
    expect(db.calls).toHaveLength(2);
  });

  it('reads a hit at the time the cache was filled, and notes no answer for it', async () => {
    const db = new RecordingDb(() => [{ read_at: NOW }]);
    const requests = new SourceRequestStore(db);
    const claim = { request: requestKey(URL_A), askedAt: ASKED, recorded: true };
    await expect(requests.answered(claim, 'hit')).resolves.toEqual(NOW);
    const [{ sql, params }] = db.calls;
    expect(params).toEqual([requestKey(URL_A), ASKED, false, SOURCE_CACHE_MS]);
    // No answer is noted where none is there, and the noted one stays.
    expect(sql).toContain('VALUES ($1, CASE WHEN $3::boolean THEN clock_timestamp() END)');
    expect(sql).toContain('ELSE r."answered_at" END');
    // The last fresh answer, while the cache can still hold it: no other time stands in for it.
    expect(sql).toContain(`RETURNING CASE WHEN $3::boolean OR r."answered_at" > clock_timestamp() - $4 ${MS}`);
    expect(sql).toContain('THEN r."answered_at" END AS "read_at"');
    expect(sql).not.toContain('greatest(');
  });

  it('has no read time for a hit whose fill it did not note, and makes none up', async () => {
    // The database answers no time: no fresh answer of the URL is noted within the lifetime of the cache.
    const db = new RecordingDb(() => [{ read_at: null }]);
    const requests = new SourceRequestStore(db);
    const claim = { request: requestKey(URL_A), askedAt: ASKED, recorded: true };
    await expect(requests.answered(claim, 'hit')).resolves.toBeNull();
    // The request is ended in the record all the same.
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].params).toEqual([requestKey(URL_A), ASKED, false, SOURCE_CACHE_MS]);
  });

  it('decides and notes a fresh request in one statement, by the clock of the database', async () => {
    const rows: unknown[][] = [[{ begun_at: BEGUN, asked_at: ASKED }], [{ begun_at: BEGUN, asked_at: null }]];
    const db = new RecordingDb(() => rows.shift()!);
    const requests = new SourceRequestStore(db);
    const claim = { request: requestKey(URL_A), askedAt: ASKED, recorded: true, begunAt: BEGUN };
    await expect(requests.beginFresh(URL_A)).resolves.toEqual(claim);
    // No note came back: an answer is in the cache, or a request is under way.
    await expect(requests.beginFresh(URL_A)).resolves.toBeNull();
    const [{ sql, params }] = db.calls;
    expect(sql).toContain('ON CONFLICT ("request") DO UPDATE SET "asked_at" = EXCLUDED."asked_at"');
    expect(sql).toContain(`r."asked_at" <= clock_timestamp() - $2 ${MS}`);
    expect(sql).toContain(`r."answered_at" <= clock_timestamp() - $3 ${MS}`);
    expect(params).toEqual([requestKey(URL_A), SOURCE_REQUEST_MS, SOURCE_CACHE_MS]);
  });

  it('records nothing before the migration of the asset prices, and still reads the time of the database', async () => {
    const db = new RecordingDb(() => [{ now: NOW.toISOString() }]);
    const requests = new SourceRequestStore(db, { prices: async () => false });
    // Nothing is noted; the request only reads when it was begun.
    const none = { request: requestKey(URL_A), askedAt: null, recorded: false, begunAt: NOW };
    await expect(requests.begin(URL_A)).resolves.toEqual(none);
    await expect(requests.beginFresh(URL_A)).resolves.toEqual(none);
    await requests.failed(none);
    const clock = 'SELECT now() AS "now"';
    expect(db.calls.map((call) => call.sql)).toEqual([clock, clock]);
    await expect(requests.answered(none, 'fresh')).resolves.toEqual(NOW);
    // Nothing is noted, so nobody knows when a hit was read: it has no time, and the clock is not asked for one.
    await expect(requests.answered(none, 'hit')).resolves.toBeNull();
    expect(db.calls.map((call) => call.sql)).toEqual([clock, clock, clock]);
  });

  it('has no pause for the simulator, which has no cache, and reads the time of the database', async () => {
    const db = new RecordingDb(() => [{ now: NOW }]);
    const requests = new UncachedRequests(db);
    const claim = await requests.begin(URL_A);
    expect(claim).toEqual({ request: requestKey(URL_A), askedAt: null, recorded: false });
    await expect(requests.beginFresh(URL_A)).resolves.toEqual(claim);
    await expect(requests.beginFresh(URL_A)).resolves.toEqual(claim);
    await requests.failed();
    expect(db.calls).toEqual([]);
    await expect(requests.answered(claim, 'fresh')).resolves.toEqual(NOW);
    await expect(requests.answered(claim, 'hit')).resolves.toBeNull();
  });

  it('ends a request in the record whatever became of it, and tells the failure of the request', async () => {
    let now = NOW.getTime();
    const requests = new MemoryRequests(() => now);
    const sent = await recorded(requests, await requests.begin(URL_A), async () => {
      now += 700;
      return { body: 'body', cache: 'fresh' as const };
    });
    // The time the answer was read at, not the one the request began at.
    expect(sent).toEqual({ body: 'body', cache: 'fresh', readAt: new Date(NOW.getTime() + 700) });
    await expect(requests.beginFresh(URL_A)).resolves.toBeNull();
    // A hit is the answer of that read: it carries its time, however much later it comes.
    now += 30_000;
    const hit = await recorded(requests, await requests.begin(URL_A), async () => ({
      body: 'body',
      cache: 'hit' as const,
    }));
    expect(hit.readAt).toEqual(new Date(NOW.getTime() + 700));
    expect(hit.filledAfter).toBeUndefined();
    // A hit of a fill nobody noted has no read time. The cache that answered it was filled after the request was
    // begun less the lifetime of the cache, however long the answer took: that is told with it.
    now += SOURCE_CACHE_MS;
    const begunAt = now;
    const unread = await recorded(requests, await requests.begin(URL_A), async () => {
      now += 900;
      return { body: 'body', cache: 'hit' as const };
    });
    expect(unread).toEqual({
      body: 'body',
      cache: 'hit',
      readAt: null,
      filledAfter: new Date(begunAt - SOURCE_CACHE_MS),
    });
    // A request that does not know when it was begun (the simulator) tells no such time.
    const untimed = { answered: jest.fn().mockResolvedValue(null), failed: jest.fn() };
    const blind = { request: 'x', askedAt: null, recorded: false };
    await expect(recorded(untimed, blind, async () => ({ cache: 'hit' as const }))).resolves.toEqual({
      cache: 'hit',
      readAt: null,
    });
    // A failed request filled no cache: its note is taken back, and the failure is the one of the request.
    const other = new URL(`${URL_A}&x=1`);
    const failing = recorded(requests, await requests.begin(other), () => Promise.reject(new Error('502')));
    await expect(failing).rejects.toThrow('502');
    await expect(requests.beginFresh(other)).resolves.not.toBeNull();
    // Also when the note cannot be taken back.
    const broken = { answered: jest.fn(), failed: jest.fn().mockRejectedValue(new Error('database down')) };
    const claim = { request: 'x', askedAt: null, recorded: true };
    await expect(recorded(broken, claim, () => Promise.reject(new Error('503')))).rejects.toThrow('503');
    expect(broken.failed).toHaveBeenCalledWith(claim);
    expect(broken.answered).not.toHaveBeenCalled();
  });

  it('keeps the rules of the store in the record of the tests', async () => {
    let now = 0;
    const requests = new MemoryRequests(() => now);
    const first = (await requests.beginFresh(URL_A))!;
    // Under way: no second one, and a regular request leaves the note as it is.
    await expect(requests.beginFresh(URL_A)).resolves.toBeNull();
    const regular = await requests.begin(URL_A);
    expect(regular).toEqual({ request: requestKey(URL_A), askedAt: null, recorded: true, begunAt: new Date(0) });
    await requests.failed(regular);
    now += SOURCE_REQUEST_MS - 1;
    await expect(requests.beginFresh(URL_A)).resolves.toBeNull();
    // Given up: the time of a request and the lifetime of the cache after it.
    now += 1;
    const second = (await requests.beginFresh(URL_A))!;
    // The answer of the first leaves the note of the second.
    await requests.answered(first, 'fresh');
    await requests.failed(first);
    now += SOURCE_CACHE_MS - 1;
    await expect(requests.beginFresh(URL_A)).resolves.toBeNull();
    // A hit notes no answer: the cache is as old as it was.
    await expect(requests.answered(second, 'hit')).resolves.toEqual(new Date(SOURCE_REQUEST_MS));
    now += 1;
    // The cache has let the noted answer go: a hit from now on is of a fill nobody here noted, and has no time.
    await expect(requests.answered(await requests.begin(URL_A), 'hit')).resolves.toBeNull();
    await expect(requests.beginFresh(URL_A)).resolves.not.toBeNull();
    // A hit of a URL no answer is noted for was filled by another user of the proxy: no time either.
    now = 500_000;
    const unknown = { request: 'other', askedAt: '0#0', recorded: true };
    await expect(requests.answered(unknown, 'hit')).resolves.toBeNull();
    // A note of a URL nobody asked for is not there to take back.
    await requests.failed({ request: 'unknown', askedAt: '0#0', recorded: true });
    expect(requests.begun).toHaveLength(5);
    expect(new MemoryRequests()).toBeInstanceOf(MemoryRequests);
  });
});
