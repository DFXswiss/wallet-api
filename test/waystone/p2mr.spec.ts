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
import { Transaction, parseTransaction, serializeTransaction } from '../../src/waystone/p2mr-transaction';
import { WAYSTONE_DRAFTS } from '../../src/waystone/drafts';
import { signatureMessage } from '../../src/waystone/wayscript';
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
/** The whole Wayscript key: the key type byte of secp256k1 and its x-only key. */
const wayscriptKey = (privateKey: Uint8Array) => `01${toHex(schnorr.getPublicKey(privateKey))}`;
const PUBLIC_KEY = wayscriptKey(PRIVATE_KEY);

function refusal(run: () => unknown): [number, string] {
  try {
    run();
  } catch (error) {
    return [(error as HttpException).getStatus(), ((error as HttpException).getResponse() as { code: string }).code];
  }
  throw new Error('Expected a refusal');
}

/** A signature with its hash type byte, SIGHASH_ALL as the prepared spend asks for. */
function sign(sigHash: string, privateKey = PRIVATE_KEY, hashType = 0x01): Uint8Array {
  return Uint8Array.from([...schnorr.sign(fromHex(sigHash), privateKey), hashType]);
}

/** The prepared spend of the test key, signed through leaf 0, as a verify request. */
function signedRequest(signature?: Uint8Array) {
  const answer = service.prepare(PUBLIC_KEY);
  const sig = signature ?? sign(answer.spend.sigHash);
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
      rulesVersion: 3,
      sources: WAYSTONE_DRAFTS,
    });
    expect(answer.leaves.map((leaf) => [leaf.leafVersion, leaf.script])).toEqual([
      [0xc2, `21${PUBLIC_KEY}ac`],
      [0xc2, `029000b27521${PUBLIC_KEY}ac`],
    ]);
    const [leaf0, leaf1] = answer.leaves;
    expect(leaf0.leafHash).toBe(toHex(leafHash(fromHex(leaf0.script), 0xc2)));
    expect(leaf0.controlBlock).toBe(`c2${leaf1.leafHash}`);
    expect(leaf1.controlBlock).toBe(`c2${leaf0.leafHash}`);
    expect(answer.output.scriptPubKey).toBe(`5220${answer.output.merkleRoot}`);
    expect(answer.output.address).toMatch(/^bcrt1z[02-9ac-hj-np-z]{58}$/);
    expect(answer.unsupported.map((entry) => entry.part)).toEqual(['generalScripts', 'consensus']);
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
      hashType: 1,
    });
    const message = signatureMessage(
      {
        tx,
        inputIndex: 0,
        prevouts: [{ amountSats: 100_000n, scriptPubKey: fromHex(answer.output.scriptPubKey) }],
        annexes: [undefined],
        tapleafHash: fromHex(leaf0.leafHash),
        merklePath: fromHex(leaf1.leafHash),
        publicKey: fromHex(PUBLIC_KEY),
      },
      1,
    );
    expect(toHex(message!.hash)).toBe(answer.spend.sigHash);
  });

  it('gives another key another output', () => {
    const other = wayscriptKey(sha256(new TextEncoder().encode('another key')));
    expect(service.prepare(other).output.merkleRoot).not.toBe(service.prepare(PUBLIC_KEY).output.merkleRoot);
  });

  it('has a sigHash that verifies a signature of the key, through POST verify', () => {
    expect(service.verify(signedRequest())).toEqual({
      valid: true,
      leafVersion: 0xc2,
      merkleRoot: service.prepare(PUBLIC_KEY).output.merkleRoot,
    });
  });

  it('refuses a tampered signature, a signature of another key and one with another hash type', () => {
    const answer = service.prepare(PUBLIC_KEY);
    const tampered = sign(answer.spend.sigHash);
    tampered[10] ^= 0x01;
    const otherKey = sign(answer.spend.sigHash, sha256(new TextEncoder().encode('another key')));
    const withNone = sign(answer.spend.sigHash, PRIVATE_KEY, 0x02);
    for (const signature of [tampered, otherKey, withNone]) {
      expect(service.verify(signedRequest(signature))).toMatchObject({ valid: false, error: 'invalid-signature' });
    }
  });

  it.each([
    ['upper case', PUBLIC_KEY.toUpperCase()],
    ['too short', PUBLIC_KEY.slice(2)],
    ['too long', `${PUBLIC_KEY}00`],
    ['not hex', 'g'.repeat(64)],
    ['an x-only key without its key type byte', PUBLIC_KEY.slice(2)],
    ['of an undefined key type', `04${PUBLIC_KEY.slice(2)}`],
    ['not on the curve (at least p)', `01${'ff'.repeat(32)}`],
    ['empty', ''],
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
    ['a witness element over 6000 bytes', { witness: ['00'.repeat(6001)] }],
    ['annexes of another number than the inputs', { annexes: [] }],
    ['an annex that is not hex', { annexes: ['5'] }],
    ['an annex that is no string', { annexes: [80] }],
    ['an annex of the checked input beside its witness', { annexes: ['50'] }],
  ])('refuses %s with 400 WaystoneRequestInvalid', (_case, change) => {
    expect(refusal(() => service.verify({ ...base, ...change }))).toEqual([400, 'WaystoneRequestInvalid']);
  });

  it('takes hex in either case and the largest allowed request', () => {
    expect(service.verify({ ...base, witness: base.witness.map((element) => element.toUpperCase()) })).toMatchObject({
      valid: true,
    });
    expect(service.verify({ ...base, witness: [...Array(15).fill('01'), 'c2'.padEnd(12_000, '0')] })).toMatchObject({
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
      'a script other than <public key> OP_CHECKSIG',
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
      'a 64-byte signature with a hash type',
      { witness: [base.witness[0].slice(2), base.witness[1], base.witness[2]] },
      'invalid-signature',
    ],
    [
      'a 67-byte signature',
      { witness: [`${base.witness[0]}0101`, base.witness[1], base.witness[2]] },
      'invalid-signature',
    ],
    [
      'the hash type 0x00',
      { witness: [`${base.witness[0].slice(0, -2)}00`, base.witness[1], base.witness[2]] },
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

  it('checks the signature against the key of the leaf, also when that key does not lift', () => {
    const notOnCurve = `2101${'ff'.repeat(32)}ac`;
    const tree = buildTree({ script: fromHex(notOnCurve), leafVersion: 0xc2 });
    expect(
      service.verify({
        ...base,
        prevouts: [{ amountSats: 100_000, scriptPubKey: `5220${toHex(tree.merkleRoot)}` }],
        witness: [base.witness[0], notOnCurve, 'c2'],
      }),
    ).toMatchObject({ valid: false, error: 'invalid-signature' });
  });

  it('takes the annex of another input only when that input spends a P2MR output', () => {
    const two = toHex(serializeTransaction({ ...tx, inputs: [tx.inputs[0], { ...tx.inputs[0], vout: 1 }] }));
    const request = (scriptPubKey: string, annex: string) => ({
      ...base,
      unsignedTx: two,
      prevouts: [base.prevouts[0], { amountSats: 1, scriptPubKey }],
      annexes: [null, annex],
    });
    const other = answer.output.scriptPubKey;
    expect(service.verify(request(other, '50aa'))).toMatchObject({ valid: false, error: 'invalid-signature' });
    expect(refusal(() => service.verify(request(other, '51')))).toEqual([400, 'WaystoneRequestInvalid']);
    expect(refusal(() => service.verify(request(`5120${'00'.repeat(32)}`, '50')))).toEqual([
      400,
      'WaystoneRequestInvalid',
    ]);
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
    expect(isXOnlyKey(fromHex(PUBLIC_KEY.slice(2)))).toBe(true);
    expect(isXOnlyKey(fromHex(PUBLIC_KEY))).toBe(false);
    expect(isXOnlyKey(fromHex('ff'.repeat(32)))).toBe(false);
  });

  it('builds the two leaves of a key', () => {
    expect(experimentLeaves(fromHex(PUBLIC_KEY)).map(toHex)).toEqual([
      `21${PUBLIC_KEY}ac`,
      `029000b27521${PUBLIC_KEY}ac`,
    ]);
  });
});
