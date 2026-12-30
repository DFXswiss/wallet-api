import { compactSize, concatBytes, fromHex, p2mrAddress, p2mrScriptPubKey, toHex } from '../../../src/waystone/p2mr';
import { parseTransaction } from '../../../src/waystone/p2mr-transaction';

/** A BIP-340 x-only secp256k1 key that lifts: the generator's x. */
export const K1_KEY = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
/** A secp521r1 key that lifts: the generator, whose Y is even and whose X is below 2^520 (header byte 0x08). */
export const P521_KEY =
  '08c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3dbaa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a429bf97e7e31c2e5bd66';
/** A SHRINCS public key of 48 bytes, and a second one. */
export const SHRINCS_KEY = 'cd'.repeat(48);
export const SHRINCS_KEY_2 = 'ce'.repeat(48);
/** A whole triple key: key type byte 0x43 || secp256k1 (32) || secp521r1 (66) || SHRINCS (48); and a second one. */
export const TRIPLE_KEY = `43${K1_KEY}${P521_KEY}${SHRINCS_KEY}`;
export const TRIPLE_KEY_2 = `43${K1_KEY}${P521_KEY}${SHRINCS_KEY_2}`;
/**
 * A triple signature of the right form, but not a valid one: BIP-340 (64) || secp521r1 (131) || stateless SHRINCS (5777,
 * its first byte 0xff) || 0x01, 5973 bytes.
 */
export const TRIPLE_SIG = `${'11'.repeat(64)}${'22'.repeat(131)}ff${'33'.repeat(5776)}01`;

/** An address of an earlier rules generation as its rows hold it. Nothing builds such an output any more. */
function earlierOutput(byte: string, keyType: string, keyVersion: number) {
  const program = fromHex(byte.repeat(32));
  return {
    keyType,
    keyVersion,
    publicKey: byte.repeat(4),
    address: p2mrAddress(program, 'bcrt'),
    script: toHex(p2mrScriptPubKey(program)),
    leafScript: `${byte}ac`,
    controlBlock: 'c3',
  };
}
export const EARLIER_P521 = earlierOutput('a1', 'secp521r1', 0xa1);
export const EARLIER_HYBRID = earlierOutput('a3', 'secp256k1+secp521r1', 0xa3);
export const EARLIER_TRIPLE = earlierOutput('a7', 'secp256k1+secp521r1+shrincs', 0xa7);

/** Writes the live address of an account as rules generation 2 left it. */
export async function insertEarlierAddress(
  owner: { query(sql: string, values?: unknown[]): Promise<unknown> },
  account: string,
  output = EARLIER_TRIPLE,
  stable = true,
): Promise<void> {
  await owner.query(
    `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
       "leaf_script", "control_block", "key_version", "stable") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      account,
      output.keyType,
      output.publicKey,
      output.address,
      output.script,
      output.leafScript,
      output.controlBlock,
      output.keyVersion,
      stable,
    ],
  );
}

/** The prepared transaction with a witness per input, serialized with the segwit marker. */
export function signedTransaction(unsignedTx: string, witness: (index: number) => string[]): string {
  const raw = fromHex(unsignedTx);
  const witnesses = parseTransaction(raw).inputs.map((_, index) => {
    const items = witness(index).map(fromHex);
    return concatBytes(compactSize(items.length), ...items.flatMap((item) => [compactSize(item.length), item]));
  });
  return toHex(
    concatBytes(raw.slice(0, 4), new Uint8Array([0x00, 0x01]), raw.slice(4, -4), ...witnesses, raw.slice(-4)),
  );
}
