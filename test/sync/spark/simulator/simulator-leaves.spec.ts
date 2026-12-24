import { createHash } from 'node:crypto';
import { claimContext, leafContext, rawTransaction, signLeaf } from '../../../../src/sync/spark/sign-context';
import { LedgerLeaf, LedgerState, LedgerStore, emptyLedger } from '../../../support/spark-simulator/simulator-ledger';
import {
  SIMULATED_REFUND_SEQUENCE,
  claimEntry,
  claimLeafInput,
  eciesEncrypt,
  leafClaim,
  leafNode,
  leafVerifyingKey,
  simulatedClaimLeaves,
  simulatedLeafStore,
} from '../../../support/spark-simulator/simulator-leaves';
import { FakeDevice } from './fake-device';

/** A ledger in memory: one document, every transaction on it in turn. */
function memoryStore(state: LedgerState): LedgerStore {
  return {
    transaction: async (work) => {
      const { state: next, result } = work(state);
      state = next;
      return result;
    },
    close: async () => undefined,
  };
}

const TRANSFER = '019c5a1e-3d2b-7a90-8f4e-6b1c2d3e4f50';
const alice = new FakeDevice(1);
const bob = new FakeDevice(2);

function ledgerWith(leaves: Record<string, LedgerLeaf>): LedgerState {
  return { ...emptyLedger(), leaves };
}

describe('Spark simulator: leaves', () => {
  it('gives every leaf a node the sync service reads: one input, the value to the taproot key of its verifying key', () => {
    const node = leafNode('leaf-1', { value: 12_345 });
    const entry = signLeaf('leaf-1', node);
    const verifyingKey = leafVerifyingKey('leaf-1');
    expect(verifyingKey).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(leafVerifyingKey('leaf-1')).toBe(verifyingKey);
    expect(leafVerifyingKey('leaf-2')).not.toBe(verifyingKey);
    expect(entry).toEqual({
      leaf: {
        leafId: 'leaf-1',
        nodeTx: expect.stringMatching(/^03000000/),
        refundSequence: SIMULATED_REFUND_SEQUENCE,
        verifyingKey,
      },
      value: 12_345,
    });
    const nodeTx = node.node_tx as { input: unknown[]; output: { script_pubkey: string }[] };
    expect(nodeTx.input).toHaveLength(1);
    // Taproot v1 to the x-only verifying key, tweaked (BIP 341 key path, as `sparkKeyScript` of the device).
    expect(nodeTx.output[0].script_pubkey).toMatch(/^5120[0-9a-f]{64}$/);
    // The refund spends output 0 of the node transaction.
    const sha256 = (data: Buffer) => createHash('sha256').update(data).digest();
    const nodeTxid = sha256(sha256(rawTransaction(node.node_tx) as Buffer)).reverse();
    const refund = node.refund_tx as { input: { previous_output: string }[] };
    expect(refund.input[0].previous_output).toBe(`${nodeTxid.toString('hex')}:0`);
    expect(node.direct_tx).toBeNull();
    expect(claimEntry('leaf-1', { value: 12_345 })).toEqual(entry?.leaf);
  });

  it('encrypts a leaf key to the identity key so that only that key opens it', () => {
    const key = Buffer.alloc(32, 7);
    const ciphertext = eciesEncrypt(Buffer.from(alice.identity, 'hex'), key);
    expect(ciphertext).toHaveLength(65 + 16 + 16 + 32);
    expect(ciphertext[0]).toBe(4);
    expect(alice.openLeafKey(ciphertext)).toEqual(key);
    expect(() => bob.openLeafKey(ciphertext)).toThrow();
    const changed = Buffer.from(ciphertext);
    changed[changed.length - 1] ^= 1;
    expect(() => alice.openLeafKey(changed)).toThrow();
  });

  it('makes a claim of a fresh leaf key and a 64-byte sender signature, as prepareClaim names its leaves', () => {
    const claim = leafClaim('leaf-1', TRANSFER, alice.identity);
    const other = leafClaim('leaf-1', TRANSFER, alice.identity);
    expect(alice.openLeafKey(Buffer.from(claim.leafKeyCiphertext, 'hex'))).toHaveLength(32);
    expect(claim.leafKeyCiphertext).not.toBe(other.leafKeyCiphertext);
    expect(claim.senderSignature).toMatch(/^[0-9a-f]{128}$/);
    expect(claimLeafInput('leaf-1', claim)).toEqual({
      nodeId: { id: 'leaf-1' },
      senderSignature: [...Buffer.from(claim.senderSignature, 'hex')],
      leafKeyCiphertext: [...Buffer.from(claim.leafKeyCiphertext, 'hex')],
    });
  });

  it('hands the sync service the nodes of a wallet own leaves, the available ones as held, and no parent', async () => {
    const store = simulatedLeafStore(
      memoryStore(
        ledgerWith({
          available: { identity: alice.identity, value: 10, transferId: 't1', status: 'available' },
          sending: { identity: alice.identity, value: 20, transferId: 't2', status: 'sending' },
          bobs: { identity: bob.identity, value: 30, transferId: 't3', status: 'available' },
        }),
      ),
    );
    const ids = ['available', 'sending', 'bobs', 'unknown', 'constructor'];
    const nodes = await store.nodes(alice.identity, ids);
    expect([...nodes.keys()]).toEqual(['available', 'sending']);
    expect(leafContext('send', ['sending'], nodes)?.values).toEqual([20]);
    expect([...(await store.held(alice.identity, ids)).keys()]).toEqual(['available']);
    expect(await store.parents(alice.identity, [{ leafId: 'available', parentId: 'p' }])).toEqual(new Map());
  });

  it('hands the sync service the leaves of a pending transfer that come to the wallet, for the claim context', async () => {
    const source = simulatedClaimLeaves(
      memoryStore(
        ledgerWith({
          coming: { identity: alice.identity, value: 10, transferId: TRANSFER, status: 'claiming' },
          claimed: { identity: alice.identity, value: 20, transferId: TRANSFER, status: 'available' },
          other: { identity: alice.identity, value: 30, transferId: 'another', status: 'claiming' },
          bobs: { identity: bob.identity, value: 40, transferId: TRANSFER, status: 'claiming' },
        }),
      ),
    );
    const leaves = await source(alice.identity, { transferId: TRANSFER });
    expect([...leaves.keys()]).toEqual(['coming']);
    expect(claimContext(['coming'], leaves)).toEqual({
      purpose: 'claim',
      leaves: [claimEntry('coming', { value: 10 })],
    });
    expect(await source(alice.identity, null)).toEqual(new Map());
  });
});
