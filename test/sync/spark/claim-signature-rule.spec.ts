import { createHash } from 'node:crypto';
import {
  CLAIM_JOBS,
  MAX_CLAIM_MESSAGE_BYTES,
  SIGN_MESSAGE_REFUSAL,
  SignBridge,
  SignJob,
  SignRefusedError,
  SignTimeoutError,
  proxySigners,
} from '../../../src/sync/spark/sign-bridge';
import { SPARK_LIMITS } from '../../../src/spark/spark.service';
import vector from './fixtures/claim-payload.json';

/**
 * The rule of the proxy signer for `signMessage` (docs/spark-spike.md, 6.2, "The claim message"): it forwards only the
 * claim message it built itself from the `prepareClaim` request and the device's answer, whole and unchanged, once per
 * claim, in the job that prepared the claim; it refuses everything else. The message is written out here a second
 * time, field by field, so every near miss is made from the format and not from the code under test.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const TRANSFER = '01a26576-a3f9-7f03-8dc2-a1264c16aaad';
const OTHER_TRANSFER = '01a26576-a3f9-7f03-8dc2-a1264c16aaae';
const CLAIM: SignJob = { job: 'claim', jobRef: null };

type Field = { name: string; bytes: Buffer };
type Operator = [identifier: Buffer, encryptedPackage: Buffer];

function uint64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

function tagOf(words: string[]): Buffer {
  return createHash('sha256')
    .update(Buffer.concat(words.flatMap((word) => [uint64(Buffer.byteLength(word)), Buffer.from(word)])))
    .digest();
}

const TAG = tagOf(['spark', 'claim', 'signing payload']);
const identifier = (last: number) => Buffer.from([...new Array<number>(31).fill(0xab), last]);
const OPERATORS: Operator[] = [
  [identifier(1), Buffer.from([0x11, 0x12, 0x13])],
  [identifier(2), Buffer.from([0x21, 0x22])],
  [identifier(3), Buffer.from([0x31, 0x32, 0x33, 0x34])],
];
const OTHER_OPERATORS: Operator[] = OPERATORS.map(([id, encrypted]) => [id, Buffer.from(encrypted).reverse()]);

/** Every field of the claim message, in order, with its bytes. */
function fields(transferId = TRANSFER, operators = OPERATORS): Field[] {
  const id = Buffer.from(transferId.replace(/-/g, ''), 'hex');
  const sorted = [...operators].sort(([a], [b]) => Buffer.compare(a, b));
  return [
    { name: 'the tag', bytes: TAG },
    { name: 'the second tag', bytes: TAG },
    { name: 'the length of the transfer id', bytes: uint64(id.length) },
    { name: 'the transfer id', bytes: id },
    { name: 'the length of the operator count', bytes: uint64(8) },
    { name: 'the operator count', bytes: uint64(sorted.length) },
    ...sorted.flatMap(([operator, encrypted], index) => {
      const key = Buffer.from(operator.toString('hex'), 'utf8');
      return [
        { name: `the length of operator ${index + 1}'s identifier`, bytes: uint64(key.length) },
        { name: `operator ${index + 1}'s identifier`, bytes: key },
        { name: `the length of operator ${index + 1}'s package`, bytes: uint64(encrypted.length) },
        { name: `operator ${index + 1}'s package`, bytes: encrypted },
      ];
    }),
  ];
}

const join = (list: Field[]) => Buffer.concat(list.map((field) => field.bytes));
const message = (transferId = TRANSFER, operators = OPERATORS) => join(fields(transferId, operators));

const claimRequest = (transferId = TRANSFER, more: Record<string, unknown> = {}) => ({
  transferId,
  leaves: [],
  operatorRecipients: [],
  threshold: 2,
  ...more,
});

const prepared = (operators = OPERATORS) => ({
  operatorPackages: operators.map(([operator, encrypted]) => ({
    operatorIdentifier: { bytes: [...operator] },
    encryptedPackage: [...encrypted],
  })),
});

/** Proxy signers of one wallet whose device answers a `prepareClaim` with `answer()` and a `signMessage` with a signature. */
function wallet(answer: () => unknown = () => prepared()) {
  const state = { job: CLAIM };
  const bridge = {
    call: jest.fn(async (...args: unknown[]) => (args[3] === 'prepareClaim' ? answer() : { bytes: [9] })),
  };
  const signers = proxySigners(bridge as unknown as SignBridge, ACCOUNT, IDENTITY, () => state.job);
  const call = (method: string, ...args: unknown[]) =>
    (signers.spark[method] as (...rest: unknown[]) => Promise<unknown>)(...args);
  /** `forwarded` when the device was asked, otherwise the refusal code of the proxy. */
  const sign = (bytes: Buffer) =>
    call('signMessage', bytes).then(
      () => 'forwarded',
      (error: unknown) => (error as SignRefusedError).code,
    );
  const forwarded = () => bridge.call.mock.calls.filter((entry) => entry[3] === 'signMessage');
  const as = (job: SignJob) => {
    state.job = job;
  };
  return { as, bridge, call, forwarded, sign };
}

/** A wallet that has prepared the claim of TRANSFER in the job `claim` and may have its message signed. */
async function claiming() {
  const open = wallet();
  await open.call('prepareClaim', claimRequest());
  return open;
}

describe('the claim message of the proxy signer', () => {
  it('is, written out field by field, what SDK 0.28.3 asked signMessage to sign for a real claim', async () => {
    const operators: Operator[] = vector.operatorPackages.map((item) => [
      Buffer.from(item.operatorIdentifier, 'hex'),
      Buffer.from(item.encryptedPackage, 'hex'),
    ]);
    expect(message(vector.transferId, operators).toString('hex')).toBe(vector.message);
    const open = wallet(() => prepared(operators));
    await open.call('prepareClaim', claimRequest(vector.transferId));
    expect(await open.sign(Buffer.from(vector.message, 'hex'))).toBe('forwarded');
    expect(open.forwarded()).toEqual([
      [ACCOUNT, CLAIM, 'spark', 'signMessage', [new Uint8Array(Buffer.from(vector.message, 'hex'))]],
    ]);
  });

  it('forwards the message of the claim the device prepared', async () => {
    const open = await claiming();
    expect(await open.sign(message())).toBe('forwarded');
    expect(open.forwarded()).toHaveLength(1);
  });

  describe('a near miss is refused and leaves the message of the claim signable', () => {
    const count = fields().length;

    it.each(fields().map((field, index) => [field.name, index] as const))(
      'one bit changed in %s',
      async (_name, index) => {
        const open = await claiming();
        const changed = fields();
        changed[index] = { ...changed[index], bytes: Buffer.from(changed[index].bytes) };
        changed[index].bytes[changed[index].bytes.length - 1] ^= 1;
        expect(await open.sign(join(changed))).toBe(SIGN_MESSAGE_REFUSAL);
        expect(open.forwarded()).toEqual([]);
        expect(await open.sign(message())).toBe('forwarded');
      },
    );

    it.each(fields().map((field, index) => [field.name, index] as const))('%s left out', async (_name, index) => {
      const open = await claiming();
      expect(await open.sign(join(fields().filter((_, at) => at !== index)))).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toEqual([]);
      expect(await open.sign(message())).toBe('forwarded');
    });

    const extra: Operator = [identifier(4), Buffer.from([0x41])];
    const nearMisses: [string, () => Buffer][] = [
      ['a trailing byte', () => Buffer.concat([message(), Buffer.from([0])])],
      ['a leading byte', () => Buffer.concat([Buffer.from([0]), message()])],
      ['the last byte missing', () => message().subarray(0, message().length - 1)],
      ['the first byte missing', () => message().subarray(1)],
      ['only the tags and the transfer id', () => join(fields().slice(0, 4))],
      [
        'the first half right and the rest zero',
        () => {
          const bytes = message();
          return Buffer.concat([bytes.subarray(0, bytes.length / 2), Buffer.alloc(bytes.length - bytes.length / 2)]);
        },
      ],
      [
        'the right start and another end of the same length',
        () => {
          const bytes = message();
          bytes[bytes.length - 1] ^= 0xff;
          return bytes;
        },
      ],
      ['the message twice', () => Buffer.concat([message(), message()])],
      [
        'an extra field at the end: a fourth operator, the count unchanged',
        () => {
          const more = fields(TRANSFER, [...OPERATORS, extra]).slice(count);
          return Buffer.concat([message(), join(more)]);
        },
      ],
      ['a fourth operator, counted', () => message(TRANSFER, [...OPERATORS, extra])],
      ['one operator fewer, counted', () => message(TRANSFER, OPERATORS.slice(0, 2))],
      [
        'the operators in another order',
        () => {
          const list = fields();
          return join([...list.slice(0, 6), ...list.slice(10, 14), ...list.slice(6, 10), ...list.slice(14)]);
        },
      ],
      [
        'the packages of two operators exchanged',
        () => message(TRANSFER, [[OPERATORS[0][0], OPERATORS[1][1]], [OPERATORS[1][0], OPERATORS[0][1]], OPERATORS[2]]),
      ],
      [
        'the identifiers as 32 raw bytes instead of hex text',
        () => {
          const list = fields();
          for (const [at, [operator]] of OPERATORS.entries()) {
            list[6 + 4 * at] = { name: '', bytes: uint64(operator.length) };
            list[7 + 4 * at] = { name: '', bytes: operator };
          }
          return join(list);
        },
      ],
      [
        'the identifiers in upper-case hex',
        () => {
          const list = fields();
          for (const at of OPERATORS.keys()) {
            list[7 + 4 * at] = { name: '', bytes: Buffer.from(list[7 + 4 * at].bytes.toString().toUpperCase()) };
          }
          return join(list);
        },
      ],
      [
        'lengths of four bytes instead of eight',
        () =>
          join(
            fields().map((field) =>
              field.name.startsWith('the length') ? { ...field, bytes: field.bytes.subarray(4) } : field,
            ),
          ),
      ],
      [
        'lengths in little-endian',
        () =>
          join(
            fields().map((field) =>
              field.name.startsWith('the length') ? { ...field, bytes: Buffer.from(field.bytes).reverse() } : field,
            ),
          ),
      ],
      ['the tag once', () => join(fields().slice(1))],
      [
        'the tag of other words',
        () => {
          const list = fields();
          const other = tagOf(['spark', 'transfer', 'signing payload']);
          list[0] = { name: '', bytes: other };
          list[1] = { name: '', bytes: other };
          return join(list);
        },
      ],
      [
        'the tag as the words themselves',
        () => Buffer.concat([Buffer.from('sparkclaimsigning payload'), join(fields().slice(2))]),
      ],
      [
        'the transfer id as text',
        () => {
          const list = fields();
          list[2] = { name: '', bytes: uint64(TRANSFER.length) };
          list[3] = { name: '', bytes: Buffer.from(TRANSFER) };
          return join(list);
        },
      ],
      ['another transfer id', () => message(OTHER_TRANSFER)],
      ['the same transfer with the packages of another claim', () => message(TRANSFER, OTHER_OPERATORS)],
      ['another claim altogether, as on another network', () => message(OTHER_TRANSFER, OTHER_OPERATORS)],
      ['the SHA-256 of the message', () => createHash('sha256').update(message()).digest()],
      ['the message as hex text', () => Buffer.from(message().toString('hex'))],
      ['no bytes', () => Buffer.alloc(0)],
    ];

    it.each(nearMisses)('%s', async (_label, nearMiss) => {
      const open = await claiming();
      expect(nearMiss().equals(message())).toBe(false);
      expect(await open.sign(nearMiss())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toEqual([]);
      expect(await open.sign(message())).toBe('forwarded');
      expect(open.forwarded()).toHaveLength(1);
    });
  });

  it('sorts the operators by identifier, whatever order the device answers them in', async () => {
    const open = wallet(() => prepared([OPERATORS[2], OPERATORS[0], OPERATORS[1]]));
    await open.call('prepareClaim', claimRequest());
    const list = fields();
    const answered = join([...list.slice(0, 6), ...list.slice(14), ...list.slice(6, 14)]);
    expect(await open.sign(answered)).toBe(SIGN_MESSAGE_REFUSAL);
    expect(await open.sign(message())).toBe('forwarded');
  });

  it('carries of the request only the transfer id: network, amount and leaves are bound through it alone', async () => {
    const open = wallet();
    await open.call(
      'prepareClaim',
      claimRequest(TRANSFER, {
        network: 'regtest',
        amountSat: 21,
        leaves: [{ id: 'leaf-1', value: 21 }],
        threshold: 9,
      }),
    );
    expect(await open.sign(message())).toBe('forwarded');
  });

  describe('once per claim', () => {
    it('refuses the same message a second time', async () => {
      const open = await claiming();
      expect(await open.sign(message())).toBe('forwarded');
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toHaveLength(1);
    });

    it('counts the message as used when the device does not sign it', async () => {
      const open = await claiming();
      open.bridge.call.mockRejectedValueOnce(new SignRefusedError('policy'));
      expect(await open.sign(message())).toBe('policy');
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toHaveLength(1);
    });

    it('signs for a claim that is prepared again only the message of the new answer, once', async () => {
      let operators = OPERATORS;
      const open = wallet(() => prepared(operators));
      await open.call('prepareClaim', claimRequest());
      operators = OTHER_OPERATORS;
      await open.call('prepareClaim', claimRequest());
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(await open.sign(message(TRANSFER, OTHER_OPERATORS))).toBe('forwarded');
      expect(await open.sign(message(TRANSFER, OTHER_OPERATORS))).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toHaveLength(1);
    });

    it('signs no message of a claim while it is prepared again, nor when that attempt fails', async () => {
      const open = await claiming();
      let asked: Promise<string> | undefined;
      open.bridge.call.mockImplementationOnce(async () => {
        // The device has the new `prepareClaim`; the message of the earlier attempt is asked for meanwhile.
        asked = open.sign(message());
        await asked;
        throw new SignRefusedError('policy');
      });
      await expect(open.call('prepareClaim', claimRequest())).rejects.toThrow(SignRefusedError);
      expect(await asked).toBe(SIGN_MESSAGE_REFUSAL);
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toEqual([]);
    });

    it('signs one message for each of two claims, in any order', async () => {
      const open = wallet();
      await open.call('prepareClaim', claimRequest());
      await open.call('prepareClaim', claimRequest(OTHER_TRANSFER));
      expect(await open.sign(message(OTHER_TRANSFER))).toBe('forwarded');
      expect(await open.sign(message())).toBe('forwarded');
      expect(await open.sign(message(OTHER_TRANSFER))).toBe(SIGN_MESSAGE_REFUSAL);
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toHaveLength(2);
    });
  });

  describe('the job', () => {
    const send = (id: string): SignJob => ({ job: 'send', jobRef: id });

    it('is a sync or a send, nothing else', () => {
      expect([...CLAIM_JOBS].sort()).toEqual(['claim', 'send']);
    });

    it.each([
      ['a sync', CLAIM],
      ['a send', send('send-1')],
    ])('forwards the message in the job that prepared the claim: %s', async (_label, job) => {
      const open = wallet();
      open.as(job);
      await open.call('prepareClaim', claimRequest());
      expect(await open.sign(message())).toBe('forwarded');
      expect(open.forwarded()).toEqual([[ACCOUNT, job, 'spark', 'signMessage', [new Uint8Array(message())]]]);
    });

    it.each<[string, SignJob, SignJob]>([
      ['a claim of a sync in the job session', CLAIM, { job: 'session', jobRef: null }],
      ['a claim of a sync in a receive', CLAIM, { job: 'receive', jobRef: 'receive-1' }],
      ['a claim of a sync in a send', CLAIM, send('send-1')],
      ['a claim of a send in a sync', send('send-1'), CLAIM],
      ['a claim of a send in another send', send('send-1'), send('send-2')],
      ['a claim of a send in a receive of the same reference', send('send-1'), { job: 'receive', jobRef: 'send-1' }],
    ])('refuses the message of %s, and forwards it back in its own job', async (_label, preparedIn, askedIn) => {
      const open = wallet();
      open.as(preparedIn);
      await open.call('prepareClaim', claimRequest());
      open.as(askedIn);
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toEqual([]);
      open.as(preparedIn);
      expect(await open.sign(message())).toBe('forwarded');
    });

    it.each<[string, SignJob]>([
      ['the job session', { job: 'session', jobRef: null }],
      ['a receive', { job: 'receive', jobRef: 'receive-1' }],
    ])('opens no message for a claim prepared in %s', async (_label, job) => {
      const open = wallet();
      open.as(job);
      await open.call('prepareClaim', claimRequest());
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      open.as(CLAIM);
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toEqual([]);
    });

    it('takes the job of a claim when its prepareClaim is asked, not when the device answers', async () => {
      const open = wallet();
      open.bridge.call.mockImplementationOnce(async () => {
        open.as(send('send-1'));
        return prepared();
      });
      await open.call('prepareClaim', claimRequest());
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      open.as(CLAIM);
      expect(await open.sign(message())).toBe('forwarded');
    });
  });

  it('refuses the message of a claim another wallet prepared', async () => {
    const first = await claiming();
    const second = wallet();
    expect(await second.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
    expect(second.forwarded()).toEqual([]);
    expect(await first.sign(message())).toBe('forwarded');
  });

  it('refuses the message of a claim that was never prepared', async () => {
    const open = wallet();
    expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
    expect(open.bridge.call).not.toHaveBeenCalled();
  });

  describe('a request whose transfer id is no UUID in lower case', () => {
    // The 16 bytes a transfer id of another spelling would stand for, were its form not checked.
    const bytesOf = (transferId: string) => Buffer.from(transferId.replace(/[^0-9a-f]/gi, ''), 'hex');
    const messageFor = (transferId: string) => {
      const list = fields();
      const id = bytesOf(transferId);
      list[2] = { name: '', bytes: uint64(id.length) };
      list[3] = { name: '', bytes: id };
      return join(list);
    };

    it.each([
      ['in upper case', TRANSFER.toUpperCase()],
      ['without dashes', TRANSFER.replace(/-/g, '')],
      ['in braces', `{${TRANSFER}}`],
      ['with a space before it', ` ${TRANSFER}`],
      ['with a line end after it', `${TRANSFER}\n`],
      ['one digit short', TRANSFER.slice(0, -1)],
      ['one digit long', `${TRANSFER}0`],
      ['with the dashes elsewhere', '01a26576a-3f9-7f03-8dc2-a1264c16aaad'],
      ['that is text', 'transfer-1'],
    ])('opens no message for an id %s, though the device answers the claim', async (_label, transferId) => {
      const open = wallet();
      expect(await open.call('prepareClaim', claimRequest(transferId))).toEqual(prepared());
      // Neither the message such an id would stand for, nor the message of the id in its proper form.
      expect(await open.sign(messageFor(transferId))).toBe(SIGN_MESSAGE_REFUSAL);
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toEqual([]);
    });

    it.each([
      ['a number', 7],
      ['a list', [TRANSFER]],
      ['missing', undefined],
    ])('opens no message for an id that is %s', async (_label, transferId) => {
      const open = wallet();
      await open.call('prepareClaim', { ...claimRequest(), transferId });
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toEqual([]);
    });

    it('opens no message for a call without a request, and keeps the message of a proper claim', async () => {
      const open = await claiming();
      await open.call('prepareClaim');
      await open.call('prepareClaim', claimRequest(TRANSFER.toUpperCase()));
      expect(await open.sign(message())).toBe('forwarded');
    });
  });

  describe('a claim that is prepared again and not answered', () => {
    it.each([
      ['the device refuses the new prepareClaim', () => new SignRefusedError('policy')],
      ['the device does not answer the new prepareClaim', () => new SignTimeoutError()],
    ])('has no signable message left when %s', async (_label, failure) => {
      const open = await claiming();
      const error = failure();
      open.bridge.call.mockReset();
      open.bridge.call.mockRejectedValueOnce(error);
      await expect(open.call('prepareClaim', claimRequest())).rejects.toBe(error);
      open.bridge.call.mockImplementation(async (...args: unknown[]) =>
        args[3] === 'prepareClaim' ? prepared() : { bytes: [9] },
      );
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toEqual([]);
      // The next attempt that the device answers opens its message again.
      await open.call('prepareClaim', claimRequest());
      expect(await open.sign(message())).toBe('forwarded');
    });

    it('keeps the message of another transfer', async () => {
      const open = wallet();
      await open.call('prepareClaim', claimRequest());
      await open.call('prepareClaim', claimRequest(OTHER_TRANSFER));
      open.bridge.call.mockRejectedValueOnce(new SignRefusedError('policy'));
      await expect(open.call('prepareClaim', claimRequest())).rejects.toBeInstanceOf(SignRefusedError);
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(await open.sign(message(OTHER_TRANSFER))).toBe('forwarded');
    });
  });

  describe('the size of a claim message', () => {
    /** One operator whose package makes the whole message `bytes` long (104 + 80 + the package). */
    const sized = (bytes: number): Operator[] => [[identifier(1), Buffer.alloc(bytes - 184, 7)]];

    it('is bounded by the largest answer wallet-api stores', () => {
      expect(MAX_CLAIM_MESSAGE_BYTES).toBe(SPARK_LIMITS.maxAnswerBytes);
    });

    it('forwards a message of exactly the longest length', async () => {
      const operators = sized(MAX_CLAIM_MESSAGE_BYTES);
      expect(message(TRANSFER, operators)).toHaveLength(MAX_CLAIM_MESSAGE_BYTES);
      const open = wallet(() => prepared(operators));
      await open.call('prepareClaim', claimRequest());
      expect(await open.sign(message(TRANSFER, operators))).toBe('forwarded');
    });

    it('opens no message that is one byte longer, and drops the earlier message of the transfer all the same', async () => {
      let operators = OPERATORS;
      const open = wallet(() => prepared(operators));
      await open.call('prepareClaim', claimRequest());
      operators = sized(MAX_CLAIM_MESSAGE_BYTES + 1);
      expect(message(TRANSFER, operators)).toHaveLength(MAX_CLAIM_MESSAGE_BYTES + 1);
      await open.call('prepareClaim', claimRequest());
      expect(await open.sign(message(TRANSFER, operators))).toBe(SIGN_MESSAGE_REFUSAL);
      expect(await open.sign(message())).toBe(SIGN_MESSAGE_REFUSAL);
      expect(open.forwarded()).toEqual([]);
    });
  });
});
