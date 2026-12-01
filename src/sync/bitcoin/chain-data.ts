import { createHash } from 'node:crypto';
import * as btc from '@scure/btc-signer';
import type { BitcoinNetwork } from '../../bitcoin/bitcoin-network';
import { MAX_PREVIOUS_TRANSACTION_BYTES, ParsedTransaction, parseRawTransaction } from '../../bitcoin/raw-transaction';

function sha256(data: Buffer): Buffer {
  return createHash('sha256').update(data).digest();
}

/** The output script of an address of the network; throws for an address of another network or no address. */
export function addressScript(address: string, network: BitcoinNetwork): Buffer {
  return Buffer.from(btc.OutScript.encode(btc.Address(network.params).decode(address)));
}

/** Electrum scripthash: SHA-256 of the output script, byte-reversed, hex. */
export function scripthash(script: Uint8Array): string {
  return sha256(Buffer.from(script)).reverse().toString('hex');
}

export type BlockHeader = { hash: string; time: Date; previousHash: string };

/** Parses an 80-byte block header (hex): its hash, its time, and the hash of its parent. */
export function parseHeader(hex: string): BlockHeader {
  if (!/^[0-9a-fA-F]{160}$/.test(hex)) {
    throw new Error('invalid block header');
  }
  const bytes = Buffer.from(hex, 'hex');
  return {
    hash: sha256(sha256(bytes)).reverse().toString('hex'),
    time: new Date(bytes.readUInt32LE(68) * 1000),
    previousHash: Buffer.from(bytes.subarray(4, 36)).reverse().toString('hex'),
  };
}

export type HistoryItem = { tx_hash: string; height: number; fee?: number };

/**
 * The Electrum status of a history: SHA-256 of `txid:height:` for every entry in the server's order, hex; `null` for
 * an empty history (protocol 1.4, "Status").
 */
export function electrumStatus(history: readonly HistoryItem[]): string | null {
  if (history.length === 0) {
    return null;
  }
  return sha256(Buffer.from(history.map((item) => `${item.tx_hash}:${item.height}:`).join(''))).toString('hex');
}

export type AnalysedTransaction = {
  txid: string;
  /** Serialization without witness, hex (the form stored in `btc_transaction.raw_hex`). */
  strippedHex: string;
  vsize: number;
  parsed: ParsedTransaction;
};

/** Parses a raw transaction from the Electrum server and checks that it is the one asked for. */
export function analyseTransaction(rawHex: string, expectedTxid: string): AnalysedTransaction {
  if (!/^([0-9a-fA-F]{2})+$/.test(rawHex)) {
    throw new Error(`transaction ${expectedTxid} is not hex`);
  }
  const raw = Buffer.from(rawHex, 'hex');
  let parsed: ParsedTransaction;
  try {
    parsed = parseRawTransaction(raw, MAX_PREVIOUS_TRANSACTION_BYTES);
  } catch {
    throw new Error(`transaction ${expectedTxid} does not parse`);
  }
  if (parsed.txid !== expectedTxid) {
    throw new Error(`transaction ${expectedTxid} has the txid ${parsed.txid}`);
  }
  const weight = parsed.withoutWitness.length * 3 + raw.length;
  return {
    txid: parsed.txid,
    strippedHex: parsed.withoutWitness.toString('hex'),
    vsize: Math.ceil(weight / 4),
    parsed,
  };
}

export type AddressFlows = {
  /** Per txid: sats paid to the script and sats spent from it. */
  flows: Map<string, { received: bigint; sent: bigint }>;
  /** Per outpoint `txid:vout` of the script: the txid that spends it. */
  spentBy: Map<string, string>;
  /** Per txid: the fee, when every input spends an output of a transaction in the history. */
  fees: Map<string, bigint>;
};

/**
 * What a history means for one script: received and sent per transaction, who spends which output, and the fee of
 * transactions whose inputs all come from the history. Every output of the script is created by a transaction in
 * its history, so the history alone gives every spent value of the script.
 */
export function addressFlows(script: Buffer, transactions: ReadonlyMap<string, AnalysedTransaction>): AddressFlows {
  const flows = new Map<string, { received: bigint; sent: bigint }>();
  const spentBy = new Map<string, string>();
  const fees = new Map<string, bigint>();
  for (const [txid, tx] of transactions) {
    let received = 0n;
    for (const output of tx.parsed.outputs) {
      if (output.script.equals(script)) {
        received += output.value;
      }
    }
    let sent = 0n;
    let inputTotal = 0n;
    let inputsKnown = true;
    for (const input of tx.parsed.inputs) {
      const previous = transactions.get(input.txid)?.parsed.outputs[input.vout];
      if (!previous) {
        inputsKnown = false;
        continue;
      }
      inputTotal += previous.value;
      if (previous.script.equals(script)) {
        sent += previous.value;
        spentBy.set(`${input.txid}:${input.vout}`, txid);
      }
    }
    if (inputsKnown) {
      fees.set(txid, inputTotal - tx.parsed.outputs.reduce((sum, output) => sum + output.value, 0n));
    }
    flows.set(txid, { received, sent });
  }
  return { flows, spentBy, fees };
}
