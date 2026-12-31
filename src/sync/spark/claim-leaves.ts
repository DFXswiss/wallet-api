import type { QueryResultRow } from 'pg';
import { MAX_CONTEXT_TX_BYTES, SignLeaf } from './sign-context';

/**
 * The leaves of a pending transfer, for the sign context of a claim (docs/spark-spike.md, section 6.3). A claim brings
 * leaves the wallet does not hold yet, so they are not in the SDK's leaf store, and SDK 0.28.3 hands them to nothing
 * outside itself. The sync service therefore asks for them where the SDK got them: the coordinator of the wallet's
 * operators, with the call the SDK makes for one transfer (`query_all_transfers` with the transfer's id,
 * `TransferService::query_transfer`), over the SDK's own transport in Node (gRPC-web over `fetch`), and with the
 * operator session the SDK instance of that wallet already holds (`brz_sessions` of its Postgres storage: the token
 * the device's login signature bought). No credential of its own, no login of its own, and nothing is written.
 *
 * The same reader answers whether a transfer waits for the wallet at all (`waiting`, `query_pending_transfers`): the
 * check that decides when a wallet is synced (`incoming-checks.ts`). And it answers the wallet's balance
 * (`balance`, `query_balance`), which the sync service stores right after an event (`operator-events.ts`), and its last
 * transfers (`recent`, `query_all_transfers`), which tell what happened while no event could come.
 *
 * What comes back is data the device checks again: it rebuilds the refunds from these bytes and signs only hashes it
 * computed. A wrong answer, or a wrong reading of it, yields a refused signature. So nothing here is a security
 * check; the reader is strict only so that a malformed answer is no context instead of a wrong one.
 */

/** Where an operator is reached and who it is, as the SDK's configuration names it. */
export type OperatorEndpoint = { address: string; identityPublicKey: string };

/** What a claim leaf source needs of the SDK configuration: the coordinator and the network's number in the protocol. */
export type ClaimOperators = { coordinator: OperatorEndpoint; network: number };

/** `spark.Network` of the operators' protocol, by the SDK's network name. */
const PROTO_NETWORKS: Record<string, number> = { mainnet: 1, regtest: 2 };

const PUBLIC_KEY = /^0[23][0-9a-f]{64}$/;
const TRANSFER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The coordinator of the operators the SDK instance is built with, from its configuration (`Config.sparkConfig` of
 * SDK 0.28.3: `coordinatorIdentifier` and `signingOperators` with `identifier`, `address` and `identityPublicKey`),
 * and the network. Undefined for a configuration of another shape, an address that is no `http(s)` URL, or a network
 * the protocol has no number for: no operator is asked then.
 */
export function claimOperators(config: unknown): ClaimOperators | undefined {
  const spark = isRecord(config) ? config.sparkConfig : undefined;
  const operators = isRecord(spark) && Array.isArray(spark.signingOperators) ? spark.signingOperators : [];
  const network = PROTO_NETWORKS[String((config as { network?: unknown } | null)?.network)];
  const coordinator = operators.find(
    (operator) =>
      isRecord(operator) && operator.identifier === (spark as Record<string, unknown>).coordinatorIdentifier,
  ) as Record<string, unknown> | undefined;
  const { address, identityPublicKey } = coordinator ?? {};
  if (network === undefined || typeof address !== 'string' || typeof identityPublicKey !== 'string') {
    return undefined;
  }
  if (!/^https?:\/\/[^\s/?#]+\/?$/.test(address) || !PUBLIC_KEY.test(identityPublicKey)) {
    return undefined;
  }
  return { coordinator: { address: address.replace(/\/$/, ''), identityPublicKey }, network };
}

// --- The operators' protocol, as far as it is read here (spark.proto of SDK 0.28.3) ---------------------------------

function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    out.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return Buffer.from(out);
}

const bytesField = (field: number, value: Buffer) =>
  Buffer.concat([varint(field * 8 + 2), varint(value.length), value]);

/**
 * `spark.TransferFilter` for transfers of the wallet by their ids: `sender_or_receiver_identity_public_key` (60), `transfer_ids`
 * (3) and `network` (4), the filter of the SDK's own `query_transfer`.
 */
export function transferFilter(identityPublicKey: string, transferIds: readonly string[], network: number): Buffer {
  return Buffer.concat([
    ...transferIds.map((id) => bytesField(3, Buffer.from(id, 'utf8'))),
    varint(4 * 8),
    varint(network),
    bytesField(60, Buffer.from(identityPublicKey, 'hex')),
  ]);
}

/** The most waiting transfers one check reads: whether one waits is the question, not how many. */
export const WAITING_PAGE = 10;

/**
 * `spark.TransferFilter` for the transfers that wait for the wallet: `receiver_identity_public_key` (1), `network` (4)
 * and `limit` (40), the filter with which the SDK's own claim looks for them (`query_claimable_receiver_transfers`).
 */
export function waitingFilter(identityPublicKey: string, network: number): Buffer {
  return Buffer.concat([
    bytesField(1, Buffer.from(identityPublicKey, 'hex')),
    varint(4 * 8),
    varint(network),
    varint(40 * 8),
    varint(WAITING_PAGE),
  ]);
}

/** A message in a gRPC-web frame: flag 0, the length in four bytes, the message. */
export function grpcWebFrame(message: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(message.length, 1);
  return Buffer.concat([head, message]);
}

/**
 * The messages of a gRPC-web body and its `grpc-status` trailer (a frame with flag 0x80), or undefined for a body
 * that is no sequence of whole frames.
 */
export function grpcWebFrames(body: Buffer): { messages: Buffer[]; status: string | undefined } | undefined {
  const messages: Buffer[] = [];
  let status: string | undefined;
  for (let offset = 0; offset < body.length;) {
    if (offset + 5 > body.length) {
      return undefined;
    }
    const end = offset + 5 + body.readUInt32BE(offset + 1);
    if (end > body.length) {
      return undefined;
    }
    const payload = body.subarray(offset + 5, end);
    if (body[offset] & 0x80) {
      status = /^grpc-status:\s*(\d+)\s*$/im.exec(payload.toString('latin1'))?.[1];
    } else {
      messages.push(payload);
    }
    offset = end;
  }
  return { messages, status };
}

/**
 * The length-delimited fields of a protobuf message, by field number, in their order; every other field is skipped,
 * except that the last value of each varint field is put into `numbers` when it is given.
 * Undefined for bytes that are no message (a field that runs past the end, a wire type that does not exist, the field
 * number 0), and for a field of another wire type than `wireTypes` names for its number.
 */
export function protoFields(
  message: Buffer,
  numbers?: Map<number, number>,
  wireTypes: Record<number, number> = {},
): Map<number, Buffer[]> | undefined {
  const fields = new Map<number, Buffer[]>();
  let offset = 0;
  const readVarint = (): number | undefined => {
    let value = 0;
    for (let shift = 0; offset < message.length && shift < 10; shift++) {
      const byte = message[offset++];
      value += (byte & 0x7f) * 2 ** (7 * shift);
      if (byte < 0x80) {
        return value;
      }
    }
    return undefined;
  };
  while (offset < message.length) {
    const key = readVarint();
    if (key === undefined) {
      return undefined;
    }
    const type = key % 8;
    // No field has the number 0.
    if (key < 8 || (wireTypes[Math.floor(key / 8)] ?? type) !== type) {
      return undefined;
    }
    if (type === 0) {
      const value = readVarint();
      if (value === undefined) {
        return undefined;
      }
      numbers?.set(Math.floor(key / 8), value);
    } else if (type === 1 || type === 5) {
      offset += type === 1 ? 8 : 4;
    } else if (type === 2) {
      const length = readVarint();
      if (length === undefined || offset + length > message.length) {
        return undefined;
      }
      const field = Math.floor(key / 8);
      fields.set(field, [...(fields.get(field) ?? []), message.subarray(offset, offset + length)]);
      offset += length;
    } else {
      return undefined;
    }
    if (offset > message.length) {
      return undefined;
    }
  }
  return fields;
}

/**
 * The sequence of input 0 of a raw transaction, with or without witness data; undefined for bytes that end before
 * it. This is the one number read out of a transaction here: the refund a claim counts from is handed over as its
 * sequence, not as bytes.
 */
export function firstInputSequence(tx: Buffer): number | undefined {
  // Version, then the marker 00 and flag 01 of a transaction with witness data, then the number of inputs.
  let offset = tx.length > 5 && tx[4] === 0 && tx[5] === 1 ? 6 : 4;
  if (tx.length <= offset || tx[offset] === 0 || tx[offset] >= 0xfd) {
    return undefined;
  }
  // The outpoint, then the length of the script (one byte, or `fd` and two) and the script.
  offset += 1 + 36;
  if (tx.length <= offset) {
    return undefined;
  }
  let script = tx[offset++];
  if (script === 0xfd && tx.length >= offset + 2) {
    script = tx.readUInt16LE(offset);
    offset += 2;
  } else if (script >= 0xfd) {
    return undefined;
  }
  offset += script;
  return tx.length >= offset + 4 ? tx.readUInt32LE(offset) : undefined;
}

const first = (fields: Map<number, Buffer[]> | undefined, field: number) => fields?.get(field)?.[0];

/**
 * The context entry of one `spark.TransferLeaf`, by the id of its leaf: `leaf` (1) is the `TreeNode` with `id` (1),
 * `node_tx` (5), `verifying_public_key` (8) and `direct_tx` (16); `intermediate_refund_tx` (4) is the refund the
 * sender signed to the receiver, whose input 0 carries the sequence a claim counts from (the SDK claims with exactly
 * this transaction as the leaf's refund). Undefined when a field the device needs is missing or not of its form.
 */
export function transferLeaf(message: Buffer): SignLeaf | undefined {
  const fields = protoFields(message);
  const node = protoFields(first(fields, 1) ?? Buffer.alloc(0));
  const leafId = first(node, 1)?.toString('utf8');
  const nodeTx = first(node, 5);
  const directTx = first(node, 16);
  const verifyingKey = first(node, 8)?.toString('hex');
  const refund = first(fields, 4);
  const refundSequence = refund && firstInputSequence(refund);
  const fits = (tx: Buffer) => tx.length > 0 && tx.length <= MAX_CONTEXT_TX_BYTES;
  if (!leafId || !nodeTx || !fits(nodeTx) || refundSequence === undefined || !PUBLIC_KEY.test(verifyingKey ?? '')) {
    return undefined;
  }
  // An absent `direct_tx` arrives as no field or as empty bytes: a leaf without one.
  if (directTx && directTx.length > MAX_CONTEXT_TX_BYTES) {
    return undefined;
  }
  return {
    leafId,
    nodeTx: nodeTx.toString('hex'),
    ...(directTx && directTx.length > 0 ? { directTx: directTx.toString('hex') } : {}),
    refundSequence,
    verifyingKey: verifyingKey as string,
  };
}

/**
 * The leaves of the transfer `transferId` in a `spark.QueryTransfersResponse`, by leaf id: `transfers` (1), of each
 * `id` (1) and `leaves` (7). Leaves the reader cannot map are left out, so a claim that names one gets no context.
 */
export function transferLeaves(response: Buffer, transferId: string): Map<string, SignLeaf> {
  const leaves = new Map<string, SignLeaf>();
  for (const transfer of protoFields(response)?.get(1) ?? []) {
    const fields = protoFields(transfer);
    if (first(fields, 1)?.toString('utf8') !== transferId) {
      continue;
    }
    for (const message of fields?.get(7) ?? []) {
      const leaf = transferLeaf(message);
      if (leaf) {
        leaves.set(leaf.leafId, leaf);
      }
    }
  }
  return leaves;
}

/** `spark.TransferType` of the leaves a service provider sends back in a swap: `COUNTER_SWAP` and `COUNTER_SWAP_V3`. */
export const COUNTER_SWAPS: ReadonlySet<number | undefined> = new Set([40, 5]);

/** How old a counter swap must be before the SDK's sync claims it (`COUNTER_SWAP_CLAIM_GRACE_PERIOD_SECS`). */
export const COUNTER_SWAP_GRACE_SECONDS = 300;

/** `spark.TransferStatus` of a transfer the receiver can claim and has not begun to (`SENDER_KEY_TWEAKED`). */
export const TRANSFER_CLAIMABLE = 2;

/**
 * The ids of the transfers a sync would claim now, what each is worth in sats, those of them nobody has begun to claim
 * (`TRANSFER_CLAIMABLE`), and whether the operators may hold more than the answer names.
 */
export type WaitingTransfers = {
  ids: string[];
  sats?: ReadonlyMap<string, number>;
  claimable?: ReadonlySet<string>;
  more: boolean;
};

/**
 * The transfers in a `spark.QueryTransfersResponse` a sync would claim at `nowMs`: `transfers` (1), of each `id` (1),
 * `status` (4), `total_value` (5), `created_time` (8, its `seconds` are 1) and `type` (10). A young counter swap is left
 * out, as the SDK's sync leaves it to the swap that runs. Undefined when the answer, or one transfer in it, cannot be
 * read.
 */
export function waitingTransfers(response: Buffer, nowMs: number): WaitingTransfers | undefined {
  const answer = protoFields(response, undefined, { 1: 2 });
  if (!answer) {
    return undefined;
  }
  const transfers = answer.get(1) ?? [];
  const ids: string[] = [];
  const sats = new Map<string, number>();
  const claimable = new Set<string>();
  for (const transfer of transfers) {
    const numbers = new Map<number, number>();
    const fields = protoFields(transfer, numbers, { 1: 2, 4: 0, 5: 0, 8: 2, 10: 0 });
    const id = first(fields, 1)?.toString('utf8') ?? '';
    if (!TRANSFER_ID.test(id)) {
      return undefined;
    }
    if (COUNTER_SWAPS.has(numbers.get(10))) {
      const created = new Map<number, number>();
      if (!protoFields(first(fields, 8) ?? Buffer.alloc(0), created, { 1: 0 })) {
        return undefined;
      }
      const createdAt = created.get(1);
      if (createdAt === undefined || nowMs / 1000 - createdAt <= COUNTER_SWAP_GRACE_SECONDS) {
        continue;
      }
    }
    ids.push(id);
    sats.set(id, numbers.get(5) ?? 0);
    if (numbers.get(4) === TRANSFER_CLAIMABLE) {
      claimable.add(id);
    }
  }
  return { ids, sats, claimable, more: transfers.length >= WAITING_PAGE };
}

/** A transfer as the operators name it. `type` and `status` are the numbers of `spark.TransferType` and `.TransferStatus`. */
export type OperatorTransfer = {
  id: string;
  sats: number;
  type: number;
  status: number;
  /** When the operators created the transfer, in milliseconds; null when they do not say. */
  createdAt: number | null;
};

/**
 * One `spark.Transfer`: `id` (1), `status` (4), `total_value` (5), `created_time` (8) and `type` (10). Undefined for
 * bytes that are no such message.
 */
export function operatorTransfer(message: Buffer): OperatorTransfer | undefined {
  const numbers = new Map<number, number>();
  const fields = protoFields(message, numbers, { 1: 2, 4: 0, 5: 0, 8: 2, 10: 0 });
  const id = first(fields, 1)?.toString('utf8');
  if (!id) {
    return undefined;
  }
  const created = new Map<number, number>();
  const time = first(fields, 8);
  const seconds = time && protoFields(time, created, { 1: 0, 2: 0 }) ? created.get(1) : undefined;
  return {
    id,
    sats: numbers.get(5) ?? 0,
    // A field that is 0 is left out of the message.
    type: numbers.get(10) ?? 0,
    status: numbers.get(4) ?? 0,
    createdAt: seconds === undefined ? null : seconds * 1000 + Math.floor((created.get(2) ?? 0) / 1e6),
  };
}

/** The most transfers one question about the last ones reads, the newest: with 48 leaves each they fit into an answer. */
export const RECENT_PAGE = 20;

/**
 * `spark.TransferFilter` for the transfers of the wallet, sent and received, that were created after `sinceMs`:
 * `sender_or_receiver_identity_public_key` (60), `network` (4), `created_after` (6), `limit` (40) and `types` (70):
 * Lightning (0), cooperative exit (1), Spark (2) and deposit (3), so no leaf swap. The newest come first.
 */
export function recentFilter(identityPublicKey: string, sinceMs: number, network: number): Buffer {
  return Buffer.concat([
    varint(4 * 8),
    varint(network),
    bytesField(6, Buffer.concat([varint(8), varint(Math.max(0, Math.floor(sinceMs / 1000)))])),
    varint(40 * 8),
    varint(RECENT_PAGE),
    bytesField(60, Buffer.from(identityPublicKey, 'hex')),
    bytesField(70, Buffer.from([0, 1, 2, 3])),
  ]);
}

/** A transfer of a wallet, and whether the wallet sent it. */
export type RecentTransfer = OperatorTransfer & { sent: boolean };

/**
 * The transfers in a `spark.QueryTransfersResponse`, sent by the wallet when `sender_identity_public_key` (2) is its
 * own. Undefined when the answer, or one transfer in it, cannot be read.
 */
export function recentTransfers(response: Buffer, identityPublicKey: string): RecentTransfer[] | undefined {
  const transfers: RecentTransfer[] = [];
  const answer = protoFields(response, undefined, { 1: 2 });
  for (const message of answer?.get(1) ?? []) {
    const transfer = operatorTransfer(message);
    if (!transfer) {
      return undefined;
    }
    transfers.push({ ...transfer, sent: first(protoFields(message), 2)?.toString('hex') === identityPublicKey });
  }
  return answer && transfers;
}

/** `spark.QueryBalanceRequest`: the wallet's `identity_public_key` (1) and `network` (2). */
export function balanceRequest(identityPublicKey: string, network: number): Buffer {
  return Buffer.concat([bytesField(1, Buffer.from(identityPublicKey, 'hex')), varint(2 * 8), varint(network)]);
}

/** `balance` (1) of a `spark.QueryBalanceResponse` in sats, 0 when the field is left out; undefined for no message. */
export function balanceSats(response: Buffer): number | undefined {
  const numbers = new Map<number, number>();
  return protoFields(response, numbers, { 1: 0 }) && (numbers.get(1) ?? 0);
}

// --- The queries ----------------------------------------------------------------------------------------------------

export type ClaimFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The largest answer that is read: a transfer of 48 leaves is some 40 KiB; a megabyte is far beyond any claim. */
export const MAX_TRANSFER_ANSWER_BYTES = 1024 * 1024;

/** How long the operator may take to answer. */
export const CLAIM_QUERY_TIMEOUT_MS = 10_000;

/** How long the operator may take to say which transfers wait. */
export const WAITING_QUERY_TIMEOUT_MS = 5_000;

/**
 * How long the session of such a question must still be valid: past its time limit, and 30 s more for clocks that differ.
 * With a session that has run out the operator hides the transfers of a private wallet and answers that none waits.
 */
export const WAITING_SESSION_MS = WAITING_QUERY_TIMEOUT_MS + 30_000;

/** The paths of the calls, as gRPC names them. */
export const QUERY_ALL_TRANSFERS_PATH = '/spark.SparkService/query_all_transfers';
export const QUERY_PENDING_TRANSFERS_PATH = '/spark.SparkService/query_pending_transfers';
export const QUERY_BALANCE_PATH = '/spark.SparkService/query_balance';

/** The headers of every call to an operator, besides the operator session. */
export const OPERATOR_HEADERS = {
  'content-type': 'application/grpc-web+proto',
  accept: 'application/grpc-web+proto',
  'x-grpc-web': '1',
} as const;

/** The codes that say the operator refuses calls because there are too many: gRPC `RESOURCE_EXHAUSTED` and HTTP 429. */
export const RATE_LIMIT_CODES: ReadonlySet<string> = new Set(['grpc-8', 'http-429']);

/** Why an operator's answer could not be had; a short code for the log, never text of an answer. */
export class ClaimLeavesError extends Error {
  constructor(readonly code: string) {
    super(`claim leaves unavailable: ${code}`);
  }
}

/** The body as far as it may be read; undefined as soon as it is larger than any answer (the rest is not read). */
async function readAnswer(body: Response['body']): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_TRANSFER_ANSWER_BYTES) {
      return undefined;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * How long the storage may take to say whose session a claim call carries (`sessionOwner`). Nobody waits for it, but
 * without a limit two of these reads could keep both connections of the storage (`CheckStorage`) for good.
 */
export const SESSION_OWNER_TIMEOUT_MS = 2_000;

/** The answer of a session read, or `session-timeout` as soon as `signal` ends, also while the read has no turn yet. */
export function sessionWithin<T>(signal: AbortSignal, read: Promise<T>): Promise<T> {
  return Promise.race([
    read,
    new Promise<never>((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(new ClaimLeavesError('session-timeout')), { once: true }),
    ),
  ]);
}

/** Where the operator sessions are read; `signal` ends a read early where the storage can do so (`CheckStorage`). */
export type SessionStorage = {
  query<R extends QueryResultRow>(sql: string, params?: readonly unknown[], signal?: AbortSignal): Promise<R[]>;
};

export class OperatorClaimLeaves {
  constructor(
    /** The SDK's Postgres storage, read only. */
    private readonly storage: SessionStorage,
    private readonly operators: ClaimOperators,
    private readonly fetchImpl: ClaimFetch = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The operator session of the wallet's SDK instance with the coordinator: the token the SDK stored after the
   * device signed the coordinator's login challenge. Undefined when there is none or it runs out within `validForMs`;
   * the SDK logs in again with its next call, and the claim is tried again with the next sync.
   */
  async sessionToken(identityPublicKey: string, validForMs: number, signal?: AbortSignal): Promise<string | undefined> {
    const [row] = await this.storage.query<{ token: string; expiration: string | number }>(
      `SELECT "token", "expiration" FROM "brz_sessions" WHERE "user_id" = $1 AND "service_identity_key" = $2`,
      [Buffer.from(identityPublicKey, 'hex'), Buffer.from(this.operators.coordinator.identityPublicKey, 'hex')],
      signal,
    );
    return row && Number(row.expiration) * 1000 > this.now() + validForMs ? row.token : undefined;
  }

  /** The wallet whose operator session with the coordinator the SDK stored as `token`; undefined when there is none. */
  async sessionOwner(token: string): Promise<string | undefined> {
    const [row] = await this.storage.query<{ identity: string }>(
      `SELECT encode("user_id", 'hex') AS "identity" FROM "brz_sessions"
       WHERE "token" = $1 AND "service_identity_key" = $2`,
      [token, Buffer.from(this.operators.coordinator.identityPublicKey, 'hex')],
      AbortSignal.timeout(SESSION_OWNER_TIMEOUT_MS),
    );
    return row?.identity;
  }

  /**
   * The leaves of the transfer a `prepareClaim` request names, by leaf id, as the coordinator answers them now.
   * Throws `ClaimLeavesError` when they cannot be read: no transfer id, no session, no answer, or an answer that is
   * no answer of this call.
   */
  async leaves(identityPublicKey: string, request: unknown): Promise<Map<string, SignLeaf>> {
    const transferId = isRecord(request) ? request.transferId : undefined;
    if (typeof transferId !== 'string' || !TRANSFER_ID.test(transferId)) {
      throw new ClaimLeavesError('transfer-id');
    }
    const token = await this.sessionToken(identityPublicKey, 0);
    const { answer } = await this.ask(
      token,
      QUERY_ALL_TRANSFERS_PATH,
      transferFilter(identityPublicKey, [transferId], this.operators.network),
      AbortSignal.timeout(CLAIM_QUERY_TIMEOUT_MS),
    );
    return transferLeaves(answer, transferId);
  }

  /**
   * The transfers that wait for the wallet, as the coordinator answers them now: one request, which signs nothing and
   * asks no device. `signal` ends it early, and the time limit covers the read of the session too. `admit` is asked
   * right before the request; when it says no, nothing is sent. Throws `ClaimLeavesError` like `leaves`.
   */
  async waiting(identityPublicKey: string, signal: AbortSignal, admit: () => boolean): Promise<WaitingTransfers> {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(WAITING_QUERY_TIMEOUT_MS)]);
    const token = await sessionWithin(limited, this.sessionToken(identityPublicKey, WAITING_SESSION_MS, limited));
    if (token !== undefined && !admit()) {
      throw new ClaimLeavesError('held-back');
    }
    const { answer, confirmed } = await this.ask(
      token,
      QUERY_PENDING_TRANSFERS_PATH,
      waitingFilter(identityPublicKey, this.operators.network),
      limited,
    );
    // Without the operator's own word that the call succeeded, an empty message does not say that nothing waits.
    const waiting = confirmed ? waitingTransfers(answer, this.now()) : undefined;
    if (!waiting) {
      throw new ClaimLeavesError('malformed');
    }
    return waiting;
  }

  /**
   * The balance of the wallet as the coordinator answers it now: the leaves the wallet holds, without what still waits
   * to be claimed and without what it is sending. One request, which signs nothing and asks no device. Throws
   * `ClaimLeavesError` like `leaves`.
   */
  async balance(identityPublicKey: string, signal: AbortSignal): Promise<number> {
    const message = balanceRequest(identityPublicKey, this.operators.network);
    return this.question(identityPublicKey, QUERY_BALANCE_PATH, message, signal, balanceSats);
  }

  /**
   * The newest transfers of the wallet created after `sinceMs`, sent and received, without leaf swaps, as the
   * coordinator answers them now (`recentFilter`). One request like `balance`.
   */
  async recent(identityPublicKey: string, sinceMs: number, signal: AbortSignal): Promise<RecentTransfer[]> {
    const message = recentFilter(identityPublicKey, sinceMs, this.operators.network);
    return this.question(identityPublicKey, QUERY_ALL_TRANSFERS_PATH, message, signal, (answer) =>
      recentTransfers(answer, identityPublicKey),
    );
  }

  /**
   * The transfers `ids` of the wallet as the coordinator answers them now, those it knows. One request like `balance`;
   * at most `RECENT_PAGE` ids, so that they fit into an answer.
   */
  async named(identityPublicKey: string, ids: readonly string[], signal: AbortSignal): Promise<RecentTransfer[]> {
    const message = transferFilter(identityPublicKey, ids, this.operators.network);
    return this.question(identityPublicKey, QUERY_ALL_TRANSFERS_PATH, message, signal, (answer) =>
      recentTransfers(answer, identityPublicKey),
    );
  }

  /** Asks within the time limit, and reads the answer once the coordinator says that the call succeeded. */
  private async question<T>(
    identityPublicKey: string,
    path: string,
    message: Buffer,
    signal: AbortSignal,
    read: (answer: Buffer) => T | undefined,
  ): Promise<T> {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(WAITING_QUERY_TIMEOUT_MS)]);
    const token = await this.sessionToken(identityPublicKey, WAITING_SESSION_MS, limited);
    const { answer, confirmed } = await this.ask(token, path, message, limited);
    const value = confirmed ? read(answer) : undefined;
    if (value === undefined) {
      throw new ClaimLeavesError('malformed');
    }
    return value;
  }

  /**
   * One call to the coordinator with the operator session `token` of the wallet: the message it answers, and whether
   * the answer names the gRPC status 0.
   */
  private async ask(
    token: string | undefined,
    path: string,
    message: Buffer,
    signal: AbortSignal,
  ): Promise<{ answer: Buffer; confirmed: boolean }> {
    if (token === undefined) {
      throw new ClaimLeavesError('no-session');
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.operators.coordinator.address}${path}`, {
        method: 'POST',
        headers: { ...OPERATOR_HEADERS, authorization: token },
        body: new Uint8Array(grpcWebFrame(message)),
        redirect: 'error',
        signal,
      });
    } catch {
      throw new ClaimLeavesError('unreachable');
    }
    // A refusal counts as soon as the headers say it; its body is not waited for. A limit goes before any other code.
    const status = response.headers.get('grpc-status');
    const refusals = [
      ...(response.status !== 200 ? [`http-${response.status}`] : []),
      ...(status !== null && status !== '0' ? [`grpc-${status}`] : []),
    ];
    if (refusals.length > 0) {
      void response.body?.cancel().catch(() => undefined);
      throw new ClaimLeavesError(refusals.find((code) => RATE_LIMIT_CODES.has(code)) ?? refusals[0]);
    }
    let body: Buffer | undefined;
    try {
      body = await readAnswer(response.body);
    } catch {
      // The answer broke off or took too long.
      throw new ClaimLeavesError('unreachable');
    }
    const frames = body && grpcWebFrames(body);
    if (frames && frames.status !== undefined && frames.status !== '0') {
      throw new ClaimLeavesError(`grpc-${frames.status}`);
    }
    if (!frames || frames.messages.length !== 1) {
      throw new ClaimLeavesError('malformed');
    }
    return { answer: frames.messages[0], confirmed: (frames.status ?? status) === '0' };
  }
}
