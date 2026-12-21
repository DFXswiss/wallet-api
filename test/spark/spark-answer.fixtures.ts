/** The limit of a serialized answer or package signature, written out: the tests pin the value, not the constant. */
export const ANSWER_LIMIT_BYTES = 512 * 1024;

/** The device's answer to `prepareClaim` for a swap of 14 leaves, which the former limit of 64 KiB refused. */
export const LEAF_SWAP_ANSWER_BYTES = 74_664;
const LEAF_SWAP_LEAVES = 14;

/** The size the service measures: the value serialized again as compact JSON, in UTF-8 bytes. */
export function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** An answer over 14 leaves, as a signer returns one, whose serialized JSON has exactly `bytes` bytes. */
export function answerOfBytes(bytes: number): { leaves: { leafId: string; signature: string }[] } {
  const leaves = Array.from({ length: LEAF_SWAP_LEAVES }, (_, index) => ({
    leafId: `leaf-${String(index).padStart(2, '0')}`,
    signature: '',
  }));
  const fill = bytes - serializedBytes({ leaves });
  const each = Math.floor(fill / LEAF_SWAP_LEAVES);
  const answer = {
    leaves: leaves.map((leaf, index) => ({
      ...leaf,
      signature: 'a'.repeat(each + (index === 0 ? fill % LEAF_SWAP_LEAVES : 0)),
    })),
  };
  if (serializedBytes(answer) !== bytes) {
    throw new Error(`cannot build an answer of ${bytes} bytes`);
  }
  return answer;
}
