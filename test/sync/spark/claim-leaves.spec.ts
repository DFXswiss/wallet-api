import {
  CLAIM_QUERY_TIMEOUT_MS,
  ClaimLeavesError,
  MAX_TRANSFER_ANSWER_BYTES,
  OperatorClaimLeaves,
  QUERY_ALL_TRANSFERS_PATH,
  claimOperators,
  firstInputSequence,
  grpcWebFrame,
  grpcWebFrames,
  protoFields,
  transferFilter,
  transferLeaf,
  transferLeaves,
} from '../../../src/sync/spark/claim-leaves';
import { MAX_CONTEXT_TX_BYTES } from '../../../src/sync/spark/sign-context';
import { RecordingDb } from '../support/fakes';
import { REFUND_SEQUENCE, VERIFYING_KEY, rawTx } from './sign-context.fixtures';

/**
 * The leaves of a pending transfer, asked of the coordinator (docs/spark-spike.md, 6.3). The bytes of a real answer
 * are in `claim-leaves-live.spec.ts`; here every field and every refusal is built by hand.
 */

const IDENTITY = `02${'ab'.repeat(32)}`;
const COORDINATOR = `03${'c0'.repeat(32)}`;
const TRANSFER = '019c5a1e-3d2b-7a90-8f4e-6b1c2d3e4f50';
const NOW = 1_800_000_000_000;

/** A protobuf field with a length (wire type 2). */
function field(number: number, value: Buffer | string): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([tag(number, 2), varint(bytes.length), bytes]);
}
function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  do {
    out.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0));
    rest = Math.floor(rest / 128);
  } while (rest > 0);
  return Buffer.from(out);
}
const tag = (number: number, type: number) => varint(number * 8 + type);
const number = (fieldNumber: number, value: number) => Buffer.concat([tag(fieldNumber, 0), varint(value)]);
const hex = (text: string) => Buffer.from(text, 'hex');

type LeafOptions = { direct?: Buffer; refund?: Buffer; key?: Buffer; nodeTx?: Buffer; id?: string | null };

/** `spark.TransferLeaf` of a leaf worth `value` sats, with the fields an operator sends around those read here. */
function transferLeafBytes(id: string, value: number, options: LeafOptions = {}): Buffer {
  const node = Buffer.concat([
    ...(options.id === null ? [] : [field(1, options.id ?? id)]),
    field(2, 'tree-1'),
    number(3, value),
    field(5, options.nodeTx ?? hex(rawTx(value))),
    field(6, hex(rawTx(value, 9))),
    number(7, 1),
    field(8, options.key ?? hex(VERIFYING_KEY)),
    field(9, hex(IDENTITY)),
    field(11, 'TRANSFER_LOCKED'),
    number(12, 2),
    ...(options.direct ? [field(16, options.direct)] : []),
  ]);
  return Buffer.concat([
    field(1, node),
    field(2, Buffer.from('cipher')),
    field(3, Buffer.alloc(64, 7)),
    field(4, options.refund ?? hex(rawTx(value, REFUND_SEQUENCE))),
    field(5, hex(rawTx(value, 4))),
  ]);
}

const transferBytes = (id: string, leaves: Buffer[]) =>
  Buffer.concat([field(1, id), field(2, hex(IDENTITY)), number(4, 2), ...leaves.map((leaf) => field(7, leaf))]);
const responseBytes = (transfers: Buffer[]) =>
  Buffer.concat([...transfers.map((transfer) => field(1, transfer)), number(2, 0)]);
const trailer = (text: string) => {
  const frame = grpcWebFrame(Buffer.from(text, 'latin1'));
  frame[0] = 0x80;
  return frame;
};
const leafOf = (id: string, value: number) => ({
  leafId: id,
  nodeTx: rawTx(value),
  refundSequence: REFUND_SEQUENCE,
  verifyingKey: VERIFYING_KEY,
});

describe('claimOperators', () => {
  const operators = [
    { id: 0, identifier: '01', address: 'https://0.operator.example', identityPublicKey: COORDINATOR },
    { id: 1, identifier: '02', address: 'https://1.operator.example', identityPublicKey: IDENTITY },
  ];
  const config = (overrides: Record<string, unknown> = {}, network: unknown = 'mainnet') => ({
    network,
    sparkConfig: { coordinatorIdentifier: '01', threshold: 2, signingOperators: operators, ...overrides },
  });

  it('names the coordinator of the configuration and the number of its network', () => {
    expect(claimOperators(config())).toEqual({
      coordinator: { address: 'https://0.operator.example', identityPublicKey: COORDINATOR },
      network: 1,
    });
    expect(claimOperators(config({ coordinatorIdentifier: '02' }, 'regtest'))).toEqual({
      coordinator: { address: 'https://1.operator.example', identityPublicKey: IDENTITY },
      network: 2,
    });
  });

  it('takes a plain HTTP address of a local network, with or without a trailing slash', () => {
    const local = [{ identifier: '01', address: 'http://spark-proxy:8535/', identityPublicKey: COORDINATOR }];
    expect(claimOperators(config({ signingOperators: local }, 'regtest'))?.coordinator.address).toBe(
      'http://spark-proxy:8535',
    );
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['null', null],
    ['no Spark configuration', { network: 'mainnet' }],
    ['operators that are no list', config({ signingOperators: {} })],
    ['no operator with the identifier of the coordinator', config({ coordinatorIdentifier: '09' })],
    ['an operator that is no object', config({ signingOperators: ['01'] })],
    ['a network the protocol has no number for', config({}, 'signet')],
    ['no network', config({}, null)],
    ['an address that is no text', config({ signingOperators: [{ ...operators[0], address: 7 }] })],
    ['an address of another scheme', config({ signingOperators: [{ ...operators[0], address: 'ftp://x' }] })],
    ['an address with a path', config({ signingOperators: [{ ...operators[0], address: 'https://x/api' }] })],
    ['an address with a query', config({ signingOperators: [{ ...operators[0], address: 'https://x?y=1' }] })],
    ['no identity key', config({ signingOperators: [{ ...operators[0], identityPublicKey: undefined }] })],
    [
      'an identity key in upper case',
      config({ signingOperators: [{ ...operators[0], identityPublicKey: COORDINATOR.toUpperCase() }] }),
    ],
  ])('names no operator for a configuration with %s', (_label, value) => {
    expect(claimOperators(value)).toBeUndefined();
  });
});

describe('the bytes of the call', () => {
  it('filters by the transfer id, the network and the wallet as sender or receiver, as the SDK does', () => {
    expect(transferFilter(IDENTITY, TRANSFER, 2).toString('hex')).toBe(
      ['1a24', Buffer.from(TRANSFER).toString('hex'), '2002', 'e20321', IDENTITY].join(''),
    );
    // Field 60 with a length: (60 << 3) | 2 = 482 as a varint.
    expect(tag(60, 2).toString('hex')).toBe('e203');
  });

  it('frames a message for gRPC-web and reads frames back, with the status of the trailer', () => {
    const message = Buffer.from('abc');
    expect(grpcWebFrame(message).toString('hex')).toBe('0000000003616263');
    expect(grpcWebFrame(Buffer.alloc(0)).toString('hex')).toBe('0000000000');
    const body = Buffer.concat([grpcWebFrame(message), grpcWebFrame(Buffer.from('de')), trailer('grpc-status:0\r\n')]);
    expect(grpcWebFrames(body)).toEqual({ messages: [message, Buffer.from('de')], status: '0' });
    expect(grpcWebFrames(Buffer.concat([trailer('grpc-message: no\r\nGrpc-Status: 16\r\n')]))).toEqual({
      messages: [],
      status: '16',
    });
    expect(grpcWebFrames(trailer('x: 1\r\n'))).toEqual({ messages: [], status: undefined });
    expect(grpcWebFrames(Buffer.alloc(0))).toEqual({ messages: [], status: undefined });
  });

  it.each([
    ['half a frame head', Buffer.from('00000000', 'hex')],
    ['a frame longer than the body', Buffer.from('0000000004616263', 'hex')],
    ['bytes after the last frame', Buffer.concat([grpcWebFrame(Buffer.from('a')), Buffer.from([0])])],
  ])('reads no frames from %s', (_label, body) => {
    expect(grpcWebFrames(body)).toBeUndefined();
  });
});

describe('protoFields', () => {
  it('answers the fields with a length by number and in order, and skips every other field', () => {
    const message = Buffer.concat([
      number(1, 300),
      field(2, 'a'),
      Buffer.concat([tag(3, 1), Buffer.alloc(8)]),
      field(2, 'b'),
      Buffer.concat([tag(4, 5), Buffer.alloc(4)]),
      field(60, 'z'),
      number(9, 2 ** 40),
    ]);
    expect(protoFields(message)).toEqual(
      new Map([
        [2, [Buffer.from('a'), Buffer.from('b')]],
        [60, [Buffer.from('z')]],
      ]),
    );
    expect(protoFields(Buffer.alloc(0))).toEqual(new Map());
  });

  it.each([
    ['a field that runs past the end', Buffer.concat([tag(1, 2), varint(5), Buffer.from('ab')])],
    ['a length that is cut off', Buffer.concat([tag(1, 2), Buffer.from([0x80])])],
    ['a number that is cut off', Buffer.concat([tag(1, 0), Buffer.from([0xff])])],
    ['a key that is cut off', Buffer.from([0x80])],
    ['a number of more than ten bytes', Buffer.concat([tag(1, 0), Buffer.alloc(11, 0x80)])],
    ['a fixed field that is cut off', Buffer.concat([tag(1, 1), Buffer.alloc(3)])],
    ['a group', Buffer.concat([tag(1, 3)])],
    ['a wire type that does not exist', Buffer.concat([tag(1, 7)])],
  ])('reads no message from %s', (_label, message) => {
    expect(protoFields(message)).toBeUndefined();
  });
});

describe('firstInputSequence', () => {
  it('reads the sequence of input 0, with and without witness data, also behind a script', () => {
    expect(firstInputSequence(hex(rawTx(1000, REFUND_SEQUENCE)))).toBe(REFUND_SEQUENCE);
    expect(firstInputSequence(hex(rawTx(1000, 0xffffffff)))).toBe(0xffffffff);
    const plain = hex(rawTx(1000, 77));
    // The same transaction with marker and flag after the version, and a witness before the lock time.
    const witness = Buffer.concat([
      plain.subarray(0, 4),
      hex('0001'),
      plain.subarray(4, -4),
      hex('0100'),
      plain.subarray(-4),
    ]);
    expect(firstInputSequence(witness)).toBe(77);
    // A script of 3 and one of 253 bytes in front of the sequence.
    const scripted = (script: Buffer, length: Buffer) =>
      Buffer.concat([plain.subarray(0, 41), length, script, plain.subarray(42)]);
    expect(firstInputSequence(scripted(Buffer.alloc(3, 1), hex('03')))).toBe(77);
    expect(firstInputSequence(scripted(Buffer.alloc(253, 1), hex('fdfd00')))).toBe(77);
  });

  const plain = hex(rawTx(1000, 77));
  it.each([
    ['nothing', Buffer.alloc(0)],
    ['a version alone', plain.subarray(0, 4)],
    ['a transaction without inputs', Buffer.concat([plain.subarray(0, 4), hex('00'), plain.subarray(5)])],
    ['more inputs than one byte counts', Buffer.concat([plain.subarray(0, 4), hex('fd0001'), plain.subarray(5)])],
    ['an outpoint that is cut off', plain.subarray(0, 30)],
    ['bytes that end with the outpoint', plain.subarray(0, 41)],
    ['a script length of four bytes', Buffer.concat([plain.subarray(0, 41), hex('fe00000000'), plain.subarray(42)])],
    ['a long script length that is cut off', Buffer.concat([plain.subarray(0, 41), hex('fd00')])],
    ['a sequence that is cut off', plain.subarray(0, 44)],
    ['a script that runs past the end', Buffer.concat([plain.subarray(0, 41), hex('30'), plain.subarray(42, 50)])],
  ])('reads no sequence from %s', (_label, tx) => {
    expect(firstInputSequence(tx)).toBeUndefined();
  });
});

describe('transferLeaf and transferLeaves', () => {
  it('maps a leaf of a transfer field for field: the node, its key, and the sequence of the intermediate refund', () => {
    expect(transferLeaf(transferLeafBytes('leaf-a', 1003))).toEqual(leafOf('leaf-a', 1003));
    // Not the node's own refund (sequence 9) and not the direct refund (4): the refund signed to the receiver.
    expect(transferLeaf(transferLeafBytes('leaf-a', 5, { refund: hex(rawTx(5, 123)) }))?.refundSequence).toBe(123);
  });

  it('adds the direct transaction of a leaf that has one, and none for empty bytes', () => {
    expect(transferLeaf(transferLeafBytes('a', 7, { direct: hex(rawTx(7, 3)) }))).toEqual({
      ...leafOf('a', 7),
      directTx: rawTx(7, 3),
    });
    expect(transferLeaf(transferLeafBytes('a', 7, { direct: Buffer.alloc(0) }))).toEqual(leafOf('a', 7));
  });

  it.each<[string, Buffer]>([
    ['bytes that are no message', Buffer.from([0x0a, 0x09])],
    ['no node', field(4, hex(rawTx(1, 2)))],
    ['a node without an id', transferLeafBytes('a', 1, { id: null })],
    ['an empty id', transferLeafBytes('a', 1, { id: '' })],
    ['no node transaction', transferLeafBytes('a', 1, { nodeTx: Buffer.alloc(0) })],
    [
      'a node transaction longer than the device reads',
      transferLeafBytes('a', 1, { nodeTx: Buffer.alloc(MAX_CONTEXT_TX_BYTES + 1) }),
    ],
    [
      'a direct transaction longer than the device reads',
      transferLeafBytes('a', 1, { direct: Buffer.alloc(MAX_CONTEXT_TX_BYTES + 1) }),
    ],
    ['an intermediate refund without a sequence', transferLeafBytes('a', 1, { refund: Buffer.alloc(8) })],
    ['a verifying key of 32 bytes', transferLeafBytes('a', 1, { key: Buffer.alloc(32, 2) })],
    ['an uncompressed verifying key', transferLeafBytes('a', 1, { key: Buffer.alloc(33, 4) })],
  ])('maps no leaf from %s', (_label, message) => {
    expect(transferLeaf(message)).toBeUndefined();
  });

  it('maps no leaf without an intermediate refund or without a verifying key', () => {
    const node = Buffer.concat([field(1, 'a'), field(5, hex(rawTx(1)))]);
    expect(
      transferLeaf(Buffer.concat([field(1, Buffer.concat([node, field(8, hex(VERIFYING_KEY))]))])),
    ).toBeUndefined();
    expect(transferLeaf(Buffer.concat([field(1, node), field(4, hex(rawTx(1, 2)))]))).toBeUndefined();
  });

  it('takes the leaves of the transfer asked for only, at their largest size, and leaves out what it cannot map', () => {
    const largest = Buffer.concat([hex(rawTx(5)), Buffer.alloc(MAX_CONTEXT_TX_BYTES - 94)]);
    const response = responseBytes([
      transferBytes('019c5a1e-0000-7000-8000-000000000000', [transferLeafBytes('other', 1)]),
      transferBytes(TRANSFER, [
        transferLeafBytes('a', 600),
        transferLeafBytes('broken', 1, { key: Buffer.alloc(3) }),
        transferLeafBytes('b', 500, { nodeTx: largest }),
      ]),
    ]);
    const leaves = transferLeaves(response, TRANSFER);
    expect([...leaves.keys()]).toEqual(['a', 'b']);
    expect(leaves.get('a')).toEqual(leafOf('a', 600));
    expect(leaves.get('b')?.nodeTx).toHaveLength(2 * MAX_CONTEXT_TX_BYTES);
    expect(transferLeaves(responseBytes([]), TRANSFER)).toEqual(new Map());
    expect(transferLeaves(Buffer.from([0xff]), TRANSFER)).toEqual(new Map());
    // A transfer that is no message, and one without leaves.
    expect(transferLeaves(Buffer.concat([field(1, Buffer.from([0x0a, 0x09]))]), TRANSFER)).toEqual(new Map());
    expect(transferLeaves(responseBytes([field(1, TRANSFER)]), TRANSFER)).toEqual(new Map());
  });
});

describe('OperatorClaimLeaves', () => {
  const OPERATORS = {
    coordinator: { address: 'https://0.operator.example', identityPublicKey: COORDINATOR },
    network: 1,
  };
  const answer = (leaves: Buffer[] = [transferLeafBytes('a', 600), transferLeafBytes('b', 500)]) =>
    Buffer.concat([grpcWebFrame(responseBytes([transferBytes(TRANSFER, leaves)])), trailer('grpc-status:0\r\n')]);
  const ok = (body: Buffer, headers: Record<string, string> = {}, status = 200) =>
    new Response(new Uint8Array(body), { status, headers });

  function setup(
    respond: () => Promise<Response> = async () => ok(answer()),
    session: unknown[] = [{ token: 'session-token', expiration: String(NOW / 1000 + 60) }],
  ) {
    const db = new RecordingDb(() => session);
    const fetchImpl = jest.fn(async (_url: string, _init: RequestInit) => respond());
    const source = new OperatorClaimLeaves(db, OPERATORS, fetchImpl, () => NOW);
    const codeOf = (request: unknown) =>
      source.leaves(IDENTITY, request).then(
        () => 'answered',
        (error: unknown) => (error instanceof ClaimLeavesError ? error.code : `threw ${String(error)}`),
      );
    return { db, fetchImpl, source, codeOf };
  }

  it('asks the coordinator for the transfer of the claim with the session of the wallet, and maps its leaves', async () => {
    const { db, fetchImpl, source } = setup();
    const leaves = await source.leaves(IDENTITY, { transferId: TRANSFER, leaves: [] });
    expect([...leaves]).toEqual([
      ['a', leafOf('a', 600)],
      ['b', leafOf('b', 500)],
    ]);
    // The session the SDK instance of this wallet keeps for this operator; read, never written.
    expect(db.calls).toEqual([
      {
        sql: `SELECT "token", "expiration" FROM "brz_sessions" WHERE "user_id" = $1 AND "service_identity_key" = $2`,
        params: [hex(IDENTITY), hex(COORDINATOR)],
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://0.operator.example${QUERY_ALL_TRANSFERS_PATH}`);
    expect(QUERY_ALL_TRANSFERS_PATH).toBe('/spark.SparkService/query_all_transfers');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers).toEqual({
      'content-type': 'application/grpc-web+proto',
      accept: 'application/grpc-web+proto',
      'x-grpc-web': '1',
      // The token as it is stored, as the SDK sends it.
      authorization: 'session-token',
    });
    expect(Buffer.from(init.body as Uint8Array)).toEqual(grpcWebFrame(transferFilter(IDENTITY, TRANSFER, 1)));
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(CLAIM_QUERY_TIMEOUT_MS).toBe(10_000);
  });

  it('reads an answer whose status arrives as a header, and one without a trailer', async () => {
    const body = grpcWebFrame(responseBytes([transferBytes(TRANSFER, [transferLeafBytes('a', 1)])]));
    await expect(
      setup(async () => ok(body, { 'grpc-status': '0' })).source.leaves(IDENTITY, { transferId: TRANSFER }),
    ).resolves.toEqual(new Map([['a', leafOf('a', 1)]]));
    await expect(setup(async () => ok(body)).source.leaves(IDENTITY, { transferId: TRANSFER })).resolves.toEqual(
      new Map([['a', leafOf('a', 1)]]),
    );
  });

  it.each<[string, unknown]>([
    ['no request', undefined],
    ['no transfer id', { leaves: [] }],
    ['a transfer id that is no text', { transferId: 7 }],
    ['a transfer id in upper case', { transferId: TRANSFER.toUpperCase() }],
    ['a transfer id with a path', { transferId: `${TRANSFER}/x` }],
  ])('asks nobody for %s', async (_label, request) => {
    const { db, fetchImpl, codeOf } = setup();
    expect(await codeOf(request)).toBe('transfer-id');
    expect(db.calls).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each<[string, unknown[]]>([
    ['there is none', []],
    ['it has run out', [{ token: 't', expiration: NOW / 1000 }]],
    ['it ran out long ago', [{ token: 't', expiration: '1' }]],
  ])('asks no operator without a session of the wallet: %s', async (_label, session) => {
    const { fetchImpl, codeOf } = setup(undefined, session);
    expect(await codeOf({ transferId: TRANSFER })).toBe('no-session');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<Response>, string]>([
    ['the operator cannot be reached', () => Promise.reject(new Error('connect ECONNREFUSED')), 'unreachable'],
    ['the operator answers an HTTP error', async () => ok(answer(), {}, 502), 'http-502'],
    ['the call is refused in the headers', async () => ok(Buffer.alloc(0), { 'grpc-status': '16' }), 'grpc-16'],
    ['the call is refused in the trailer', async () => ok(trailer('grpc-status:7\r\n')), 'grpc-7'],
    [
      'the trailer of an answered call names an error',
      async () => ok(Buffer.concat([grpcWebFrame(responseBytes([])), trailer('grpc-status:13\r\n')])),
      'grpc-13',
    ],
    ['the body is no sequence of frames', async () => ok(Buffer.from('<html>')), 'malformed'],
    ['the body is empty', async () => ok(Buffer.alloc(0)), 'malformed'],
    [
      'the answer holds two messages',
      async () => ok(Buffer.concat([grpcWebFrame(responseBytes([])), answer()])),
      'malformed',
    ],
    [
      'the answer is larger than any claim',
      async () => ok(grpcWebFrame(Buffer.alloc(MAX_TRANSFER_ANSWER_BYTES))),
      'malformed',
    ],
  ])('answers no leaves when %s', async (_label, respond, code) => {
    expect(await setup(respond).codeOf({ transferId: TRANSFER })).toBe(code);
  });

  it('reads an answer of exactly the largest size, and uses fetch and the clock by default', async () => {
    const padded = Buffer.concat([responseBytes([]), field(99, Buffer.alloc(MAX_TRANSFER_ANSWER_BYTES - 5 - 2 - 5))]);
    const body = grpcWebFrame(padded);
    expect(body).toHaveLength(MAX_TRANSFER_ANSWER_BYTES);
    await expect(setup(async () => ok(body)).source.leaves(IDENTITY, { transferId: TRANSFER })).resolves.toEqual(
      new Map(),
    );
    const original = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      return ok(answer());
    }) as unknown as typeof fetch;
    try {
      const db = new RecordingDb(() => [{ token: 't', expiration: Date.now() / 1000 + 60 }]);
      const leaves = await new OperatorClaimLeaves(db, OPERATORS).leaves(IDENTITY, { transferId: TRANSFER });
      expect(leaves.size).toBe(2);
      expect(calls).toEqual([`https://0.operator.example${QUERY_ALL_TRANSFERS_PATH}`]);
    } finally {
      globalThis.fetch = original;
    }
  });
});
