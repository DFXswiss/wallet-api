import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromHex, toHex } from '../../src/waystone/p2mr';
import { P521_SIGNATURE_BYTES, p521Point, verifyP521Schnorr } from '../../src/waystone/secp521r1-schnorr';
import { p521PublicKey, signP521 } from './p521-signer';

// The published vectors of the secp521r1 draft, unchanged (vectors/README.md names the source, the commit and the hashes).
const VECTORS = join(__dirname, 'vectors', 'secp521r1');

/** The rows of a CSV file with quoted fields, each by the names of its first line. */
function rows(name: string, sha256: string): Record<string, string>[] {
  const file = readFileSync(join(VECTORS, name));
  expect(createHash('sha256').update(file).digest('hex')).toBe(sha256);
  const [header, ...lines] = file
    .toString('utf8')
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map((line) => [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((match) => match[1] ?? match[2]));
  return lines.map((line) => Object.fromEntries(header.map((column, index) => [column, line[index]])));
}

describe('the published vectors of the secp521r1 draft', () => {
  const vectors = rows('test-vectors.csv', '267485e0d764665fefdad9537921c5f97eefc82226266f02aa3417e874b0f2ae');
  const points = rows('point-test-vectors.csv', 'dbaa44680b2885bdead66eca6523fb558846c9c3dc2f733807a969ba90b227be');
  const verified = vectors.filter((vector) => vector['verification result'] !== '');
  const signed = vectors.filter((vector) => vector.cXOF === 'xSHA256');
  const secretKeysRefused = vectors.filter((vector) => vector['verification result'] === '');

  it('has every vector in one of the cases below', () => {
    expect([vectors.length, points.length]).toEqual([103, 13]);
    expect([verified.length, signed.length, secretKeysRefused.length]).toEqual([91, 22, 12]);
  });

  it.each(verified.map((vector) => [vector.index, vector.comment, vector]))(
    'vector %s verifies as published (%s)',
    (_index, _comment, vector) => {
      expect(verifyP521Schnorr(fromHex(vector.signature), fromHex(vector.message), fromHex(vector['public key']))).toBe(
        vector['verification result'] === 'TRUE',
      );
    },
  );

  it.each(signed.map((vector) => [vector.index, vector]))(
    'vector %s: the signer of the tests makes the published key and signature with xSHA256',
    (_index, vector) => {
      const secretKey = fromHex(vector['secret key']);
      expect(toHex(p521PublicKey(secretKey)).toUpperCase()).toBe(vector['public key']);
      const signature = signP521(fromHex(vector.message), secretKey, fromHex(vector.aux_rand));
      expect(toHex(signature).toUpperCase()).toBe(vector.signature);
    },
  );

  it.each(secretKeysRefused.map((vector) => [vector.index, vector.comment, vector]))(
    'vector %s: the signer of the tests refuses the secret key (%s)',
    (_index, _comment, vector) => {
      expect(() => p521PublicKey(fromHex(vector['secret key']))).toThrow('invalid secret key');
    },
  );

  it.each(points.map((point) => [point.index, point.comment, point]))(
    'point %s decodes as published (%s)',
    (_index, _comment, point) => {
      const decoded = p521Point(fromHex(point['encoded point']))?.toAffine();
      expect(decoded).toEqual(point.X === '' ? undefined : { x: BigInt(`0x${point.X}`), y: BigInt(`0x${point.Y}`) });
    },
  );
});

describe('the sizes of the secp521r1 draft', () => {
  const secretKey = fromHex(`10${'00'.repeat(64)}07`);
  const publicKey = p521PublicKey(secretKey);
  const message = fromHex('ab'.repeat(32));
  const signature = signP521(message, secretKey, new Uint8Array(32));

  it('takes a signature of 131 bytes and a key of 66 bytes, no other size', () => {
    expect(verifyP521Schnorr(signature, message, publicKey)).toBe(true);
    expect(signature.length).toBe(P521_SIGNATURE_BYTES);
    for (const wrong of [signature.slice(0, -1), new Uint8Array([...signature, 0]), new Uint8Array(0)]) {
      expect(verifyP521Schnorr(wrong, message, publicKey)).toBe(false);
    }
    for (const wrong of [publicKey.slice(0, -1), new Uint8Array([...publicKey, 0]), new Uint8Array(0)]) {
      expect(verifyP521Schnorr(signature, message, wrong)).toBe(false);
      expect(p521Point(wrong)).toBeUndefined();
    }
  });
});
