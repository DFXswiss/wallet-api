import {
  Bytes,
  MAX_TREE_DEPTH,
  TAPSCRIPT_LEAF_VERSION,
  branchHash,
  equalBytes,
  leafHash,
  p2mrProgram,
  toHex,
  verifySchnorr,
} from './p2mr';
import { EXPLICIT_HASH_TYPES, Prevout, SIGHASH_DEFAULT, Transaction, signatureMessage } from './p2mr-transaction';

/**
 * The codes of a P2MR witness the experiment refuses. The first ones follow BIP-360 0.13.0, section "Script
 * Validation"; `unsupported-leaf-version` and `unsupported-script` fail closed where BIP-360 would leave a spend
 * unencumbered or run a general tapscript, which this experiment does not judge (README.md, "Waystone regtest
 * experiment").
 */
export const P2MR_VERIFY_ERRORS = [
  'not-p2mr-output',
  'empty-witness',
  'fewer-than-two-witness-elements',
  'annex-with-fewer-than-two-remaining-elements',
  'invalid-control-block-size',
  'invalid-control-byte',
  'witness-program-mismatch',
  'unsupported-leaf-version',
  'unsupported-script',
  'missing-signature',
  'unexpected-stack-size',
  'invalid-hash-type',
  'invalid-signature',
] as const;

export type P2mrVerifyError = (typeof P2MR_VERIFY_ERRORS)[number];

export type P2mrVerifyResult = {
  valid: boolean;
  error?: P2mrVerifyError;
  /** The leaf version of the control block, once it has a valid size and control byte. */
  leafVersion?: number;
  /** The Merkle root the control block and the script lead to, hex, once it has a valid size and control byte. */
  merkleRoot?: string;
};

const ANNEX_TAG = 0x50;

/** `20 <32-byte key> ac`: `<key> OP_CHECKSIG`, the one tapscript the experiment runs. */
function checksigKey(script: Bytes): Bytes | undefined {
  return script.length === 34 && script[0] === 0x20 && script[33] === 0xac ? script.slice(1, 33) : undefined;
}

/**
 * Checks the witness of one input that spends a P2MR output, by BIP-360 0.13.0 "Script Validation" and, for the one
 * leaf script it runs, BIP-342. The caller has checked that the input exists and that there is one previous output per
 * input.
 */
export function verifyP2mrInput(
  tx: Transaction,
  inputIndex: number,
  prevouts: Prevout[],
  witness: Bytes[],
): P2mrVerifyResult {
  const program = p2mrProgram(prevouts[inputIndex].scriptPubKey);
  if (!program) {
    return { valid: false, error: 'not-p2mr-output' };
  }
  if (witness.length === 0) {
    return { valid: false, error: 'empty-witness' };
  }
  if (witness.length < 2) {
    return { valid: false, error: 'fewer-than-two-witness-elements' };
  }
  const stack = [...witness];
  const last = stack[stack.length - 1];
  let annex: Bytes | undefined;
  if (last.length > 0 && last[0] === ANNEX_TAG) {
    if (stack.length === 2) {
      return { valid: false, error: 'annex-with-fewer-than-two-remaining-elements' };
    }
    annex = stack.pop();
  }
  const control = stack.pop() as Bytes;
  const script = stack.pop() as Bytes;
  if (control.length < 1 || (control.length - 1) % 32 !== 0 || (control.length - 1) / 32 > MAX_TREE_DEPTH) {
    return { valid: false, error: 'invalid-control-block-size' };
  }
  if ((control[0] & 1) !== 1) {
    return { valid: false, error: 'invalid-control-byte' };
  }
  const leafVersion = control[0] & 0xfe;
  const tapleafHash = leafHash(script, leafVersion);
  let node = tapleafHash;
  for (let offset = 1; offset < control.length; offset += 32) {
    node = branchHash(node, control.slice(offset, offset + 32));
  }
  const known = { leafVersion, merkleRoot: toHex(node) };
  if (!equalBytes(node, program)) {
    return { valid: false, error: 'witness-program-mismatch', ...known };
  }
  if (leafVersion !== TAPSCRIPT_LEAF_VERSION) {
    return { valid: false, error: 'unsupported-leaf-version', ...known };
  }
  const key = checksigKey(script);
  if (!key) {
    return { valid: false, error: 'unsupported-script', ...known };
  }
  if (stack.length === 0 || (stack.length === 1 && stack[0].length === 0)) {
    return { valid: false, error: 'missing-signature', ...known };
  }
  if (stack.length !== 1) {
    return { valid: false, error: 'unexpected-stack-size', ...known };
  }
  const signature = stack[0];
  let hashType = SIGHASH_DEFAULT;
  if (signature.length === 65) {
    hashType = signature[64];
    if (!EXPLICIT_HASH_TYPES.includes(hashType)) {
      return { valid: false, error: 'invalid-hash-type', ...known };
    }
  } else if (signature.length !== 64) {
    return { valid: false, error: 'invalid-signature', ...known };
  }
  const message = signatureMessage(tx, inputIndex, prevouts, hashType, tapleafHash, annex);
  if (!message) {
    // SIGHASH_SINGLE without an output at the input's index: BIP-341 fails the signature for its hash type.
    return { valid: false, error: 'invalid-hash-type', ...known };
  }
  if (!verifySchnorr(signature.slice(0, 64), message.sigHash, key)) {
    return { valid: false, error: 'invalid-signature', ...known };
  }
  return { valid: true, ...known };
}
