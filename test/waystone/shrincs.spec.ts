import { fromHex } from '../../src/waystone/p2mr';
import {
  SHRINCS_STATEFUL_SIGNATURE_BYTES,
  SHRINCS_STATELESS_INDICATOR,
  SHRINCS_STATELESS_SIGNATURE_BYTES,
  verifyShrincs,
} from '../../src/waystone/shrincs';
import * as file from './vectors/shrincs.json';

// Signatures of the reference implementation of BIP 363, which publishes no vectors (vectors/README.md).
const vectors = Array.from(file as unknown as ArrayLike<(typeof file)[0]>).map((vector) => ({
  name: vector.name,
  publicKey: fromHex(vector.publicKey),
  message: fromHex(vector.message),
  context: fromHex(vector.context),
  signature: fromHex(vector.signature),
}));
const stateless = vectors[vectors.length - 1];
const balanced = vectors[4];

/** A copy of bytes with one bit flipped. */
function flipped(bytes: Uint8Array, offset: number): Uint8Array {
  const copy = Uint8Array.from(bytes);
  copy[offset] ^= 1;
  return copy;
}

describe('SHRINCS signatures (BIP 363)', () => {
  it('has signatures of both components, the shortest stateful one and the only stateless size', () => {
    expect(vectors).toHaveLength(6);
    expect(vectors[0].signature.length).toBe(SHRINCS_STATEFUL_SIGNATURE_BYTES.min);
    expect(stateless.signature[0]).toBe(SHRINCS_STATELESS_INDICATOR);
    expect(stateless.signature.length).toBe(SHRINCS_STATELESS_SIGNATURE_BYTES);
    expect(vectors.filter((vector) => vector.signature[0] === SHRINCS_STATELESS_INDICATOR)).toHaveLength(1);
  });

  it.each(vectors.map((vector) => [vector.name, vector]))(
    '%s: valid as signed, for no other message, context or key',
    (_name, { signature, message, context, publicKey }) => {
      expect(verifyShrincs(signature, message, context, publicKey)).toBe(true);
      expect(verifyShrincs(signature, Uint8Array.from([...message, 0]), context, publicKey)).toBe(false);
      expect(verifyShrincs(signature, message, Uint8Array.from([...context, 0]), publicKey)).toBe(false);
      // Every part of the key counts in both components: the seed, the stateless and the stateful root.
      for (const offset of [0, 16, 32]) {
        expect(verifyShrincs(signature, message, context, flipped(publicKey, offset))).toBe(false);
      }
    },
  );

  it.each([
    ['the indicator', 0],
    ['the randomizer', 1],
    ['a secret value of FORS', 17],
    ['a path of FORS', 40],
    ['a chain of the lowest layer', 17 + 2240],
    ['the path of the highest layer', 5776],
  ])('refuses a stateless signature with %s changed', (_part, offset) => {
    const { signature, message, context, publicKey } = stateless;
    expect(verifyShrincs(flipped(signature, offset), message, context, publicKey)).toBe(false);
  });

  it.each([
    ['the height of the leaf', 0],
    ['the randomizer', 1],
    ['the index of the leaf', 17],
    ['the counter', 18],
    ['a chain', 20],
    ['the path', 579],
  ])('refuses a stateful signature with %s changed', (_part, offset) => {
    const { signature, message, context, publicKey } = balanced;
    expect(signature).toHaveLength(580);
    expect(verifyShrincs(flipped(signature, offset), message, context, publicKey)).toBe(false);
  });

  it('refuses a leaf index that is wider than the depth of the leaf', () => {
    const { signature, message, context, publicKey } = balanced;
    const wide = Uint8Array.from(signature);
    wide[17] |= 0x08;
    expect(verifyShrincs(wide, message, context, publicKey)).toBe(false);
  });

  it('refuses every other size, of a signature, a key and a context', () => {
    for (const { signature, message, context, publicKey } of [stateless, balanced, vectors[0]]) {
      for (const wrong of [
        new Uint8Array(0),
        signature.slice(0, 1),
        signature.slice(0, -1),
        Uint8Array.from([...signature, 0]),
        Uint8Array.from([...signature, ...new Uint8Array(SHRINCS_STATEFUL_SIGNATURE_BYTES.max)]),
      ]) {
        expect(verifyShrincs(wrong, message, context, publicKey)).toBe(false);
      }
      expect(verifyShrincs(signature, message, context, publicKey.slice(1))).toBe(false);
      expect(verifyShrincs(signature, message, new Uint8Array(256), publicKey)).toBe(false);
    }
  });
});
