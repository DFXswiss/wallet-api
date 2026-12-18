import { HttpException } from '@nestjs/common';
import { schnorr } from '@noble/curves/secp256k1';
import {
  buildTree,
  compactSize,
  fromHex,
  isXOnlyKey,
  leafHash,
  p2mrProgram,
  sha256,
  toHex,
} from '../../src/waystone/p2mr';
import {
  Transaction,
  parseTransaction,
  serializeTransaction,
  signatureMessage,
} from '../../src/waystone/p2mr-transaction';
import { verifyP2mrInput } from '../../src/waystone/p2mr-verify';
import {
  EXPERIMENT_MARKER,
  MAX_VERIFY_INPUTS,
  SYNTHETIC_PREVOUT_LABEL,
  UNSUPPORTED_PARTS,
  WaystoneRegtestService,
  experimentLeaves,
} from '../../src/waystone/waystone-regtest.service';

const service = new WaystoneRegtestService();
/** A test key of this file only: the device makes a disposable key of its own for each run. */
const PRIVATE_KEY = sha256(new TextEncoder().encode('dfx.swiss/waystone-regtest/test-key'));
const PUBLIC_KEY = toHex(schnorr.getPublicKey(PRIVATE_KEY));

function refusal(run: () => unknown): [number, string] {
  try {
    run();
  } catch (error) {
    return [(error as HttpException).getStatus(), ((error as HttpException).getResponse() as { code: string }).code];
  }
  throw new Error('Expected a refusal');
}

/** The prepared spend of the test key, signed through leaf 0, as a verify request. */
function signedRequest(signature?: Uint8Array) {
  const answer = service.prepare(PUBLIC_KEY);
  const sig = signature ?? schnorr.sign(fromHex(answer.spend.sigHash), PRIVATE_KEY);
  return {
    unsignedTx: answer.spend.unsignedTx,
    prevouts: answer.spend.prevouts,
    inputIndex: 0,
    witness: [toHex(sig), answer.leaves[0].script, answer.leaves[0].controlBlock],
  };
}

describe('POST prepare of the Waystone regtest experiment (service)', () => {
  it('answers the two-leaf P2MR output of the key and a synthetic spend, deterministically', () => {
    const answer = service.prepare(PUBLIC_KEY);
    expect(service.prepare(PUBLIC_KEY)).toEqual(answer);
    expect(answer).toMatchObject({
      network: 'regtest',
      blockchain: 'BitcoinRegtest',
      broadcast: false,
      sources: { bip360: { version: '0.13.0', commit: '01b72c1d9261c9c8fef2708387824180c217ee4f' } },
    });
    expect(answer.leaves.map((leaf) => [leaf.leafVersion, leaf.script])).toEqual([
      [192, `20${PUBLIC_KEY}ac`],
      [192, `029000b27520${PUBLIC_KEY}ac`],
    ]);
    const [leaf0, leaf1] = answer.leaves;
    expect(leaf0.leafHash).toBe(toHex(leafHash(fromHex(leaf0.script), 0xc0)));
    expect(leaf0.controlBlock).toBe(`c1${leaf1.leafHash}`);
    expect(leaf1.controlBlock).toBe(`c1${leaf0.leafHash}`);
    expect(answer.output.scriptPubKey).toBe(`5220${answer.output.merkleRoot}`);
    expect(answer.output.address).toMatch(/^bcrt1z[02-9ac-hj-np-z]{58}$/);
    expect(answer.unsupported.map((entry) => entry.part)).toEqual([
      'waystoneLeafType',
      'secp521r1Schnorr',
      'shrincs',
      'hybridKeys',
      'consensus',
    ]);
    expect(answer.unsupported).toBe(UNSUPPORTED_PARTS);

    const tx = parseTransaction(fromHex(answer.spend.unsignedTx));
    const root = fromHex(answer.output.merkleRoot);
    expect(tx).toEqual({
      version: 2,
      inputs: [
        {
          txid: sha256(new TextEncoder().encode(SYNTHETIC_PREVOUT_LABEL), root),
          vout: 0,
          scriptSig: new Uint8Array(0),
          sequence: 0xfffffffd,
        },
      ],
      outputs: [
        { amount: 99_000n, script: fromHex(answer.output.scriptPubKey) },
        { amount: 0n, script: fromHex(`6a1f${Buffer.from(EXPERIMENT_MARKER).toString('hex')}`) },
      ],
      lockTime: 0,
    });
    expect(answer.spend).toMatchObject({
      inputIndex: 0,
      prevouts: [{ amountSats: 100_000, scriptPubKey: answer.output.scriptPubKey }],
      leafIndex: 0,
      hashType: 0,
    });
    const message = signatureMessage(
      tx,
      0,
      [{ amountSats: 100_000n, scriptPubKey: fromHex(answer.output.scriptPubKey) }],
      0,
      fromHex(leaf0.leafHash),
    );
    expect(toHex(message!.sigHash)).toBe(answer.spend.sigHash);
  });

  it('gives another key another output', () => {
    const other = toHex(schnorr.getPublicKey(sha256(new TextEncoder().encode('another key'))));
    expect(service.prepare(other).output.merkleRoot).not.toBe(service.prepare(PUBLIC_KEY).output.merkleRoot);
  });

  it('has a sigHash that verifies a signature of the key, through POST verify', () => {
    expect(service.verify(signedRequest())).toEqual({
      valid: true,
      leafVersion: 192,
      merkleRoot: service.prepare(PUBLIC_KEY).output.merkleRoot,
    });
  });

  it('refuses a tampered signature, a signature of another key and one with another hash type', () => {
    const answer = service.prepare(PUBLIC_KEY);
    const good = schnorr.sign(fromHex(answer.spend.sigHash), PRIVATE_KEY);
    const tampered = Uint8Array.from(good);
    tampered[10] ^= 0x01;
    const otherKey = schnorr.sign(fromHex(answer.spend.sigHash), sha256(new TextEncoder().encode('another key')));
    const withAll = Uint8Array.from([...good, 0x01]);
    for (const signature of [tampered, otherKey, withAll]) {
      expect(service.verify(signedRequest(signature))).toMatchObject({ valid: false, error: 'invalid-signature' });
    }
  });

  it.each([
    ['upper case', PUBLIC_KEY.toUpperCase()],
    ['too short', PUBLIC_KEY.slice(2)],
    ['too long', `${PUBLIC_KEY}00`],
    ['not hex', 'g'.repeat(64)],
    ['a compressed key', `02${PUBLIC_KEY}`],
    ['not on the curve (at least p)', 'ff'.repeat(32)],
  ])('refuses a key that is %s with 400 WaystonePublicKeyInvalid', (_case, key) => {
    expect(refusal(() => service.prepare(key))).toEqual([400, 'WaystonePublicKeyInvalid']);
  });
});

describe('POST verify of the Waystone regtest experiment (service)', () => {
  const answer = service.prepare(PUBLIC_KEY);
  const base = signedRequest();
  const tx = parseTransaction(fromHex(base.unsignedTx));
  const segwit = (() => {
    const raw = fromHex(base.unsignedTx);
    // version, marker and flag, the body, one empty witness stack, lock time.
    return toHex(Uint8Array.from([...raw.slice(0, 4), 0x00, 0x01, ...raw.slice(4, -4), 0x00, ...raw.slice(-4)]));
  })();
  const manyInputs = toHex(
    serializeTransaction({ ...tx, inputs: Array.from({ length: MAX_VERIFY_INPUTS + 1 }, () => tx.inputs[0]) }),
  );
  const noInputs = toHex(serializeTransaction({ ...tx, inputs: [] }));

  it.each([
    ['a transaction that is not hex', { unsignedTx: 'zz' }],
    ['a transaction of an odd length', { unsignedTx: base.unsignedTx.slice(1) }],
    ['a transaction over 100000 bytes', { unsignedTx: '00'.repeat(100_001) }],
    ['a transaction that cannot be read', { unsignedTx: base.unsignedTx.slice(0, -2) }],
    ['a transaction with witness data', { unsignedTx: segwit }],
    ['a transaction without inputs', { unsignedTx: noInputs }],
    ['a transaction with more than 8 inputs', { unsignedTx: manyInputs }],
    ['fewer prevouts than inputs', { prevouts: [] }],
    ['more prevouts than inputs', { prevouts: [...base.prevouts, ...base.prevouts] }],
    ['a prevout that is no object', { prevouts: [null] }],
    ['an amount as a string', { prevouts: [{ ...base.prevouts[0], amountSats: '100000' }] }],
    ['a negative amount', { prevouts: [{ ...base.prevouts[0], amountSats: -1 }] }],
    ['a fractional amount', { prevouts: [{ ...base.prevouts[0], amountSats: 1.5 }] }],
    ['an amount over 21 million BTC', { prevouts: [{ ...base.prevouts[0], amountSats: 2_100_000_000_000_001 }] }],
    ['a scriptPubKey that is not hex', { prevouts: [{ ...base.prevouts[0], scriptPubKey: 'xy' }] }],
    ['a scriptPubKey over 10000 bytes', { prevouts: [{ ...base.prevouts[0], scriptPubKey: '00'.repeat(10_001) }] }],
    ['a negative input index', { inputIndex: -1 }],
    ['an input index without an input', { inputIndex: 1 }],
    ['more than 16 witness elements', { witness: Array.from({ length: 17 }, () => '00') }],
    ['a witness element that is not hex', { witness: ['0g'] }],
    ['a witness element over 4097 bytes', { witness: ['00'.repeat(4098)] }],
  ])('refuses %s with 400 WaystoneRequestInvalid', (_case, change) => {
    expect(refusal(() => service.verify({ ...base, ...change }))).toEqual([400, 'WaystoneRequestInvalid']);
  });

  it('takes hex in either case and the largest allowed request', () => {
    expect(service.verify({ ...base, witness: base.witness.map((element) => element.toUpperCase()) })).toMatchObject({
      valid: true,
    });
    expect(service.verify({ ...base, witness: [...Array(15).fill('01'), 'c1'.padEnd(8194, '0')] })).toMatchObject({
      valid: false,
    });
  });

  it.each([
    [
      'an output that is not P2MR',
      { prevouts: [{ amountSats: 100_000, scriptPubKey: `5120${'00'.repeat(32)}` }] },
      'not-p2mr-output',
    ],
    [
      'a script other than <key> OP_CHECKSIG',
      { witness: [base.witness[0], answer.leaves[1].script, answer.leaves[1].controlBlock] },
      'unsupported-script',
    ],
    ['an empty signature', { witness: ['', base.witness[1], base.witness[2]] }, 'missing-signature'],
    ['no signature', { witness: [base.witness[1], base.witness[2]] }, 'missing-signature'],
    [
      'two stack elements',
      { witness: ['01', base.witness[0], base.witness[1], base.witness[2]] },
      'unexpected-stack-size',
    ],
    [
      'a 63-byte signature',
      { witness: [base.witness[0].slice(2), base.witness[1], base.witness[2]] },
      'invalid-signature',
    ],
    [
      'a 66-byte signature',
      { witness: [`${base.witness[0]}0101`, base.witness[1], base.witness[2]] },
      'invalid-signature',
    ],
    [
      'the hash type 0x00 in a 65-byte signature',
      { witness: [`${base.witness[0]}00`, base.witness[1], base.witness[2]] },
      'invalid-hash-type',
    ],
    [
      'an empty last element (no annex)',
      { witness: [base.witness[0], base.witness[1], ''] },
      'invalid-control-block-size',
    ],
  ])('answers %s with %s', (_case, change, error) => {
    expect(service.verify({ ...base, ...change })).toMatchObject({ valid: false, error });
  });

  it('refuses SIGHASH_SINGLE without an output at the input index by its hash type (BIP-341)', () => {
    const single: Transaction = { ...tx, outputs: [] };
    const prevouts = [{ amountSats: 100_000n, scriptPubKey: fromHex(answer.output.scriptPubKey) }];
    expect(signatureMessage(single, 0, prevouts, 0x03, fromHex(answer.leaves[0].leafHash))).toBeUndefined();
    const witness = [
      Uint8Array.from([...fromHex(base.witness[0]), 0x03]),
      fromHex(base.witness[1]),
      fromHex(base.witness[2]),
    ];
    expect(verifyP2mrInput(single, 0, prevouts, witness)).toMatchObject({ valid: false, error: 'invalid-hash-type' });
  });

  it('checks the signature against the key of the leaf, also when that key does not lift', () => {
    const notOnCurve = `20${'ff'.repeat(32)}ac`;
    const tree = buildTree({ script: fromHex(notOnCurve), leafVersion: 0xc0 });
    const scriptPubKey = toHex(fromHex(`5220${toHex(tree.merkleRoot)}`));
    expect(
      service.verify({
        ...base,
        prevouts: [{ amountSats: 100_000, scriptPubKey }],
        witness: [base.witness[0], notOnCurve, toHex(tree.leaves[0].controlBlock)],
      }),
    ).toMatchObject({ valid: false, error: 'invalid-signature' });
  });
});

describe('the primitives of the experiment', () => {
  it('encodes compact sizes', () => {
    expect(toHex(compactSize(0xfc))).toBe('fc');
    expect(toHex(compactSize(0xfd))).toBe('fdfd00');
    expect(toHex(compactSize(0xffff))).toBe('fdffff');
    expect(toHex(compactSize(0x10000))).toBe('fe00000100');
  });

  it('reads long compact sizes and refuses non-canonical, oversized and truncated ones, and trailing bytes', () => {
    const tx: Transaction = {
      version: 2,
      inputs: [{ txid: new Uint8Array(32), vout: 0, scriptSig: new Uint8Array(0x10000), sequence: 0 }],
      outputs: [{ amount: 1n, script: new Uint8Array(0xfd) }],
      lockTime: 0,
    };
    const raw = serializeTransaction(tx);
    expect(parseTransaction(raw)).toEqual(tx);
    const hex = toHex(raw);
    // 02000000 | input count 01 | txid | vout | script length fe00000100 ...
    const nonCanonical = `02000000fd0100${hex.slice(10)}`;
    expect(() => parseTransaction(fromHex(nonCanonical))).toThrow('non-canonical or oversized compact size');
    const oversized = `02000000ff0100000000000000${hex.slice(10)}`;
    expect(() => parseTransaction(fromHex(oversized))).toThrow('non-canonical or oversized compact size');
    expect(() => parseTransaction(fromHex(`${hex}00`))).toThrow('trailing bytes after the transaction');
    expect(() => parseTransaction(fromHex(hex.slice(0, 20)))).toThrow('transaction ends early');
    expect(() => parseTransaction(fromHex('020000'))).toThrow('transaction ends early');
  });

  it('reads a transaction with witness data', () => {
    const tx = parseTransaction(fromHex(signedRequest().unsignedTx));
    const raw = serializeTransaction(tx);
    const witnessed = Uint8Array.from([
      ...raw.slice(0, 4),
      0x00,
      0x01,
      ...raw.slice(4, -4),
      0x02,
      0x01,
      0xaa,
      0x00,
      ...raw.slice(-4),
    ]);
    expect(parseTransaction(witnessed).witnesses).toEqual([[Uint8Array.from([0xaa]), new Uint8Array(0)]]);
  });

  it('knows a P2MR program and an x-only key', () => {
    expect(p2mrProgram(fromHex(`5220${'11'.repeat(32)}`))).toEqual(fromHex('11'.repeat(32)));
    expect(p2mrProgram(fromHex(`5120${'11'.repeat(32)}`))).toBeUndefined();
    expect(p2mrProgram(fromHex(`5221${'11'.repeat(33)}`))).toBeUndefined();
    expect(p2mrProgram(fromHex(`5220${'11'.repeat(31)}`))).toBeUndefined();
    expect(isXOnlyKey(fromHex(PUBLIC_KEY))).toBe(true);
    expect(isXOnlyKey(fromHex(PUBLIC_KEY.slice(2)))).toBe(false);
    expect(isXOnlyKey(fromHex('ff'.repeat(32)))).toBe(false);
  });

  it('builds the two leaves of a key', () => {
    expect(experimentLeaves(fromHex(PUBLIC_KEY)).map(toHex)).toEqual([
      `20${PUBLIC_KEY}ac`,
      `029000b27520${PUBLIC_KEY}ac`,
    ]);
  });
});
