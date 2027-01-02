import { fromHex, verifySchnorr } from './p2mr';
import { verifyP521Schnorr } from './secp521r1-schnorr';

/** The generators of the two curves as public keys, and a scalar of full length: public values that sign nothing. */
const K1_POINT = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const P521_POINT =
  '08c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3dbaa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a429bf97e7e31c2e5bd66';
const ROUNDS = 8;

/**
 * Runs the check of both curves on fixed values, as often as one payment of the largest size does. The first use of a
 * curve builds the table of its generator and runs code the engine has not compiled yet, which took most of the time of
 * the first submit of a process. The module does it while the service starts, so no request pays for it.
 */
export function warmUpSignatureCheck(): void {
  const message = new Uint8Array(32);
  for (let round = 0; round < ROUNDS; round++) {
    message[0] = round;
    verifySchnorr(fromHex(`${K1_POINT}${'22'.repeat(32)}`), message, fromHex(K1_POINT));
    // The header byte of a signature is that of its point (0x08) with the bit of a scalar (0x10).
    verifyP521Schnorr(fromHex(`18${P521_POINT.slice(2)}${'22'.repeat(65)}`), message, fromHex(P521_POINT));
  }
}
