import { grpcWebFrame, grpcWebFrames, transferFilter, transferLeaves } from '../../../src/sync/spark/claim-leaves';
import { claimContext, leafContext, rawTransaction, signLeaf } from '../../../src/sync/spark/sign-context';
import live from './fixtures/claim-leaves-live.json';

/**
 * The claim context against bytes of real operators (docs/spark-spike.md, 6.3): the answers of a coordinator to
 * `query_all_transfers` for two pending transfers, and the `TreeNode` of each of their leaves as SDK 0.28.3 stored it
 * after the claim. Where they come from is in the fixture (`provenance`): a run against a local Spark network in
 * which the device package accepted exactly these contexts and signed the claims.
 *
 * The two forms meet here: the operator sends a leaf's transactions as raw bytes, the SDK stores them as JSON. What
 * the sync service reads from the one must be what it reads from the other.
 */

type StoredTx = { input: { sequence: number }[]; output: { value: number }[] };
type StoredLeaf = { id: string; value: number; node_tx: StoredTx; refund_tx: StoredTx; verifying_public_key: string };

describe.each(live.queries)('the leaves of $what, as a coordinator answered them', (query) => {
  const stored = query.storedLeaves as StoredLeaf[];
  const frames = grpcWebFrames(Buffer.from(query.responseBody, 'hex'));
  const leaves = transferLeaves((frames as { messages: Buffer[] }).messages[0], query.transferId);

  it('was asked for with exactly the bytes the sync service sends', () => {
    // Network 2: regtest.
    expect(grpcWebFrame(transferFilter(query.identityPublicKey, [query.transferId], 2)).toString('hex')).toBe(
      query.requestBody,
    );
    expect(query.httpStatus).toBe(200);
    expect(query.contentType).toBe('application/grpc-web+proto');
  });

  it('is one message and a trailer with the status 0', () => {
    expect(frames?.messages).toHaveLength(1);
    expect(frames?.status).toBe('0');
  });

  it('names every leaf of the transfer, each with the fields of the context and no other', () => {
    expect([...leaves.keys()].sort()).toEqual(stored.map((leaf) => leaf.id).sort());
    for (const leaf of leaves.values()) {
      // The operators of this network send no direct transaction.
      expect(Object.keys(leaf).sort()).toEqual(['leafId', 'nodeTx', 'refundSequence', 'verifyingKey']);
    }
  });

  it('maps each leaf to the bytes and the key the SDK stored for it after the claim', () => {
    for (const node of stored) {
      const leaf = leaves.get(node.id);
      // The raw node transaction of the operator is the stored JSON written as consensus bytes, witness included.
      expect([node.id, leaf?.nodeTx]).toEqual([node.id, rawTransaction(node.node_tx)?.toString('hex')]);
      expect(leaf?.verifyingKey).toBe(node.verifying_public_key);
      // The intermediate refund of the transfer is the refund the claim counts from; the claim keeps its sequence,
      // so the stored refund of the claimed leaf carries the same one.
      expect(leaf?.refundSequence).toBe(node.refund_tx.input[0].sequence);
    }
  });

  it('gives the same context entry from the stored leaf as from the transfer', () => {
    for (const node of stored) {
      const fromStore = signLeaf(node.id, node);
      expect(fromStore?.leaf).toEqual(leaves.get(node.id));
      expect(fromStore?.value).toBe(node.value);
      expect(node.node_tx.output[0].value).toBe(node.value);
    }
  });

  it('makes the claim context of the leaves in the order of a request, and the same leaves as a send context', () => {
    const ids = stored.map((leaf) => leaf.id);
    const context = claimContext(ids, leaves);
    expect(context?.purpose).toBe('claim');
    expect(context?.leaves.map((leaf) => leaf.leafId)).toEqual(ids);
    const own = leafContext('send', ids, new Map(stored.map((leaf) => [leaf.id, leaf])));
    expect(own?.context.leaves).toEqual(context?.leaves);
    expect(own?.values).toEqual(stored.map((leaf) => leaf.value));
  });
});

describe('the captured transfers', () => {
  it('are worth what was sent: 32,768 sats over Spark and 50,000 sats over Lightning', () => {
    const worth = live.queries.map((query) =>
      (query.storedLeaves as StoredLeaf[]).reduce((total, leaf) => total + leaf.value, 0),
    );
    expect(worth).toEqual([32_768, 50_000]);
    expect(live.queries.map((query) => query.storedLeaves.length)).toEqual([1, 6]);
  });

  it('carry no session token', () => {
    expect(JSON.stringify(live.queries)).not.toMatch(/authorization|token/i);
  });

  it('answer no leaves for another transfer id', () => {
    const [query] = live.queries;
    const message = (grpcWebFrames(Buffer.from(query.responseBody, 'hex')) as { messages: Buffer[] }).messages[0];
    expect(transferLeaves(message, '019c5a1e-3d2b-7a90-8f4e-6b1c2d3e4f50')).toEqual(new Map());
  });
});
