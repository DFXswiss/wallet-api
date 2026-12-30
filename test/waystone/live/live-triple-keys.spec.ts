import { bech32m } from '@scure/base';
import { compactSize, concatBytes, fromHex, leafHash, p2mrScriptPubKey, toHex } from '../../../src/waystone/p2mr';
import { Transaction, parseTransaction, serializeTransaction } from '../../../src/waystone/p2mr-transaction';
import {
  RETIRED_KEY_TYPES,
  TRIPLE_KEY_TYPE,
  TRIPLE_KEY_VERSION,
  TRIPLE_LEAF_SCRIPT_BYTES,
  TRIPLE_PUBLIC_KEY_BYTES,
  TRIPLE_SIGNATURE_BYTES,
  isRetiredKeyType,
  isTriplePublicKey,
  isTripleWitness,
  liveOutput,
  tripleFeeSats,
  tripleVsize,
  txidOf,
} from '../../../src/waystone/live/live-keys';
import * as wayscript from '../vectors/wayscript.json';
import { K1_KEY, P521_KEY, SHRINCS_KEY, TRIPLE_KEY, TRIPLE_SIG } from './live.fixtures';

/**
 * The key of the wallet (README.md, "The key"; docs/waystone-rules.md), the contract with DFXswiss/packages: type
 * `secp256k1+secp521r1+shrincs`, public key of 147 bytes that starts with 0x43, one leaf of version 0xc2
 * `4c93 || public key || ac`, control block c2, signature BIP 340 (64) || secp521r1 (131) || stateless SHRINCS (5777) ||
 * 01 = 5973 bytes.
 */
describe('the triple key', () => {
  const output = liveOutput(fromHex(TRIPLE_KEY));
  const leafHex = `4c93${TRIPLE_KEY}ac`;

  it('has the constants of the contract', () => {
    expect(TRIPLE_KEY_TYPE).toBe('secp256k1+secp521r1+shrincs');
    expect(TRIPLE_KEY_VERSION).toBe(0x43);
    expect(TRIPLE_PUBLIC_KEY_BYTES).toBe(147);
    expect(TRIPLE_SIGNATURE_BYTES).toBe(5973);
    expect(TRIPLE_LEAF_SCRIPT_BYTES).toBe(150);
    expect([TRIPLE_KEY.length / 2, TRIPLE_SIG.length / 2]).toEqual([147, 5973]);
  });

  it('knows the retired key types by their names only', () => {
    expect(RETIRED_KEY_TYPES).toEqual(['secp521r1', 'secp256k1+secp521r1']);
    expect(['secp521r1', 'secp256k1+secp521r1', TRIPLE_KEY_TYPE, 'secp256k1', ''].map(isRetiredKeyType)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it('builds the single leaf, its control block c2, its root and its bcrt1z address', () => {
    expect(toHex(output.leafScript)).toBe(leafHex);
    expect(output.leafScript.length).toBe(150);
    expect(toHex(output.controlBlock)).toBe('c2');
    // One leaf, no other path: the root is the leaf hash of version 0xc2.
    const root = leafHash(fromHex(leafHex), 0xc2);
    expect(toHex(output.merkleRoot)).toBe(toHex(root));
    expect(toHex(output.scriptPubKey)).toBe(toHex(p2mrScriptPubKey(root)));
    const decoded = bech32m.decode(output.address as `${string}1${string}`);
    expect(decoded.prefix).toBe('bcrt');
    expect(decoded.words[0]).toBe(2);
    expect(toHex(bech32m.fromWords(decoded.words.slice(1)))).toBe(toHex(root));
    expect(output.address.startsWith('bcrt1z')).toBe(true);
  });

  it('builds the output, the txid and the size of the payment the independent generator signed', () => {
    const { walletPayment } = wayscript;
    expect(toHex(liveOutput(fromHex(walletPayment.publicKey)).scriptPubKey)).toBe(walletPayment.scriptPubKey);
    const { witnesses, ...tx } = parseTransaction(fromHex(walletPayment.signedTx));
    expect(witnesses).toHaveLength(2);
    expect(txidOf(tx)).toBe(walletPayment.txid);
    expect(tripleVsize(2, 2)).toBe(walletPayment.feeSats);
  });

  it.each([
    ['the triple key', TRIPLE_KEY, true],
    ['a key one byte short', TRIPLE_KEY.slice(0, -2), false],
    ['a key one byte long', `${TRIPLE_KEY}00`, false],
    ['the components without the key type byte', TRIPLE_KEY.slice(2), false],
    ['the key type byte of the earlier generation', `a7${TRIPLE_KEY.slice(2)}`, false],
    ['a usable key of another type', `03${K1_KEY}${P521_KEY}`, false],
    ['a secp256k1 part that does not lift', `43${'ff'.repeat(32)}${P521_KEY}${SHRINCS_KEY}`, false],
    ['a secp521r1 part with another header', `43${K1_KEY}00${P521_KEY.slice(2)}${SHRINCS_KEY}`, false],
    ['a secp521r1 part not below p', `43${K1_KEY}09${'ff'.repeat(65)}${SHRINCS_KEY}`, false],
    ['a SHRINCS key of zeros', `43${K1_KEY}${P521_KEY}${'00'.repeat(48)}`, false],
    ['no byte at all', '', false],
  ])('judges %s', (_case, key, valid) => {
    expect(isTriplePublicKey(fromHex(key))).toBe(valid);
  });

  it('takes exactly [signature of 5973 bytes, stateless, ending in SIGHASH_ALL, leaf, c2] as a witness', () => {
    const good = [fromHex(TRIPLE_SIG), fromHex(leafHex), fromHex('c2')];
    expect(isTripleWitness(good, leafHex, 'c2')).toBe(true);
    const withSignature = (hex: string) => [fromHex(hex), good[1], good[2]];
    const bad: [string, Uint8Array[]][] = [
      ['two elements', good.slice(0, 2)],
      ['an annex', [...good, fromHex('50')]],
      ['a signature one byte short', withSignature(TRIPLE_SIG.slice(2))],
      ['a signature one byte long', withSignature(`${TRIPLE_SIG}01`)],
      ['a hash type of 0x00', withSignature(`${TRIPLE_SIG.slice(0, -2)}00`)],
      ['SIGHASH_ALL | ANYONECANPAY', withSignature(`${TRIPLE_SIG.slice(0, -2)}81`)],
      ['a SHRINCS part that is not stateless', withSignature(TRIPLE_SIG.replace('ff', 'fe'))],
      ['another leaf', [good[0], fromHex(`4c93${'00'.repeat(147)}ac`), good[2]]],
      ['the control block of the earlier generation', [good[0], good[1], fromHex('c3')]],
    ];
    for (const [name, witness] of bad) {
      expect([name, isTripleWitness(witness, leafHex, 'c2')]).toEqual([name, false]);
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
