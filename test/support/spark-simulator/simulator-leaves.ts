import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import * as btc from '@scure/btc-signer';
import { LeafStore, SignLeaf, rawTransaction, signLeaf } from '../../../src/sync/spark/sign-context';
import type { ClaimLeafSource } from '../../../src/sync/spark/spark-wallets';
import { sha256 } from './simulator-formats';
import { LeafClaim, LedgerLeaf, LedgerState, LedgerStore, readLedger } from './simulator-ledger';

/**
 * The leaves of the simulator's wallets (docs/sync-service.md, "Spark simulator: a test double only"). The device signs
 * a claim and a package only for leaves whose data it can read: it builds the refunds of each leaf from its node
 * transaction and refund sequence and checks that the node transaction pays the leaf's verifying key and that the
 * leaves are worth what the user confirmed (`sparkExpectedSighashes` of `@dfx.swiss/wallet`). The simulator therefore
 * gives every claim and every package leaves of that form, and hands their data to the sync service in the place of the
 * SDK's leaf store and of the coordinator (`leafStore` and `claimLeaves` of `sparkModule`).
 *
 * Play money keeps no tree: a leaf is made where the flow needs one. A claim brings one leaf worth the transfer, and a
 * package spends one leaf worth exactly amount plus fee, made from the wallet's balance when the package is built, as
 * the SDK would after a leaf swap with the service provider, without asking the device. The balance stays that of the
 * ledger's payments (`balanceOf`); the leaves only carry the data the device checks. No leaf exists on any network.
 */

/** The refund sequence of every simulated leaf: the SDK's first timelock (`SPARK_INITIAL_SEQUENCES.cpfp`). */
export const SIMULATED_REFUND_SEQUENCE = 2000;

/** Transactions of a Spark leaf have version 3 and no lock time, as the device builds the refunds. */
const TX_VERSION = 3;

const simulatorBytes = (label: string) => sha256(`dfx-spark-simulator:v1:${label}`);

/** The verifying key of a simulated leaf: a public key of the simulator, by leaf id. */
export function leafVerifyingKey(leafId: string): string {
  return Buffer.from(secp256k1.getPublicKey(simulatorBytes(`leaf:${leafId}`), true)).toString('hex');
}

/** The script a refund of the leaf spends: the taproot output of the verifying key, as `sparkKeyScript` builds it. */
function leafScript(verifyingKey: string): string {
  return Buffer.from(btc.p2tr(Buffer.from(verifyingKey, 'hex').subarray(1)).script).toString('hex');
}

/**
 * The node transaction of a simulated leaf in the form SDK 0.28.3 stores a transaction (the JSON of `bitcoin` 0.32's
 * `Transaction`): one input from an outpoint of the simulator, one output of the leaf's value to its verifying key.
 */
function storedNodeTx(leafId: string, value: number, verifyingKey: string): Record<string, unknown> {
  return {
    version: TX_VERSION,
    lock_time: 0,
    input: [
      {
        previous_output: `${simulatorBytes(`outpoint:${leafId}`).toString('hex')}:0`,
        script_sig: '',
        sequence: SIMULATED_REFUND_SEQUENCE,
        witness: [],
      },
    ],
    output: [{ value, script_pubkey: leafScript(verifyingKey) }],
  };
}

/** The stored txid of a transaction in that form (displayed, byte-reversed), for the refund's outpoint. */
function storedTxid(tx: Record<string, unknown>): string {
  const raw = rawTransaction(tx) as Buffer;
  return sha256(sha256(raw)).reverse().toString('hex');
}

/**
 * The `TreeNode` of a simulated leaf with the fields of SDK 0.28.3's stored form that the sync service reads for a
 * sign context (`signLeaf`): no direct transaction, no parent.
 */
export function leafNode(leafId: string, leaf: Pick<LedgerLeaf, 'value'>): Record<string, unknown> {
  const verifyingKey = leafVerifyingKey(leafId);
  const nodeTx = storedNodeTx(leafId, leaf.value, verifyingKey);
  const script = (nodeTx.output as { script_pubkey: string }[])[0].script_pubkey;
  return {
    id: leafId,
    node_tx: nodeTx,
    refund_tx: {
      version: TX_VERSION,
      lock_time: 0,
      input: [
        {
          previous_output: `${storedTxid(nodeTx)}:0`,
          script_sig: '',
          sequence: SIMULATED_REFUND_SEQUENCE,
          witness: [],
        },
      ],
      output: [{ value: leaf.value, script_pubkey: script }],
    },
    direct_tx: null,
    verifying_public_key: verifyingKey,
  };
}

/** The entry of a simulated leaf in a claim context, as the coordinator's answer gives it (`transferLeaf`). */
export function claimEntry(leafId: string, leaf: Pick<LedgerLeaf, 'value'>): SignLeaf {
  return (signLeaf(leafId, leafNode(leafId, leaf)) as { leaf: SignLeaf }).leaf;
}

/**
 * ECIES to `publicKey` (33 bytes) in the form the SDK's signer opens a leaf key ciphertext of a claim with: an
 * ephemeral key (65 bytes, uncompressed), HKDF-SHA256 of the ephemeral key and the shared point (both uncompressed)
 * as the AES-256-GCM key, then the 16-byte nonce, the tag and the ciphertext.
 */
export function eciesEncrypt(publicKey: Uint8Array, message: Uint8Array): Buffer {
  const ephemeral = secp256k1.utils.randomPrivateKey();
  const ephemeralPublic = secp256k1.getPublicKey(ephemeral, false);
  const shared = secp256k1.getSharedSecret(ephemeral, publicKey, false);
  const key = Buffer.from(
    hkdfSync('sha256', Buffer.concat([ephemeralPublic, shared]), Buffer.alloc(0), Buffer.alloc(0), 32),
  );
  const nonce = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(message), cipher.final()]);
  return Buffer.concat([ephemeralPublic, nonce, cipher.getAuthTag(), body]);
}

/** The key the simulator signs as the sender of a claim with; the sender's own key is on the sender's device. */
const SENDER_KEY = simulatorBytes('claim-sender');

/**
 * The claim of a leaf that comes to `identity`: the key of the leaf encrypted to the receiving wallet's identity key,
 * and a sender signature over leaf id, transfer id and ciphertext (hex). The key is a fresh random scalar; the device's
 * signer opens it and hands the pinned operators shares of its tweak, which no operator receives here. The signature
 * is made with a key of the simulator: SDK 0.28.3 checks it in the SDK, which the simulator stands in for, and the
 * device's signer does not read it.
 */
export function leafClaim(leafId: string, transferId: string, identity: string): LeafClaim {
  const ciphertext = eciesEncrypt(Buffer.from(identity, 'hex'), secp256k1.utils.randomPrivateKey());
  const signed = sha256(Buffer.concat([Buffer.from(leafId), Buffer.from(transferId), ciphertext]));
  return {
    leafKeyCiphertext: ciphertext.toString('hex'),
    senderSignature: Buffer.from(secp256k1.sign(signed, SENDER_KEY).toCompactRawBytes()).toString('hex'),
  };
}

/** One leaf of a `prepareClaim` request (SDK `ExternalClaimLeafInput`), from the claim kept with the leaf. */
export function claimLeafInput(leafId: string, claim: LeafClaim): Record<string, unknown> {
  return {
    nodeId: { id: leafId },
    senderSignature: [...Buffer.from(claim.senderSignature, 'hex')],
    leafKeyCiphertext: [...Buffer.from(claim.leafKeyCiphertext, 'hex')],
  };
}

/** The leaves of `identity` among `leafIds` that `wanted` keeps, by id. */
function ownLeaves(
  state: LedgerState,
  identity: string,
  leafIds: readonly string[],
  wanted: (leaf: LedgerLeaf) => boolean,
): Map<string, LedgerLeaf> {
  const found = new Map<string, LedgerLeaf>();
  for (const leafId of leafIds) {
    const leaf = Object.hasOwn(state.leaves, leafId) ? state.leaves[leafId] : undefined;
    if (leaf?.identity === identity && wanted(leaf)) {
      found.set(leafId, leaf);
    }
  }
  return found;
}

const asNodes = (leaves: Map<string, LedgerLeaf>) =>
  new Map<string, unknown>([...leaves].map(([leafId, leaf]) => [leafId, leafNode(leafId, leaf)]));

/** The simulator's leaves as the sync service reads a wallet's own leaves (`LeafStore`). */
export function simulatedLeafStore(store: LedgerStore): LeafStore {
  return {
    nodes: async (identity, leafIds) =>
      readLedger(store, (state) => asNodes(ownLeaves(state, identity, leafIds, () => true))),
    held: async (identity, leafIds) =>
      readLedger(store, (state) => asNodes(ownLeaves(state, identity, leafIds, (leaf) => leaf.status === 'available'))),
    // A simulated leaf has no parent: it is never renewed.
    parents: async () => new Map(),
  };
}

/**
 * The simulator's leaves of a pending transfer, as the sync service reads them for a claim (`ClaimLeafSource`): the
 * leaves of the transfer the `prepareClaim` request names that come to `identity`, by leaf id.
 */
export function simulatedClaimLeaves(store: LedgerStore): ClaimLeafSource {
  return async (identity, request) => {
    const transferId = (Object(request) as { transferId?: unknown }).transferId;
    return readLedger(store, (state) => {
      const entries = new Map<string, unknown>();
      for (const [leafId, leaf] of Object.entries(state.leaves)) {
        if (leaf.identity === identity && leaf.transferId === transferId && leaf.status === 'claiming') {
          entries.set(leafId, claimEntry(leafId, leaf));
        }
      }
      return entries;
    });
  };
}
