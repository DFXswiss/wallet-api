import {
  Bytes,
  MAX_TREE_DEPTH,
  WAYSCRIPT_LEAF_VERSION,
  branchHash,
  equalBytes,
  leafHash,
  p2mrProgram,
  toHex,
} from './p2mr';
import { Prevout, Transaction } from './p2mr-transaction';
import {
  HASH_TYPES,
  checksigPublicKey,
  isDefinedKeyType,
  publicKeyBytes,
  signatureMessage,
  verifySignatureBody,
} from './wayscript';

/**
 * The codes of a P2MR witness the experiment refuses. The first ones follow the script validation of the Waystone draft
 * (drafts.ts); `unsupported-leaf-version`, `unsupported-script` and `unsupported-key-type` fail closed where the drafts
 * let a spend succeed for later upgrades or run a general script, which this experiment does not judge (README.md,
 * "Waystone regtest experiment").
 */
export const P2MR_VERIFY_ERRORS = [
  'not-p2mr-output',
  'empty-witness',
  'fewer-than-two-witness-elements',
  'annex-with-fewer-than-two-remaining-elements',
  'invalid-control-block-size',
  'witness-program-mismatch',
  'unsupported-leaf-version',
  'unsupported-script',
  'unsupported-key-type',
  'missing-signature',
  'unexpected-stack-size',
  'invalid-public-key-size',
  'invalid-hash-type',
  'invalid-signature',
] as const;

export type P2mrVerifyError = (typeof P2MR_VERIFY_ERRORS)[number];

export type P2mrVerifyResult = {
  valid: boolean;
  error?: P2mrVerifyError;
  /** The leaf version, the first byte of the control block, once that has a valid size. */
  leafVersion?: number;
  /** The Merkle root the control block and the script lead to, hex, once the control block has a valid size. */
  merkleRoot?: string;
};

export const ANNEX_TAG = 0x50;

/** Whether the last element of a witness of two or more is its annex. */
function hasAnnex(witness: readonly Bytes[]): boolean {
  return witness.length >= 2 && witness[witness.length - 1][0] === ANNEX_TAG;
}

/**
 * Checks the witness of one input that spends a P2MR output, by the script validation of the Waystone draft and, for the
 * one leaf script it runs, `<public key> OP_CHECKSIG`, by Wayscript. The caller has checked that the input exists and
 * that there is one previous output per input. `annexes` are those of the other inputs, which every signature without
 * SIGHASH_ANYONECANPAY commits to; the entry of the input itself is taken from its witness.
 *
 * The signature budget of Wayscript is not a check of its own here: one OP_CHECKSIG costs at most the size of its
 * signature, which is part of the witness whose size is the budget.
 */
export function verifyP2mrInput(
  tx: Transaction,
  inputIndex: number,
  prevouts: readonly Prevout[],
  witness: readonly Bytes[],
  annexes: readonly (Bytes | undefined)[] = [],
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
  const annex = hasAnnex(stack) ? stack.pop() : undefined;
  if (stack.length < 2) {
    return { valid: false, error: 'annex-with-fewer-than-two-remaining-elements' };
  }
  const control = stack.pop() as Bytes;
  const script = stack.pop() as Bytes;
  if (control.length < 1 || (control.length - 1) % 32 !== 0 || (control.length - 1) / 32 > MAX_TREE_DEPTH) {
    return { valid: false, error: 'invalid-control-block-size' };
  }
  const leafVersion = control[0];
  const merklePath = control.slice(1);
  const tapleafHash = leafHash(script, leafVersion);
  let node = tapleafHash;
  for (let offset = 0; offset < merklePath.length; offset += 32) {
    node = branchHash(node, merklePath.slice(offset, offset + 32));
  }
  const known = { leafVersion, merkleRoot: toHex(node) };
  const refuse = (error: P2mrVerifyError): P2mrVerifyResult => ({ valid: false, error, ...known });
  if (!equalBytes(node, program)) {
    return refuse('witness-program-mismatch');
  }
  if (leafVersion !== WAYSCRIPT_LEAF_VERSION) {
    return refuse('unsupported-leaf-version');
  }
  const publicKey = checksigPublicKey(script);
  if (!publicKey) {
    return refuse('unsupported-script');
  }
  if (!isDefinedKeyType(publicKey[0])) {
    return refuse('unsupported-key-type');
  }
  if (stack.length === 0 || (stack.length === 1 && stack[0].length === 0)) {
    return refuse('missing-signature');
  }
  if (stack.length !== 1) {
    return refuse('unexpected-stack-size');
  }
  if (publicKey.length !== publicKeyBytes(publicKey[0])) {
    return refuse('invalid-public-key-size');
  }
  const signature = stack[0];
  const hashType = signature[signature.length - 1];
  const message = HASH_TYPES.includes(hashType)
    ? signatureMessage(
        {
          tx,
          inputIndex,
          prevouts,
          annexes: tx.inputs.map((_, index) => (index === inputIndex ? annex : annexes[index])),
          tapleafHash,
          merklePath,
          publicKey,
        },
        hashType,
      )
    : undefined;
  if (!message) {
    // Also SIGHASH_SINGLE without an output at the input's index.
    return refuse('invalid-hash-type');
  }
  return verifySignatureBody(signature.subarray(0, -1), message.hash, publicKey)
    ? { valid: true, ...known }
    : refuse('invalid-signature');
}
