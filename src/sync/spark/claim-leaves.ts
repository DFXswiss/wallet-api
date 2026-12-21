import type { Queryable } from '../database';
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
 * `spark.TransferFilter` for one transfer of the wallet: `sender_or_receiver_identity_public_key` (60), `transfer_ids`
 * (3) and `network` (4), the filter of the SDK's own `query_transfer`.
 */
export function transferFilter(identityPublicKey: string, transferId: string, network: number): Buffer {
  return Buffer.concat([
    bytesField(3, Buffer.from(transferId, 'utf8')),
    varint(4 * 8),
    varint(network),
    bytesField(60, Buffer.from(identityPublicKey, 'hex')),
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
 * The length-delimited fields of a protobuf message, by field number, in their order; every other field is skipped.
 * Undefined for bytes that are no message (a field that runs past the end, a wire type that does not exist).
 */
export function protoFields(message: Buffer): Map<number, Buffer[]> | undefined {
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
    if (type === 0) {
      if (readVarint() === undefined) {
        return undefined;
      }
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

// --- The query ------------------------------------------------------------------------------------------------------

export type ClaimFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The largest answer that is read: a transfer of 48 leaves is some 40 KiB; a megabyte is far beyond any claim. */
export const MAX_TRANSFER_ANSWER_BYTES = 1024 * 1024;

/** How long the operator may take to answer. */
export const CLAIM_QUERY_TIMEOUT_MS = 10_000;

/** The path of the call, as gRPC names it. */
export const QUERY_ALL_TRANSFERS_PATH = '/spark.SparkService/query_all_transfers';

/** Why the leaves of a transfer could not be read; a short code for the log, never text of an answer. */
export class ClaimLeavesError extends Error {
  constructor(readonly code: string) {
    super(`claim leaves unavailable: ${code}`);
  }
}

export class OperatorClaimLeaves {
  constructor(
    /** The SDK's Postgres storage, read only. */
    private readonly storage: Queryable,
    private readonly operators: ClaimOperators,
    private readonly fetchImpl: ClaimFetch = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The operator session of the wallet's SDK instance with the coordinator: the token the SDK stored after the
   * device signed the coordinator's login challenge. Undefined when there is none or it has run out; the SDK logs in
   * again with its next call, and the claim is tried again with the next sync.
   */
  private async sessionToken(identityPublicKey: string): Promise<string | undefined> {
    const [row] = await this.storage.query<{ token: string; expiration: string | number }>(
      `SELECT "token", "expiration" FROM "brz_sessions" WHERE "user_id" = $1 AND "service_identity_key" = $2`,
      [Buffer.from(identityPublicKey, 'hex'), Buffer.from(this.operators.coordinator.identityPublicKey, 'hex')],
    );
    return row && Number(row.expiration) * 1000 > this.now() ? row.token : undefined;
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
    const token = await this.sessionToken(identityPublicKey);
    if (token === undefined) {
      throw new ClaimLeavesError('no-session');
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.operators.coordinator.address}${QUERY_ALL_TRANSFERS_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/grpc-web+proto',
          accept: 'application/grpc-web+proto',
          'x-grpc-web': '1',
          authorization: token,
        },
        body: new Uint8Array(grpcWebFrame(transferFilter(identityPublicKey, transferId, this.operators.network))),
        redirect: 'error',
        signal: AbortSignal.timeout(CLAIM_QUERY_TIMEOUT_MS),
      });
    } catch {
      throw new ClaimLeavesError('unreachable');
    }
    const status = response.headers.get('grpc-status');
    if (response.status !== 200 || (status !== null && status !== '0')) {
      throw new ClaimLeavesError(response.status !== 200 ? `http-${response.status}` : `grpc-${status}`);
    }
    const body = Buffer.from(await response.arrayBuffer());
    const frames = body.length <= MAX_TRANSFER_ANSWER_BYTES ? grpcWebFrames(body) : undefined;
    if (frames && frames.status !== undefined && frames.status !== '0') {
      throw new ClaimLeavesError(`grpc-${frames.status}`);
    }
    if (!frames || frames.messages.length !== 1) {
      throw new ClaimLeavesError('malformed');
    }
    return transferLeaves(frames.messages[0], transferId);
  }
}
