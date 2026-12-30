import { bech32m } from '@scure/base';
import { compactSize, concatBytes, fromHex, leafHash, p2mrScriptPubKey, toHex } from '../../../src/waystone/p2mr';
import { Transaction, serializeTransaction } from '../../../src/waystone/p2mr-transaction';
import {
  DEMO_LEAF_VERSION,
  TRIPLE_CONTROL_BLOCK,
  TRIPLE_KEY_TYPE,
  TRIPLE_KEY_VERSION,
  TRIPLE_LEAF_SCRIPT_BYTES,
  TRIPLE_SIGNATURE_BYTES,
  isLiveKey,
  isTripleLeaf,
  isTripleWitness,
  liveOutput,
  tripleFeeSats,
  tripleVsize,
} from '../../../src/waystone/live/live-keys';
import { K1_KEY, P521_KEY, SHRINCS_KEY, TRIPLE_KEY, TRIPLE_SIG } from './live.fixtures';

/**
 * The triple key of the DFX test network v2 (README.md, "Triple key"), the contract with DFXswiss/packages: type
 * `secp256k1+secp521r1+shrincs`, flag and key version 0xa7, one leaf of version 0xc2 `4c93a7 || k1 || P521 || SHRINCS ||
 * ac`, control block c3, signature BIP340 (64) || P521 Schnorr (131) || SHRINCS stateless (5777) || 01 = 5973 bytes.
 */
describe('the triple key of the DFX test network v2', () => {
  const output = liveOutput(TRIPLE_KEY_TYPE, fromHex(TRIPLE_KEY));
  const leafHex = `4c93a7${TRIPLE_KEY}ac`;

  it('has the constants of the contract', () => {
    expect(TRIPLE_KEY_TYPE).toBe('secp256k1+secp521r1+shrincs');
    expect(TRIPLE_KEY_VERSION).toBe(0xa7);
    expect(TRIPLE_SIGNATURE_BYTES).toBe(5973);
    expect(TRIPLE_LEAF_SCRIPT_BYTES).toBe(150);
    expect(TRIPLE_CONTROL_BLOCK).toBe('c3');
    expect(TRIPLE_SIG.length / 2).toBe(5973);
  });

  it('builds the single leaf, its control block c3, its root and its bcrt1z address', () => {
    expect(toHex(output.leafScript)).toBe(leafHex);
    expect(output.leafScript.length).toBe(150);
    expect(output.flag).toBe(0xa7);
    expect(toHex(output.controlBlock)).toBe('c3');
    // One leaf, no other path: the root is the leaf hash of version 0xc2.
    const root = leafHash(fromHex(leafHex), DEMO_LEAF_VERSION);
    expect(toHex(output.merkleRoot)).toBe(toHex(root));
    expect(toHex(output.scriptPubKey)).toBe(toHex(p2mrScriptPubKey(root)));
    const decoded = bech32m.decode(output.address as `${string}1${string}`);
    expect(decoded.prefix).toBe('bcrt');
    expect(decoded.words[0]).toBe(2);
    expect(toHex(bech32m.fromWords(decoded.words.slice(1)))).toBe(toHex(root));
    expect(output.address.startsWith('bcrt1z')).toBe(true);
  });

  it.each([
    ['the triple key', TRIPLE_KEY, true],
    ['a key one byte short', TRIPLE_KEY.slice(2), false],
    ['a key one byte long', `${TRIPLE_KEY}00`, false],
    ['a hybrid key', `${K1_KEY}${P521_KEY}`, false],
    ['a secp256k1 part that does not lift', `${'ff'.repeat(32)}${P521_KEY}${SHRINCS_KEY}`, false],
    ['a P-521 part not below p', `${K1_KEY}01${'ff'.repeat(65)}${SHRINCS_KEY}`, false],
    ['a SHRINCS key of zeros', `${K1_KEY}${P521_KEY}${'00'.repeat(48)}`, false],
  ])('judges %s', (_case, key, valid) => {
    expect(isLiveKey(TRIPLE_KEY_TYPE, fromHex(key))).toBe(valid);
  });

  it('knows the leaf of a triple key by its prefix, length and OP_CHECKSIG', () => {
    expect(isTripleLeaf(leafHex)).toBe(true);
    expect(isTripleLeaf(`${leafHex}00`)).toBe(false);
    expect(isTripleLeaf(`4c93a1${TRIPLE_KEY}ac`)).toBe(false);
    expect(isTripleLeaf(`4c93a7${TRIPLE_KEY}ab`)).toBe(false);
    // The older key types are no triple leaf.
    expect(isTripleLeaf(toHex(liveOutput('secp521r1', fromHex(P521_KEY)).leafScript))).toBe(false);
  });

  it('takes exactly [signature of 5973 bytes ending in SIGHASH_ALL, leaf, c3] as a witness', () => {
    const good = [fromHex(TRIPLE_SIG), fromHex(leafHex), fromHex('c3')];
    expect(isTripleWitness(good, leafHex, 'c3')).toBe(true);
    const bad: [string, Uint8Array[], string, string][] = [
      ['a leaf that is no triple leaf', good, '00', 'c3'],
      ['another stored control block', good, leafHex, 'c1'],
      ['two elements', good.slice(0, 2), leafHex, 'c3'],
      ['an annex', [...good, fromHex('50')], leafHex, 'c3'],
      ['a signature one byte short', [fromHex(TRIPLE_SIG.slice(2)), good[1], good[2]], leafHex, 'c3'],
      ['a signature one byte long', [fromHex(`${TRIPLE_SIG}01`), good[1], good[2]], leafHex, 'c3'],
      ['SIGHASH_DEFAULT', [fromHex(`${TRIPLE_SIG.slice(0, -2)}00`), good[1], good[2]], leafHex, 'c3'],
      ['SIGHASH_ALL|ANYONECANPAY', [fromHex(`${TRIPLE_SIG.slice(0, -2)}81`), good[1], good[2]], leafHex, 'c3'],
      ['another leaf in the witness', [good[0], fromHex(`4c93a7${'00'.repeat(146)}ac`), good[2]], leafHex, 'c3'],
      ['another control block in the witness', [good[0], good[1], fromHex('c2')], leafHex, 'c3'],
    ];
    for (const [name, witness, leaf, control] of bad) {
      expect([name, isTripleWitness(witness, leaf, control)]).toEqual([name, false]);
    }
  });

  it('computes the exact virtual size of a signed payment through eight inputs and its fee at 1 sat/vB', () => {
    expect(tripleVsize(1, 2)).toBe(1670);
    expect(tripleVsize(8, 2)).toBe(12685);
    for (let inputs = 1; inputs <= 8; inputs++) {
      for (const outputs of [1, 2]) {
        const tx: Transaction = {
          version: 2,
          inputs: Array.from({ length: inputs }, (_, index) => ({
            txid: new Uint8Array(32).fill(index + 1),
            vout: index,
            scriptSig: new Uint8Array(0),
            sequence: 0xfffffffd,
          })),
          outputs: Array.from({ length: outputs }, () => ({ amount: 1000n, script: output.scriptPubKey })),
          lockTime: 0,
        };
        const base = serializeTransaction(tx);
        const witness = concatBytes(
          compactSize(3),
          compactSize(TRIPLE_SIGNATURE_BYTES),
          fromHex(TRIPLE_SIG),
          compactSize(150),
          output.leafScript,
          compactSize(1),
          output.controlBlock,
        );
        // marker and flag, then one witness per input
        const total = base.length + 2 + inputs * witness.length;
        const weight = base.length * 3 + total;
        expect([inputs, outputs, tripleVsize(inputs, outputs)]).toEqual([inputs, outputs, Math.ceil(weight / 4)]);
        // The largest signed payment stays below the limit of submit (100000 bytes).
        expect(total).toBeLessThan(100_000);
      }
    }
    expect(tripleFeeSats(1, 2, 1000)).toBe(1670);
    expect(tripleFeeSats(1, 2, 5000)).toBe(5000);
  });
});
