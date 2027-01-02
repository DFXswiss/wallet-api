import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WAYSTONE_DRAFTS, WAYSTONE_RULES_VERSION } from './drafts';
import {
  Bytes,
  WAYSCRIPT_LEAF_VERSION,
  concatBytes,
  fromHex,
  p2mrAddress,
  p2mrOutput,
  p2mrProgram,
  sha256,
  toHex,
} from './p2mr';
import { Prevout, Transaction, parseTransaction, serializeTransaction } from './p2mr-transaction';
import { ANNEX_TAG, P2mrVerifyResult, verifyP2mrInput } from './p2mr-verify';
import { SIGHASH_ALL, checksigScript, isUsablePublicKey, signatureMessage } from './wayscript';

/** The label of the synthetic previous output: its txid is SHA256(label || merkle root), in internal byte order. */
export const SYNTHETIC_PREVOUT_LABEL = 'dfx.swiss/waystone-regtest/synthetic-prevout/v1';
export const SYNTHETIC_PREVOUT_SATS = 100_000;
export const SYNTHETIC_SPEND_SATS = 99_000;
/** The text of the OP_RETURN output of the synthetic spend. */
export const EXPERIMENT_MARKER = 'dfx-waystone-regtest-experiment';
/** Replaceable, so the spend could never be final by accident (BIP-125). */
export const SYNTHETIC_SEQUENCE = 0xfffffffd;

/** Limits of `POST verify` (else 400 `WaystoneRequestInvalid`). */
export const MAX_VERIFY_TX_BYTES = 100_000;
export const MAX_VERIFY_INPUTS = 8;
export const MAX_WITNESS_ELEMENTS = 16;
/** The longest witness element: the bound of the standard for the elements a script starts with (drafts.ts). */
export const MAX_WITNESS_ELEMENT_BYTES = 6000;
export const MAX_PREVOUT_SCRIPT_BYTES = 10_000;
/** 21 million BTC in sats. */
export const MAX_SATS = 2_100_000_000_000_000;

/** What the experiment does not implement, and why (README.md, "Waystone regtest experiment"). */
export const UNSUPPORTED_PARTS = [
  {
    part: 'generalScripts',
    reason:
      'Only `<public key> OP_CHECKSIG` is run. Every other script, an undefined leaf version and an undefined key type ' +
      'are refused, also where the drafts let such a spend succeed.',
  },
  {
    part: 'consensus',
    reason:
      'Nothing here is consensus, relay or broadcast support: the drafts are not active on any network, the spend is ' +
      'synthetic, regtest only, never broadcast, and the check is a reading of the drafts by this service.',
  },
] as const;

export type PrepareAnswer = {
  network: 'regtest';
  blockchain: 'BitcoinRegtest';
  broadcast: false;
  rulesVersion: typeof WAYSTONE_RULES_VERSION;
  sources: typeof WAYSTONE_DRAFTS;
  output: { merkleRoot: string; scriptPubKey: string; address: string };
  leaves: { leafVersion: number; script: string; leafHash: string; controlBlock: string }[];
  spend: {
    unsignedTx: string;
    inputIndex: 0;
    prevouts: { amountSats: number; scriptPubKey: string }[];
    leafIndex: 0;
    hashType: number;
    sigHash: string;
  };
  unsupported: typeof UNSUPPORTED_PARTS;
};

export type VerifyRequest = {
  unsignedTx: string;
  prevouts: unknown[];
  inputIndex: number;
  witness: string[];
  annexes?: unknown[];
};

const HEX = /^(?:[0-9a-fA-F]{2})*$/;
const PUBLIC_KEY = /^(?:[0-9a-f]{2})+$/;

/** The two leaves of the experiment for a key: `<pk> OP_CHECKSIG`, and `144 OP_CSV OP_DROP <pk> OP_CHECKSIG`. */
export function experimentLeaves(publicKey: Bytes): Bytes[] {
  const checksig = checksigScript(publicKey);
  return [checksig, concatBytes(new Uint8Array([0x02, 0x90, 0x00, 0xb2, 0x75]), checksig)];
}

function invalid(): never {
  throw walletError(400, 'WaystoneRequestInvalid');
}

function hexOf(value: unknown, maxBytes: number): Bytes {
  if (typeof value !== 'string' || value.length > maxBytes * 2 || !HEX.test(value)) {
    invalid();
  }
  return fromHex(value);
}

/**
 * The Waystone regtest experiment (feature `waystoneRegtest`, README.md "Waystone regtest experiment"): pure
 * computation in the process, no database, no outbound call, nothing stored and nothing broadcast.
 */
@Injectable()
export class WaystoneRegtestService {
  /** The P2MR output of a disposable key of the device and a synthetic spend of it through leaf 0. */
  prepare(publicKeyHex: string): PrepareAnswer {
    const publicKey = PUBLIC_KEY.test(publicKeyHex) ? fromHex(publicKeyHex) : new Uint8Array(0);
    if (!isUsablePublicKey(publicKey)) {
      throw walletError(400, 'WaystonePublicKeyInvalid');
    }
    const scripts = experimentLeaves(publicKey);
    const tree = p2mrOutput({
      scriptTree: [
        { script: scripts[0], leafVersion: WAYSCRIPT_LEAF_VERSION },
        { script: scripts[1], leafVersion: WAYSCRIPT_LEAF_VERSION },
      ],
    });
    const scriptPubKey = tree.scriptPubKey;
    const prevout: Prevout = { amountSats: BigInt(SYNTHETIC_PREVOUT_SATS), scriptPubKey };
    const tx: Transaction = {
      version: 2,
      inputs: [
        {
          txid: sha256(new TextEncoder().encode(SYNTHETIC_PREVOUT_LABEL), tree.merkleRoot),
          vout: 0,
          scriptSig: new Uint8Array(0),
          sequence: SYNTHETIC_SEQUENCE,
        },
      ],
      outputs: [
        { amount: BigInt(SYNTHETIC_SPEND_SATS), script: scriptPubKey },
        {
          amount: 0n,
          script: concatBytes(new Uint8Array([0x6a, 0x1f]), new TextEncoder().encode(EXPERIMENT_MARKER)),
        },
      ],
      lockTime: 0,
    };
    const message = signatureMessage(
      {
        tx,
        inputIndex: 0,
        prevouts: [prevout],
        annexes: [undefined],
        tapleafHash: tree.leaves[0].leafHash,
        merklePath: tree.leaves[0].controlBlock.slice(1),
        publicKey,
      },
      SIGHASH_ALL,
    );
    return {
      network: 'regtest',
      blockchain: 'BitcoinRegtest',
      broadcast: false,
      rulesVersion: WAYSTONE_RULES_VERSION,
      sources: WAYSTONE_DRAFTS,
      output: {
        merkleRoot: toHex(tree.merkleRoot),
        scriptPubKey: toHex(scriptPubKey),
        address: p2mrAddress(tree.merkleRoot, 'bcrt'),
      },
      leaves: tree.leaves.map((leaf) => ({
        leafVersion: leaf.leafVersion,
        script: toHex(leaf.script),
        leafHash: toHex(leaf.leafHash),
        controlBlock: toHex(leaf.controlBlock),
      })),
      spend: {
        unsignedTx: toHex(serializeTransaction(tx)),
        inputIndex: 0,
        prevouts: [{ amountSats: SYNTHETIC_PREVOUT_SATS, scriptPubKey: toHex(scriptPubKey) }],
        leafIndex: 0,
        hashType: SIGHASH_ALL,
        // SIGHASH_ALL always has a message.
        sigHash: toHex((message as { hash: Bytes }).hash),
      },
      unsupported: UNSUPPORTED_PARTS,
    };
  }

  /** Checks the witness of one input of a transaction that spends a P2MR output (400 for a malformed request). */
  verify(request: VerifyRequest): P2mrVerifyResult {
    const raw = hexOf(request.unsignedTx, MAX_VERIFY_TX_BYTES);
    let tx: Transaction;
    try {
      tx = parseTransaction(raw);
    } catch {
      invalid();
    }
    if (tx.witnesses || tx.inputs.length === 0 || tx.inputs.length > MAX_VERIFY_INPUTS) {
      invalid();
    }
    if (request.prevouts.length !== tx.inputs.length) {
      invalid();
    }
    const prevouts = request.prevouts.map((entry): Prevout => {
      const prevout = entry as { amountSats?: unknown; scriptPubKey?: unknown } | null;
      const amount = prevout?.amountSats;
      if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0 || amount > MAX_SATS) {
        invalid();
      }
      return { amountSats: BigInt(amount), scriptPubKey: hexOf(prevout?.scriptPubKey, MAX_PREVOUT_SCRIPT_BYTES) };
    });
    if (request.inputIndex < 0 || request.inputIndex >= tx.inputs.length) {
      invalid();
    }
    if (request.witness.length > MAX_WITNESS_ELEMENTS) {
      invalid();
    }
    const witness = request.witness.map((element) => hexOf(element, MAX_WITNESS_ELEMENT_BYTES));
    return verifyP2mrInput(tx, request.inputIndex, prevouts, witness, this.annexes(request, prevouts));
  }

  /**
   * The annexes of the other inputs, one entry per input (hex, or null without one); none of the inputs has one when
   * the request leaves them out. An annex belongs to an input that spends a P2MR output, and that of the checked input
   * is in its witness.
   */
  private annexes(request: VerifyRequest, prevouts: readonly Prevout[]): (Bytes | undefined)[] {
    const entries = request.annexes ?? prevouts.map(() => null);
    if (entries.length !== prevouts.length) {
      invalid();
    }
    return entries.map((entry, index) => {
      if (entry === null) {
        return undefined;
      }
      const annex = hexOf(entry, MAX_WITNESS_ELEMENT_BYTES);
      if (annex[0] !== ANNEX_TAG || index === request.inputIndex || !p2mrProgram(prevouts[index].scriptPubKey)) {
        invalid();
      }
      return annex;
    });
  }
}
