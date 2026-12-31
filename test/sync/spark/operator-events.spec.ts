import { ClaimLeavesError, grpcWebFrame } from '../../../src/sync/spark/claim-leaves';
import {
  EVENT_CONNECT_MS,
  EVENT_SILENCE_MS,
  EventStream,
  FollowEvents,
  MAX_EVENT_BYTES,
  OperatorEvent,
  RECONNECT_LIMITED_MS,
  RECONNECT_MAX_MS,
  RECONNECT_MS,
  STABLE_STREAM_MS,
  SUBSCRIBE_TO_EVENTS_PATH,
  TransferEvent,
  eventMethod,
  eventsRequest,
  followEvents,
  isClaimable,
  isSwap,
  operatorEvent,
  reconnectDelayMs,
  sendStatus,
} from '../../../src/sync/spark/operator-events';

/** The events of the operators (docs/sync-service.md, "Events of the operators"); every message is built by hand. */

const IDENTITY = `02${'ab'.repeat(32)}`;
const TRANSFER = '019c5a1e-3d2b-7a90-8f4e-6b1c2d3e4f50';
const CREATED_SECONDS = 1_800_000_000;

function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    out.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  return Buffer.from([...out, rest]);
}
const field = (number: number, value: Buffer | string) =>
  Buffer.concat([varint(number * 8 + 2), varint(value.length), Buffer.from(value as string)]);
const number = (fieldNumber: number, value: number) => Buffer.concat([varint(fieldNumber * 8), varint(value)]);

/** `spark.Transfer` as an event carries it. */
const transfer = (...fields: Buffer[]) =>
  Buffer.concat([field(1, TRANSFER), field(2, Buffer.alloc(33, 2)), field(7, 'a leaf'), ...fields]);
const event = (kind: number, message: Buffer) => field(kind, field(10, message));
const full = transfer(
  number(4, 2),
  number(5, 700),
  field(8, Buffer.concat([number(1, CREATED_SECONDS), number(2, 123_999_999)])),
  number(10, 2),
);
const CONNECTED = field(3, '');
const HEARTBEAT = field(5, '');

const of = (overrides: Partial<TransferEvent>): TransferEvent => ({
  kind: 'incoming',
  id: TRANSFER,
  sats: 1,
  type: 2,
  status: 2,
  createdAt: null,
  ...overrides,
});

describe('operatorEvent', () => {
  it('reads what arrives and what leaves', () => {
    const read = { id: TRANSFER, sats: 700, type: 2, status: 2, createdAt: CREATED_SECONDS * 1000 + 123 };
    expect(operatorEvent(event(1, full))).toEqual({ kind: 'incoming', ...read });
    expect(operatorEvent(event(4, full))).toEqual({ kind: 'outgoing', ...read });
  });

  it('reads the numbers a message leaves out as 0, and a transfer without a readable time', () => {
    const bare = { kind: 'incoming', id: TRANSFER, sats: 0, type: 0, status: 0, createdAt: null };
    expect(operatorEvent(event(1, transfer()))).toEqual(bare);
    expect(operatorEvent(event(1, transfer(field(8, Buffer.from([0x08])))))).toEqual(bare);
    expect(operatorEvent(event(1, transfer(field(8, number(1, 5)))))).toEqual({ ...bare, createdAt: 5000 });
  });

  it('names the other events, also one it does not know and an empty one', () => {
    expect(operatorEvent(CONNECTED)).toEqual({ kind: 'connected' });
    expect(operatorEvent(HEARTBEAT)).toEqual({ kind: 'heartbeat' });
    expect(operatorEvent(field(2, 'deposit'))).toEqual({ kind: 'deposit' });
    expect(operatorEvent(field(6, 'token'))).toEqual({ kind: 'other' });
    expect(operatorEvent(Buffer.alloc(0))).toEqual({ kind: 'other' });
  });

  it.each([
    ['bytes that are no message', Buffer.from([0x0a, 0x09])],
    ['an event without a transfer', field(1, number(1, 1))],
    ['an event that is no message', field(1, Buffer.from([0x0a, 0x09]))],
    ['a transfer that is no message', event(1, Buffer.from([0x0a, 0x09]))],
    ['a transfer without an id', event(1, number(5, 7))],
    ['a status with a length', event(1, transfer(field(4, 'x')))],
  ])('reads nothing from %s', (_label, message) => {
    expect(operatorEvent(message)).toBeUndefined();
  });
});

describe('what a transfer means', () => {
  it('tells a leaf swap from a payment, and Lightning from Spark', () => {
    expect([30, 40, 4, 5].map((type) => isSwap(of({ type })))).toEqual([true, true, true, true]);
    expect([0, 1, 2, 3].map((type) => isSwap(of({ type })))).toEqual([false, false, false, false]);
    expect([0, 2, 1, 3].map((type) => eventMethod(of({ type })))).toEqual(['lightning', 'spark', undefined, undefined]);
  });

  it('names the outcome for the sender by status, and what the receiver can claim', () => {
    const status = (value: number) => sendStatus(of({ kind: 'outgoing', status: value }));
    expect([0, 1, 8, 11].map(status)).toEqual(Array(4).fill('pending'));
    expect([6, 7].map(status)).toEqual(['failed', 'failed']);
    expect([2, 3, 4, 5, 9, 10].map(status)).toEqual(Array(6).fill('completed'));
    expect([0, 1, 2, 3, 5].filter((value) => isClaimable(of({ status: value })))).toEqual([2]);
  });
});

describe('followEvents', () => {
  const OPERATORS = {
    coordinator: { address: 'https://0.operator.example', identityPublicKey: `03${'c0'.repeat(32)}` },
    network: 1,
  };
  const trailer = (text: string) => {
    const frame = grpcWebFrame(Buffer.from(text, 'latin1'));
    frame[0] = 0x80;
    return frame;
  };

  /** A stream whose chunks the test sends, and what became of the call. */
  function open(init: ResponseInit = {}, token: string | undefined = 'session-token') {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = jest.fn();
    const body = new ReadableStream<Uint8Array>({ start: (controller) => void (source = controller), cancel });
    const fetchImpl = jest.fn(async (_url: string, options: RequestInit) => {
      // As the real one: a call whose signal is aborted already is never made.
      options.signal?.throwIfAborted();
      options.signal?.addEventListener('abort', () => source.error(new Error('aborted')));
      return new Response(body, init);
    });
    const sessions = jest.fn(async () => token);
    const events: OperatorEvent[] = [];
    const stop = new AbortController();
    const ended = followEvents(OPERATORS, sessions, fetchImpl)(IDENTITY, stop.signal, (each) => events.push(each)).then(
      () => 'ended',
      (error: unknown) => (error instanceof ClaimLeavesError ? error.code : `threw ${String(error)}`),
    );
    return { fetchImpl, sessions, events, stop, ended, cancel, send: (bytes: Buffer) => source.enqueue(bytes), source };
  }

  it('asks the coordinator with the session of the wallet, and hands over each event as it arrives', async () => {
    const { fetchImpl, sessions, events, ended, send, source } = open();
    send(grpcWebFrame(CONNECTED));
    // An event split over two chunks, and two in one.
    const message = grpcWebFrame(event(1, full));
    send(message.subarray(0, 3));
    send(message.subarray(3, 20));
    send(Buffer.concat([message.subarray(20), grpcWebFrame(HEARTBEAT), grpcWebFrame(field(6, 'x'))]));
    send(trailer('grpc-status:0\r\n'));
    source.close();
    expect(await ended).toBe('ended');
    expect(events.map(({ kind }) => kind)).toEqual(['connected', 'incoming', 'heartbeat', 'other']);
    expect(sessions).toHaveBeenCalledWith(IDENTITY, expect.any(AbortSignal));
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://0.operator.example${SUBSCRIBE_TO_EVENTS_PATH}`);
    expect(SUBSCRIBE_TO_EVENTS_PATH).toBe('/spark.SparkService/subscribe_to_events');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'session-token' } });
    // Field 10 with the 33 bytes of the key.
    expect(eventsRequest(IDENTITY).toString('hex')).toBe(`5221${IDENTITY}`);
    expect(Buffer.from(init.body as Uint8Array)).toEqual(grpcWebFrame(eventsRequest(IDENTITY)));
  });

  it('asks nobody without a session', async () => {
    const fetchImpl = jest.fn();
    await expect(
      followEvents(OPERATORS, async () => undefined, fetchImpl)(
        IDENTITY,
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: 'no-session' });
    expect(fetchImpl).not.toHaveBeenCalled();
    // An error of the storage is no outage of the coordinator.
    const failed = new Error('storage down');
    await expect(
      followEvents(OPERATORS, () => Promise.reject(failed), fetchImpl)(
        IDENTITY,
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toBe(failed);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // Regression: the read of the session had no limit, so a stalled one kept the stream closed for good.
  it('ends a stalled read of the session within the time of a connect, and connects with the next attempt', async () => {
    jest.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const sessions = jest.fn((_identity: string, signal: AbortSignal) => {
        signals.push(signal);
        return signals.length === 1 ? new Promise<undefined>(() => undefined) : Promise.resolve('session-token');
      });
      const body = new ReadableStream<Uint8Array>({ start: (source) => source.enqueue(grpcWebFrame(CONNECTED)) });
      const fetchImpl = jest.fn(async () => new Response(body));
      const handlers = { connected: jest.fn(), event: jest.fn(), lost: jest.fn() };
      const stream = new EventStream(
        followEvents(OPERATORS, sessions, fetchImpl),
        IDENTITY,
        handlers,
        () => Date.now(),
        () => 1,
        () => 1,
      );
      stream.start();
      await jest.advanceTimersByTimeAsync(EVENT_CONNECT_MS - 1);
      expect(handlers.lost).not.toHaveBeenCalled();
      expect(signals[0].aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(handlers.lost.mock.calls).toEqual([['session-timeout']]);
      // The read ends too, and gives back its connection.
      expect(signals[0].aborted).toBe(true);
      expect(fetchImpl).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(RECONNECT_MS);
      expect(sessions).toHaveBeenCalledTimes(2);
      expect(handlers.connected).toHaveBeenCalledTimes(1);
      stream.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each<[string, ResponseInit, string]>([
    ['an HTTP error', { status: 503 }, 'http-503'],
    ['a refusal in the headers', { headers: { 'grpc-status': '16' } }, 'grpc-16'],
  ])('ends with %s, without reading a body', async (_label, init, code) => {
    const { ended, cancel } = open(init);
    // The connection may be gone already.
    cancel.mockRejectedValueOnce(new Error('terminated'));
    expect(await ended).toBe(code);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('takes a refusal without a body, an answer without one, and the network of the process', async () => {
    const follow = (response: Response) =>
      followEvents(
        OPERATORS,
        async () => 't',
        async () => response,
      )(IDENTITY, new AbortController().signal, () => undefined);
    await expect(follow(new Response(null, { status: 502 }))).rejects.toMatchObject({ code: 'http-502' });
    await expect(follow(new Response(null, { headers: { 'grpc-status': '0' } }))).resolves.toBeUndefined();
    const network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    try {
      await expect(
        followEvents(OPERATORS, async () => 't')(IDENTITY, new AbortController().signal, () => undefined),
      ).rejects.toMatchObject({ code: 'unreachable' });
      expect(network).toHaveBeenCalledTimes(1);
    } finally {
      network.mockRestore();
    }
  });

  it('ends with the refusal of the trailer, an unreadable event, one that is too large, and a broken connection', async () => {
    const refused = open();
    refused.send(trailer('grpc-status: 14\r\n'));
    expect(await refused.ended).toBe('grpc-14');
    const unreadable = open();
    unreadable.send(grpcWebFrame(Buffer.from([0x0a, 0x09])));
    expect(await unreadable.ended).toBe('malformed');
    const large = open();
    const head = Buffer.alloc(5);
    head.writeUInt32BE(MAX_EVENT_BYTES, 1);
    large.send(head);
    expect(await large.ended).toBe('malformed');
    const broken = open();
    broken.source.error(new Error('terminated'));
    expect(await broken.ended).toBe('unreachable');
    const stopped = open();
    stopped.stop.abort();
    expect(await stopped.ended).toBe('unreachable');
  });

  it('ends a stream that is silent for longer than a heartbeat, counted from the last byte, and earlier before the first', async () => {
    jest.useFakeTimers();
    try {
      const dead = open();
      await jest.advanceTimersByTimeAsync(EVENT_CONNECT_MS);
      expect(await dead.ended).toBe('silent');
      expect(EVENT_CONNECT_MS).toBe(3_000);
      const { events, ended, send } = open();
      await jest.advanceTimersByTimeAsync(EVENT_CONNECT_MS - 1);
      send(grpcWebFrame(CONNECTED));
      await jest.advanceTimersByTimeAsync(EVENT_SILENCE_MS - 1);
      expect(events).toHaveLength(1);
      const done = jest.fn();
      void ended.then(done);
      await jest.advanceTimersByTimeAsync(0);
      expect(done).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(await ended).toBe('silent');
      expect(EVENT_SILENCE_MS).toBe(8_000);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('EventStream', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('waits longer after each attempt that did not last, and long after an answer that calls are limited', () => {
    expect([0, 1, 2, 3, 6, 7, 50].map((failures) => reconnectDelayMs(failures, 'unreachable', 1, 1))).toEqual([
      0,
      RECONNECT_MS,
      2 * RECONNECT_MS,
      4 * RECONNECT_MS,
      RECONNECT_MAX_MS,
      RECONNECT_MAX_MS,
      RECONNECT_MAX_MS,
    ]);
    expect(reconnectDelayMs(0, 'grpc-8', 0, 1)).toBe(RECONNECT_LIMITED_MS);
    expect(reconnectDelayMs(50, 'http-429', 0, 1)).toBe(RECONNECT_LIMITED_MS);
  });

  // Regression: the spread was 200 ms for any number of wallets, so 200 of them came back at 1000 connects a second.
  it('spreads the attempts over 10 ms for each wallet that is open besides, and opens a wallet that is alone at once', () => {
    const delays = (failures: number, wallets: number) =>
      [0, 0.5, 1].map((random) => reconnectDelayMs(failures, 'unreachable', random, wallets));
    // The last wallet may have closed while its stream ended.
    expect([delays(0, 0), delays(0, 1)]).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect(delays(0, 2)).toEqual([0, 5, 10]);
    expect(delays(0, 200)).toEqual([0, 995, 1990]);
    // A later attempt: half of its wait, and the longer one of the other half and the spread.
    expect(delays(1, 1)).toEqual([125, 188, 250]);
    expect(delays(1, 200)).toEqual([125, 1120, 2115]);
    expect(delays(50, 200)).toEqual([1000, 1995, 2990]);
    expect(reconnectDelayMs(0, 'grpc-8', 1, 200)).toBe(1.5 * RECONNECT_LIMITED_MS);
  });

  function stream() {
    const calls: { say: (event: OperatorEvent) => void; end: (error?: unknown) => void }[] = [];
    const follow: FollowEvents = (_identity, _signal, onEvent) =>
      new Promise((resolve, reject) => {
        calls.push({ say: onEvent, end: (error) => (error ? reject(error) : resolve()) });
      });
    const handlers = { connected: jest.fn(), event: jest.fn(), lost: jest.fn() };
    const events = new EventStream(
      follow,
      IDENTITY,
      handlers,
      () => Date.now(),
      () => 1,
      () => 1,
    );
    events.start();
    return { calls, handlers, events, settle: () => jest.advanceTimersByTimeAsync(0) };
  }

  it('hands over connects, transfers and deposits, and knows since when it is open', async () => {
    const { calls, handlers, events } = stream();
    expect(events.connectedSince).toBeNull();
    calls[0].say({ kind: 'connected' });
    expect(events.connectedSince).toBe(Date.now());
    expect(handlers.connected).toHaveBeenCalledTimes(1);
    const sent = of({ kind: 'outgoing' });
    for (const each of [{ kind: 'heartbeat' }, { kind: 'other' }, of({}), sent, { kind: 'deposit' }] as const) {
      calls[0].say(each);
    }
    expect(handlers.event.mock.calls).toEqual([[of({})], [sent], [{ kind: 'deposit' }]]);
  });

  it('opens a stream that lasted again at once, and one that did not after a wait', async () => {
    const { calls, handlers, events, settle } = stream();
    calls[0].say({ kind: 'connected' });
    await jest.advanceTimersByTimeAsync(STABLE_STREAM_MS);
    calls[0].end();
    await settle();
    expect(handlers.lost).toHaveBeenLastCalledWith('ended');
    expect(events.connectedSince).toBeNull();
    expect(calls).toHaveLength(2);
    calls[1].end(new ClaimLeavesError('unreachable'));
    await settle();
    expect(handlers.lost).toHaveBeenLastCalledWith('unreachable');
    await jest.advanceTimersByTimeAsync(RECONNECT_MS - 1);
    expect(calls).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    // Connected, but not for long: the wait goes on growing.
    calls[2].say({ kind: 'connected' });
    calls[2].end(new Error('storage down'));
    await settle();
    expect(handlers.lost).toHaveBeenLastCalledWith('unknown');
    await jest.advanceTimersByTimeAsync(2 * RECONNECT_MS - 1);
    expect(calls).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(4);
  });

  it('hands over nothing and opens nothing once it is stopped, also while it waits', async () => {
    const { calls, handlers, events, settle } = stream();
    events.stop();
    calls[0].say({ kind: 'connected' });
    calls[0].end(new ClaimLeavesError('unreachable'));
    await settle();
    expect(handlers.connected).not.toHaveBeenCalled();
    expect(handlers.lost).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);

    const waiting = stream();
    waiting.calls[0].end(new ClaimLeavesError('unreachable'));
    await waiting.settle();
    waiting.events.stop();
    await jest.advanceTimersByTimeAsync(RECONNECT_MAX_MS);
    expect(waiting.calls).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
