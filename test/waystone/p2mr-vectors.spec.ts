import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ScriptTree, fromHex, p2mrAddress, p2mrOutput, toHex } from '../../src/waystone/p2mr';

// The construction vectors of BIP-360 0.13.0, pinned unchanged in test/waystone/vectors (README.md there names the
// source, the commit and the hash). The Waystone draft builds the same output from the same tree; only the control block
// differs: its first byte is the whole leaf version, without the parity bit BIP-360 sets.
const FILE = join(__dirname, 'vectors', 'p2mr_construction.json');
const SHA256 = '6d14251b5812b8c1c990f473db8014aeda892bbbd7fa91659fab116e0e05cdf5';

type JsonLeaf = { id: number; script: string; leafVersion: number };
type JsonTree = JsonLeaf | JsonTree[];

function tree(json: JsonTree): ScriptTree {
  if (Array.isArray(json)) {
    expect(json).toHaveLength(2);
    return [tree(json[0]), tree(json[1])];
  }
  return { script: fromHex(json.script), leafVersion: json.leafVersion };
}

/** The leaves of a tree in depth-first order, the order of `buildTree`. */
function leaves(json: JsonTree): JsonLeaf[] {
  return Array.isArray(json) ? json.flatMap(leaves) : [json];
}

describe('the construction vectors of BIP-360', () => {
  const file = readFileSync(FILE);
  const vectors: any[] = JSON.parse(file.toString('utf8')).test_vectors;

  it('are the file of bitcoin/bips@01b72c1d, unchanged, with vectors of both kinds', () => {
    expect(createHash('sha256').update(file).digest('hex')).toBe(SHA256);
    expect(vectors.filter((vector) => vector.expected.error).length).toBeGreaterThan(0);
    expect(vectors.filter((vector) => !vector.expected.error).length).toBeGreaterThan(0);
  });

  it.each(vectors.filter((vector) => !vector.expected.error).map((vector) => [vector.id, vector]))(
    '%s: leaf hashes, Merkle root, scriptPubKey, address and Merkle paths; the control byte is the leaf version',
    (_id, vector) => {
      const output = p2mrOutput({ scriptTree: tree(vector.given.scriptTree) });
      const given = leaves(vector.given.scriptTree);
      expect(given.map((leaf) => leaf.id)).toEqual(given.map((_, index) => index));
      expect(output.leaves.map((leaf) => toHex(leaf.leafHash))).toEqual(vector.intermediary.leafHashes);
      expect(toHex(output.merkleRoot)).toBe(vector.intermediary.merkleRoot);
      expect(toHex(output.scriptPubKey)).toBe(vector.expected.scriptPubKey);
      expect(p2mrAddress(output.merkleRoot, 'bc')).toBe(vector.expected.bip350Address);
      expect(output.leaves.map((leaf) => toHex(leaf.controlBlock.slice(1)))).toEqual(
        vector.expected.scriptPathControlBlocks.map((block: string) => block.slice(2)),
      );
      expect(output.leaves.map((leaf) => leaf.controlBlock[0])).toEqual(given.map((leaf) => leaf.leafVersion));
    },
  );

  it.each(vectors.filter((vector) => vector.expected.error).map((vector) => [vector.id, vector]))(
    '%s: refused with the error of the vector',
    (_id, vector) => {
      const given = vector.given;
      expect(() =>
        p2mrOutput({
          internalPubkey: given.internalPubkey,
          scriptTree: given.scriptTree ? tree(given.scriptTree) : given.scriptTree,
        }),
      ).toThrow(vector.expected.error);
    },
  );
});
