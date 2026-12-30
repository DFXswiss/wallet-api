import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpException } from '@nestjs/common';
import { schnorr } from '@noble/curves/secp256k1';
import { ScriptTree, fromHex, p2mrAddress, p2mrOutput, toHex } from '../../src/waystone/p2mr';
import {
  Prevout,
  Transaction,
  parseTransaction,
  serializeTransaction,
  signatureMessage,
} from '../../src/waystone/p2mr-transaction';
import { P2mrVerifyError, verifyP2mrInput } from '../../src/waystone/p2mr-verify';
import { WaystoneRegtestService } from '../../src/waystone/waystone-regtest.service';

// The reference vectors of BIP-360 0.13.0, pinned unchanged in test/waystone/vectors (README.md there names the source,
// the commit and the hashes).
const VECTORS = join(__dirname, 'vectors');
const PINNED: Record<string, string> = {
  'p2mr_construction.json': '6d14251b5812b8c1c990f473db8014aeda892bbbd7fa91659fab116e0e05cdf5',
  'p2mr_pqc_construction.json': 'a576c784a52dcd0cf93437c2783dffd34a622cff2c4dfbc61d319eeccc16f758',
  'p2mr_spending.json': '99f1e3eaf672f1b19370503ac037edd191a54d95692a3aa67e0dc552794ed49e',
};

function vectorFile(name: string): any {
  return JSON.parse(readFileSync(join(VECTORS, name), 'utf8'));
}

type JsonLeaf = { id: number; script: string; leafVersion: number };
type JsonTree = JsonLeaf | JsonTree[];

function tree(json: JsonTree): ScriptTree {
  if (Array.isArray(json)) {
    expect(json).toHaveLength(2);
    return [tree(json[0]), tree(json[1])];
  }
  return { script: fromHex(json.script), leafVersion: json.leafVersion };
}

/** The ids of the leaves of a tree in depth-first order, the order of `buildTree`. */
function leafIds(json: JsonTree): number[] {
  return Array.isArray(json) ? json.flatMap(leafIds) : [json.id];
}

function prevoutsOf(utxos: { scriptPubKey: string; amountSats: number }[]): Prevout[] {
  return utxos.map((utxo) => ({ amountSats: BigInt(utxo.amountSats), scriptPubKey: fromHex(utxo.scriptPubKey) }));
}

function withoutWitnesses(tx: Transaction): Transaction {
  return { version: tx.version, inputs: tx.inputs, outputs: tx.outputs, lockTime: tx.lockTime };
}

/** Status and code of the HttpException a call throws. */
function refusal(run: () => unknown): [number, string] {
  try {
    run();
  } catch (error) {
    return [(error as HttpException).getStatus(), ((error as HttpException).getResponse() as { code: string }).code];
  }
  throw new Error('Expected a refusal');
}

/** The errors of `invalidSpending` and the codes of the experiment for them. */
const INVALID_SPENDING_CODES: Record<string, P2mrVerifyError> = {
  'invalid signature': 'invalid-signature',
  'witness program mismatch': 'witness-program-mismatch',
  'invalid control byte': 'invalid-control-byte',
  'fewer than two witness elements': 'fewer-than-two-witness-elements',
  'annex with fewer than two remaining witness elements': 'annex-with-fewer-than-two-remaining-elements',
  'invalid control block size': 'invalid-control-block-size',
  'empty witness': 'empty-witness',
  'invalid hash type': 'invalid-hash-type',
  'missing signature': 'missing-signature',
};

describe('the pinned BIP-360 vectors', () => {
  it.each(Object.entries(PINNED))('%s is the file of bitcoin/bips@01b72c1d, unchanged', (name, hash) => {
    expect(
      createHash('sha256')
        .update(readFileSync(join(VECTORS, name)))
        .digest('hex'),
    ).toBe(hash);
  });
});

describe.each(['p2mr_construction.json', 'p2mr_pqc_construction.json'])('construction vectors of %s', (file) => {
  const vectors: any[] = vectorFile(file).test_vectors;

  it('has vectors of both kinds', () => {
    expect(vectors.filter((vector) => vector.expected.error).length).toBeGreaterThan(0);
    expect(vectors.filter((vector) => !vector.expected.error).length).toBeGreaterThan(0);
  });

  it.each(vectors.filter((vector) => !vector.expected.error).map((vector) => [vector.id, vector]))(
    '%s: leaf hashes, Merkle root, scriptPubKey, address and control blocks',
    (_id, vector) => {
      const output = p2mrOutput({ scriptTree: tree(vector.given.scriptTree) });
      const ids = leafIds(vector.given.scriptTree);
      expect(ids).toEqual(ids.map((_, index) => index));
      expect(output.leaves.map((leaf) => toHex(leaf.leafHash))).toEqual(vector.intermediary.leafHashes);
      expect(toHex(output.merkleRoot)).toBe(vector.intermediary.merkleRoot);
      expect(toHex(output.scriptPubKey)).toBe(vector.expected.scriptPubKey);
      expect(p2mrAddress(output.merkleRoot, 'bc')).toBe(vector.expected.bip350Address);
      expect(output.leaves.map((leaf) => toHex(leaf.controlBlock))).toEqual(vector.expected.scriptPathControlBlocks);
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

describe('script-path spending vectors of p2mr_spending.json', () => {
  const groups: any[] = vectorFile('p2mr_spending.json').scriptPathSpending;
  const cases = groups.flatMap((group, groupIndex) =>
    group.inputSpending.map((input: any) => [`group ${groupIndex} input ${input.given.txinIndex}`, group, input]),
  );
  const service = new WaystoneRegtestService();

  it('covers every input of every group', () => {
    expect(cases).toHaveLength(groups.reduce((sum, group) => sum + group.given.utxosSpent.length, 0));
  });

  it.each(cases)(
    '%s: leaf hash, Merkle root, control block, sigMsg, sigHash and the expected witness',
    (_name, group, input) => {
      const tx = parseTransaction(fromHex(group.given.rawUnsignedTx));
      expect(tx.witnesses).toBeUndefined();
      expect(toHex(serializeTransaction(tx))).toBe(group.given.rawUnsignedTx);
      const prevouts = prevoutsOf(group.given.utxosSpent);
      const index: number = input.given.txinIndex;

      const output = p2mrOutput({ scriptTree: tree(input.given.scriptTree) });
      const leaf = output.leaves[leafIds(input.given.scriptTree).indexOf(input.given.leafId)];
      expect(toHex(leaf.leafHash)).toBe(input.intermediary.leafHash);
      expect(toHex(output.merkleRoot)).toBe(input.intermediary.merkleRoot);
      expect(toHex(leaf.controlBlock)).toBe(input.intermediary.controlBlock);
      expect(toHex(output.scriptPubKey)).toBe(group.given.utxosSpent[index].scriptPubKey);

      const witness = (input.expected.witness as string[]).map(fromHex);
      const signed = parseTransaction(fromHex(group.auxiliary.fullySignedTx));
      expect((signed.witnesses as Uint8Array[][])[index].map(toHex)).toEqual(input.expected.witness);
      expect(toHex(serializeTransaction(withoutWitnesses(signed)))).toBe(group.given.rawUnsignedTx);

      const result = verifyP2mrInput(tx, index, prevouts, witness);
      if (input.intermediary.sigMsg === null) {
        // An unknown leaf version: BIP-360 leaves it unencumbered; the experiment fails closed (README.md).
        expect(leaf.leafVersion).not.toBe(0xc0);
        expect(result).toEqual({
          valid: false,
          error: 'unsupported-leaf-version',
          leafVersion: leaf.leafVersion,
          merkleRoot: input.intermediary.merkleRoot,
        });
      } else {
        const annex = input.given.annex === null ? undefined : fromHex(input.given.annex);
        const message = signatureMessage(tx, index, prevouts, input.given.hashType, leaf.leafHash, annex);
        expect(message && toHex(message.sigMsg)).toBe(input.intermediary.sigMsg);
        expect(message && toHex(message.sigHash)).toBe(input.intermediary.sigHash);
        // BIP-340 with all-zero aux, as the vectors were made: the same signature as the witness.
        const signature = schnorr.sign(message!.sigHash, fromHex(input.given.privkey), new Uint8Array(32));
        expect(toHex(signature)).toBe(input.expected.witness[0].slice(0, 128));
        expect(result).toEqual({ valid: true, leafVersion: 0xc0, merkleRoot: input.intermediary.merkleRoot });
      }

      // The same through the request check of POST verify.
      expect(
        service.verify({
          unsignedTx: group.given.rawUnsignedTx,
          prevouts: group.given.utxosSpent,
          inputIndex: index,
          witness: input.expected.witness,
        }),
      ).toEqual(result);
    },
  );
});

describe('invalid spending vectors of p2mr_spending.json', () => {
  const vectors: any[] = vectorFile('p2mr_spending.json').invalidSpending;
  const service = new WaystoneRegtestService();

  it('maps every error of the file', () => {
    expect([...new Set(vectors.map((vector) => vector.expected.error))].sort()).toEqual(
      Object.keys(INVALID_SPENDING_CODES).sort(),
    );
  });

  it.each(vectors.map((vector) => [vector.id, vector]))('%s: refused with the mapped code', (_id, vector) => {
    const signed = parseTransaction(fromHex(vector.given.rawTx));
    expect(signed.inputs).toHaveLength(1);
    const tx = withoutWitnesses(signed);
    const prevouts = prevoutsOf([vector.given.utxoSpent]);
    // A transaction without the segwit marker (the empty-witness vector) has an empty witness.
    const witness = signed.witnesses?.[0] ?? [];
    const code = INVALID_SPENDING_CODES[vector.expected.error];
    expect(verifyP2mrInput(tx, 0, prevouts, witness)).toMatchObject({ valid: false, error: code });

    const request = {
      unsignedTx: toHex(serializeTransaction(tx)),
      prevouts: [vector.given.utxoSpent],
      inputIndex: 0,
      witness: witness.map(toHex),
    };
    if (witness.some((element) => element.length > 4097)) {
      // A control block deeper than 128 levels is longer than POST verify takes: the route refuses the request.
      expect(vector.id).toBe('p2mr_spend_control_block_too_deep');
      expect(refusal(() => service.verify(request))).toEqual([400, 'WaystoneRequestInvalid']);
    } else {
      expect(service.verify(request)).toMatchObject({ valid: false, error: code });
    }
  });
});
