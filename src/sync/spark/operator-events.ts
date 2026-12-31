import {
  COUNTER_SWAPS,
  ClaimFetch,
  ClaimLeavesError,
  ClaimOperators,
  OPERATOR_HEADERS,
  RATE_LIMIT_CODES,
  grpcWebFrame,
  protoFields,
} from './claim-leaves';

/**
 * The events of the operators (docs/sync-service.md, "Events of the operators"): the coordinator's server stream
 * `subscribe_to_events`, one per open wallet, over the same transport and with the same operator session as the other
 * calls of `claim-leaves.ts`. It names every transfer of the wallet the moment the operators know it: what arrives, and
 * what leaves, also when another wallet with the same seed sent it.
 *
 * The stream repeats nothing: after `connected` it names only what happens from then on. Whoever follows it therefore
 * compares the wallet once after every `connected`.
 */

/** A transfer an event names. `type` and `status` are the numbers of `spark.TransferType` and `spark.TransferStatus`. */
export type TransferEvent = {
  kind: 'incoming' | 'outgoing';
  id: string;
  sats: number;
  type: number;
  status: number;
  /** When the operators created the transfer, in milliseconds; null when the event does not say. */
  createdAt: number | null;
};

/** `other` is an event of a kind this service does nothing for (a token transaction, or one added later). */
export type OperatorEvent = TransferEvent | { kind: 'connected' | 'heartbeat' | 'deposit' | 'other' };

export const SUBSCRIBE_TO_EVENTS_PATH = '/spark.SparkService/subscribe_to_events';

/** The coordinator sends a heartbeat every 5 s; a stream that is silent for this long is dead and opened again. */
export const EVENT_SILENCE_MS = 8_000;
/** The first event, `connected`, comes within a second: an attempt without it by now runs over a dead connection. */
export const EVENT_CONNECT_MS = 3_000;

/** The largest event that is read: one transfer with its leaves, as in `MAX_TRANSFER_ANSWER_BYTES`. */
export const MAX_EVENT_BYTES = 1024 * 1024;

/** `spark.TransferType` of the leaves a wallet gives away in a swap: `SWAP` and `PRIMARY_SWAP_V3`. */
const PRIMARY_SWAPS: ReadonlySet<number> = new Set([30, 4]);

/** A leaf swap changes the denominations of a wallet, never its balance: its two transfers are no payments. */
export const isSwap = (event: TransferEvent): boolean => PRIMARY_SWAPS.has(event.type) || COUNTER_SWAPS.has(event.type);

/** The payment method of the SDK for a transfer type: `PREIMAGE_SWAP` is a Lightning payment, `TRANSFER` a Spark one. */
export function eventMethod(event: TransferEvent): 'lightning' | 'spark' | undefined {
  return event.type === 0 ? 'lightning' : event.type === 2 ? 'spark' : undefined;
}

/**
 * What a transfer's status means for the sender: `pending` until the sender's keys are handed over
 * (`SENDER_INITIATED`, `SENDER_KEY_TWEAK_PENDING`, `SENDER_INITIATED_COORDINATOR`, `APPLYING_SENDER_KEY_TWEAK`),
 * `failed` once it expired or was returned, else `completed`: the receiver can claim it and the sender cannot take it
 * back.
 */
export function sendStatus(event: TransferEvent): 'pending' | 'completed' | 'failed' {
  if ([0, 1, 8, 11].includes(event.status)) {
    return 'pending';
  }
  return event.status === 6 || event.status === 7 ? 'failed' : 'completed';
}

/** The receiver can claim the transfer now (`SENDER_KEY_TWEAKED`), and has not begun to. */
export const isClaimable = (event: TransferEvent): boolean => event.status === 2;

const EVENT_KINDS: Record<number, 'incoming' | 'deposit' | 'connected' | 'outgoing' | 'heartbeat'> = {
  1: 'incoming',
  2: 'deposit',
  3: 'connected',
  4: 'outgoing',
  5: 'heartbeat',
};

/** `spark.SubscribeToEventsRequest`: the wallet's `identity_public_key` (10). */
export function eventsRequest(identityPublicKey: string): Buffer {
  const key = Buffer.from(identityPublicKey, 'hex');
  return Buffer.concat([Buffer.from([10 * 8 + 2, key.length]), key]);
}

/**
 * One `spark.SubscribeToEventsResponse`: `receiver_transfer` (1), `deposit` (2), `connected` (3), `sender_transfer` (4)
 * or `heartbeat` (5). A transfer event carries `transfer` (10) with `id` (1), `status` (4), `total_value` (5),
 * `created_time` (8) and `type` (10). Undefined for bytes that are no such message.
 */
export function operatorEvent(message: Buffer): OperatorEvent | undefined {
  const fields = protoFields(message);
  if (!fields) {
    return undefined;
  }
  const [[field, [event]] = [0, []]] = fields;
  const kind = EVENT_KINDS[field];
  if (kind !== 'incoming' && kind !== 'outgoing') {
    return { kind: kind ?? 'other' };
  }
  const transfer = protoFields(event)?.get(10)?.[0];
  const numbers = new Map<number, number>();
  const values = transfer && protoFields(transfer, numbers, { 1: 2, 4: 0, 5: 0, 8: 2, 10: 0 });
  const id = values?.get(1)?.[0].toString('utf8');
  if (!values || !id) {
    return undefined;
  }
  const created = new Map<number, number>();
  const time = values.get(8)?.[0];
  const seconds = time && protoFields(time, created, { 1: 0, 2: 0 }) ? created.get(1) : undefined;
  return {
    kind,
    id,
    sats: numbers.get(5) ?? 0,
    // A field that is 0 is left out of the message.
    type: numbers.get(10) ?? 0,
    status: numbers.get(4) ?? 0,
    createdAt: seconds === undefined ? null : seconds * 1000 + Math.floor((created.get(2) ?? 0) / 1e6),
  };
}

/** Follows the events of a wallet until the stream ends (resolves), breaks (throws) or `signal` is aborted (throws). */
export type FollowEvents = (
  identityPublicKey: string,
  signal: AbortSignal,
  onEvent: (event: OperatorEvent) => void,
) => Promise<void>;

/** The operator session of a wallet: its token, or undefined when there is none that is still valid. */
export type OperatorSessions = (identityPublicKey: string) => Promise<string | undefined>;

/**
 * Opens the stream of a wallet and hands over its events. Throws `ClaimLeavesError` with a short code: `no-session`,
 * `unreachable`, `silent` (no byte for `EVENT_SILENCE_MS`, none at all for `EVENT_CONNECT_MS`), `malformed`, or the
 * refusal (`grpc-…`, `http-…`).
 */
export function followEvents(
  operators: ClaimOperators,
  sessions: OperatorSessions,
  fetchImpl: ClaimFetch = (url, init) => fetch(url, init),
): FollowEvents {
  return async (identityPublicKey, signal, onEvent) => {
    const token = await sessions(identityPublicKey);
    if (token === undefined) {
      throw new ClaimLeavesError('no-session');
    }
    const silence = new AbortController();
    let timer = setTimeout(() => silence.abort(), EVENT_CONNECT_MS);
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => silence.abort(), EVENT_SILENCE_MS);
    };
    try {
      const response = await fetchImpl(`${operators.coordinator.address}${SUBSCRIBE_TO_EVENTS_PATH}`, {
        method: 'POST',
        headers: { ...OPERATOR_HEADERS, authorization: token },
        body: new Uint8Array(grpcWebFrame(eventsRequest(identityPublicKey))),
        redirect: 'error',
        signal: AbortSignal.any([signal, silence.signal]),
      });
      const status = response.headers.get('grpc-status');
      if (response.status !== 200 || (status !== null && status !== '0')) {
        void response.body?.cancel().catch(() => undefined);
        throw new ClaimLeavesError(response.status !== 200 ? `http-${response.status}` : `grpc-${status}`);
      }
      let rest = Buffer.alloc(0);
      for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
        heard();
        rest = Buffer.concat([rest, chunk]);
        while (rest.length >= 5) {
          const end = 5 + rest.readUInt32BE(1);
          if (end > MAX_EVENT_BYTES) {
            throw new ClaimLeavesError('malformed');
          }
          if (rest.length < end) {
            break;
          }
          const payload = rest.subarray(5, end);
          if (rest[0] & 0x80) {
            const code = /^grpc-status:\s*(\d+)\s*$/im.exec(payload.toString('latin1'))?.[1];
            if (code !== undefined && code !== '0') {
              throw new ClaimLeavesError(`grpc-${code}`);
            }
          } else {
            const event = operatorEvent(payload);
            if (!event) {
              throw new ClaimLeavesError('malformed');
            }
            onEvent(event);
          }
          rest = rest.subarray(end);
        }
      }
    } catch (error) {
      if (error instanceof ClaimLeavesError) {
        throw error;
      }
      throw new ClaimLeavesError(silence.signal.aborted ? 'silent' : 'unreachable');
    } finally {
      clearTimeout(timer);
    }
  };
}

/** A stream that lived this long was good: when it breaks, it is opened again without a wait but the spread. */
export const STABLE_STREAM_MS = 30_000;
/** The wait before the second attempt after a break; twice as long after each further one. */
export const RECONNECT_MS = 250;
/** The longest wait between two attempts: how late a wallet may notice that the operators answer again. */
export const RECONNECT_MAX_MS = 2_000;
/** The shortest wait after an answer that calls are limited. */
export const RECONNECT_LIMITED_MS = 30_000;
/**
 * A break may hit the streams of all wallets at once, so they come back spread over this time. A single one is late by
 * at most as much: with its connect and the quick comparison it still shows a change within a second.
 */
export const RECONNECT_SPREAD_MS = 200;

/**
 * How long to wait before the next attempt after `failures` attempts in a row that did not last. `random` (0 to 1)
 * spreads the attempts of many wallets: the first one over `RECONNECT_SPREAD_MS`, a later one by up to half of its wait,
 * which it shortens, and after an answer that calls are limited lengthens.
 */
export function reconnectDelayMs(failures: number, code: string, random: number): number {
  const spread = (ms: number) => Math.round(ms * random);
  if (RATE_LIMIT_CODES.has(code)) {
    return RECONNECT_LIMITED_MS + spread(RECONNECT_LIMITED_MS / 2);
  }
  if (failures === 0) {
    return spread(RECONNECT_SPREAD_MS);
  }
  const waitMs = Math.min(RECONNECT_MS * 2 ** (failures - 1), RECONNECT_MAX_MS);
  return waitMs - spread(waitMs / 2);
}

export type EventStreamHandlers = {
  /** The stream is open: from now on it names every change. */
  connected: () => void;
  event: (event: TransferEvent | { kind: 'deposit' }) => void;
  /** The stream broke or could not be opened; it is opened again by itself. `code` ends it, `ended` a plain end. */
  lost: (code: string) => void;
};

/** Resolves after `ms`, or at once when `signal` is aborted. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });

/** Keeps the event stream of one wallet open until it is stopped. */
export class EventStream {
  /** Since when the stream is open without a break, on the clock `now`; null while it is not. */
  connectedSince: number | null = null;
  private readonly controller = new AbortController();

  constructor(
    private readonly follow: FollowEvents,
    private readonly identityPublicKey: string,
    private readonly handlers: EventStreamHandlers,
    private readonly now: () => number,
    private readonly random: () => number,
  ) {}

  start(): void {
    void this.run();
  }

  stop(): void {
    this.controller.abort();
    this.connectedSince = null;
  }

  private async run(): Promise<void> {
    const { signal } = this.controller;
    let failures = 0;
    while (!signal.aborted) {
      let code = 'ended';
      try {
        await this.follow(this.identityPublicKey, signal, (event) => {
          if (!signal.aborted) {
            this.take(event);
          }
        });
      } catch (error) {
        code = error instanceof ClaimLeavesError ? error.code : 'unknown';
      }
      if (signal.aborted) {
        return;
      }
      const lasted = this.connectedSince !== null && this.now() - this.connectedSince >= STABLE_STREAM_MS;
      this.connectedSince = null;
      failures = lasted ? 0 : failures + 1;
      this.handlers.lost(code);
      const waitMs = reconnectDelayMs(failures, code, this.random());
      if (waitMs > 0) {
        await pause(waitMs, signal);
      }
    }
  }

  private take(event: OperatorEvent): void {
    if (event.kind === 'connected') {
      this.connectedSince = this.now();
      this.handlers.connected();
    } else if (event.kind === 'incoming' || event.kind === 'outgoing' || event.kind === 'deposit') {
      this.handlers.event(event as TransferEvent | { kind: 'deposit' });
    }
  }
}
