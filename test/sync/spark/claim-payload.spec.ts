import { createHash } from 'node:crypto';
import { CLAIM_PAYLOAD_TAG, claimSigningPayload } from '../../../src/sync/spark/claim-payload';
import vector from './fixtures/claim-payload.json';

const TRANSFER_ID = '01a26576-a3f9-7f03-8dc2-a1264c16aaad';

function uint64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

/** The SDK's `TaggedHasher`, written out a second time. */
function expectedPayload(transferId: string, packages: [identifier: string, encrypted: number[]][]): string {
  const part = (bytes: Buffer) => Buffer.concat([uint64(bytes.length), bytes]);
  const tag = createHash('sha256')
    .update(Buffer.concat(['spark', 'claim', 'signing payload'].map((word) => part(Buffer.from(word)))))
    .digest();
  const sorted = [...packages].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.concat([
    tag,
    tag,
    part(Buffer.from(transferId.replace(/-/g, ''), 'hex')),
    part(uint64(sorted.length)),
    ...sorted.flatMap(([identifier, encrypted]) => [part(Buffer.from(identifier)), part(Buffer.from(encrypted))]),
  ]).toString('hex');
}

const identifier = (last: number) => ({ bytes: [...new Array<number>(31).fill(0), last] });
const hexIdentifier = (last: number) => `${'00'.repeat(31)}${last.toString(16).padStart(2, '0')}`;

function answer(...packages: [last: number, encrypted: number[]][]) {
  return {
    operatorPackages: packages.map(([last, encrypted]) => ({
      operatorIdentifier: identifier(last),
      encryptedPackage: encrypted,
    })),
  };
}

describe('claim signing payload', () => {
  it('is what SDK 0.28.3 asked signMessage to sign for a real claim', () => {
    const payload = claimSigningPayload(
      { transferId: vector.transferId },
      {
        operatorPackages: vector.operatorPackages.map((item) => ({
          operatorIdentifier: { bytes: [...Buffer.from(item.operatorIdentifier, 'hex')] },
          encryptedPackage: [...Buffer.from(item.encryptedPackage, 'hex')],
        })),
      },
    );
    expect(payload?.toString('hex')).toBe(vector.message);
  });

  it('starts with the tag twice: SHA-256 of the length-prefixed words spark, claim, signing payload', () => {
    expect(CLAIM_PAYLOAD_TAG.toString('hex')).toBe(vector.message.slice(0, 64));
    expect(vector.message.slice(64, 128)).toBe(vector.message.slice(0, 64));
  });

  it('carries the transfer id and the packages sorted by operator, each part with its length', () => {
    const payload = claimSigningPayload({ transferId: TRANSFER_ID }, answer([2, [9, 8]], [1, [7]], [3, []]));
    expect(payload?.toString('hex')).toBe(
      expectedPayload(TRANSFER_ID, [
        [hexIdentifier(1), [7]],
        [hexIdentifier(2), [9, 8]],
        [hexIdentifier(3), []],
      ]),
    );
  });

  it('reads bytes as number arrays and as Uint8Array', () => {
    const arrays = claimSigningPayload({ transferId: TRANSFER_ID }, answer([1, [7, 8]]));
    const typed = claimSigningPayload(
      { transferId: TRANSFER_ID },
      {
        operatorPackages: [
          {
            operatorIdentifier: { bytes: Uint8Array.from(identifier(1).bytes) },
            encryptedPackage: Uint8Array.of(7, 8),
          },
        ],
      },
    );
    expect(typed?.toString('hex')).toBe(arrays?.toString('hex'));
  });

  it('differs for another transfer, another package and another operator', () => {
    const base = claimSigningPayload({ transferId: TRANSFER_ID }, answer([1, [7]]))?.toString('hex');
    const other = (request: unknown, given: unknown) => claimSigningPayload(request, given)?.toString('hex');
    expect(other({ transferId: TRANSFER_ID.replace(/d$/, 'e') }, answer([1, [7]]))).not.toBe(base);
    expect(other({ transferId: TRANSFER_ID }, answer([1, [8]]))).not.toBe(base);
    expect(other({ transferId: TRANSFER_ID }, answer([2, [7]]))).not.toBe(base);
  });

  it.each([
    ['no request', undefined, answer([1, [7]])],
    ['a request without a transfer id', {}, answer([1, [7]])],
    ['a transfer id that is no UUID', { transferId: 'transfer-1' }, answer([1, [7]])],
    ['a transfer id in upper case', { transferId: TRANSFER_ID.toUpperCase() }, answer([1, [7]])],
    ['a transfer id that is no string', { transferId: 7 }, answer([1, [7]])],
    ['no answer', { transferId: TRANSFER_ID }, undefined],
    ['null as the answer', { transferId: TRANSFER_ID }, null],
    ['an answer without packages', { transferId: TRANSFER_ID }, {}],
    ['packages that are no list', { transferId: TRANSFER_ID }, { operatorPackages: {} }],
    ['an empty package list', { transferId: TRANSFER_ID }, { operatorPackages: [] }],
    ['a package that is no object', { transferId: TRANSFER_ID }, { operatorPackages: [null] }],
    ['a package without an identifier', { transferId: TRANSFER_ID }, { operatorPackages: [{ encryptedPackage: [7] }] }],
    [
      'an identifier of 31 bytes',
      { transferId: TRANSFER_ID },
      { operatorPackages: [{ operatorIdentifier: { bytes: new Array<number>(31).fill(0) }, encryptedPackage: [7] }] },
    ],
    [
      'an identifier that is no bytes',
      { transferId: TRANSFER_ID },
      {
        operatorPackages: [
          { operatorIdentifier: { bytes: [...new Array<number>(31).fill(0), 256] }, encryptedPackage: [7] },
        ],
      },
    ],
    [
      'a package without its encrypted bytes',
      { transferId: TRANSFER_ID },
      { operatorPackages: [{ operatorIdentifier: identifier(1) }] },
    ],
    [
      'encrypted bytes that are text',
      { transferId: TRANSFER_ID },
      { operatorPackages: [{ operatorIdentifier: identifier(1), encryptedPackage: 'ff' }] },
    ],
    ['two packages of one operator', { transferId: TRANSFER_ID }, answer([1, [7]], [1, [8]])],
  ])('has no payload for %s', (_label, request, given) => {
    expect(claimSigningPayload(request, given)).toBeUndefined();
  });
});
