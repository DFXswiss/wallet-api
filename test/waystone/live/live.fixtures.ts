/** A secp521r1 coordinate below p, for the demo leaf of the live path (its signatures are judged by the node). */
export const P521_KEY = `01${'23'.repeat(65)}`;
/** A BIP-340 x-only secp256k1 key that lifts (the generator's x), the first part of a hybrid key. */
export const K1_KEY = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
/** A SHRINCS public key of 48 bytes (its structure and signatures are judged by the node), and a second one. */
export const SHRINCS_KEY = 'cd'.repeat(48);
export const SHRINCS_KEY_2 = 'ce'.repeat(48);
/** A triple key of the DFX test network v2: k1 (32) || P-521 (66) || SHRINCS (48). */
export const TRIPLE_KEY = `${K1_KEY}${P521_KEY}${SHRINCS_KEY}`;
export const TRIPLE_KEY_2 = `${K1_KEY}${P521_KEY}${SHRINCS_KEY_2}`;
/**
 * A triple signature of the right form: BIP-340 (64) || P-521 Schnorr (131) || SHRINCS stateless (5777) || 0x01, 5973
 * bytes (the node judges whether it is valid).
 */
export const TRIPLE_SIG = `${'11'.repeat(64)}${'22'.repeat(131)}${'33'.repeat(5777)}01`;
