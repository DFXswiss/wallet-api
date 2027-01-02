import { encodeVarInt } from '../psbt-builder';
import { ParsedTransaction, parseRawTransaction } from '../raw-transaction';

/** One entry of a PSBT map: the key (its type and what follows it) and the value. */
export type PsbtField = { type: number; keyData: Buffer; value: Buffer };

/** A PSBT (BIP-174, version 0) as its maps; nothing in them is checked but their form. */
export type PsbtMaps = {
  transaction: ParsedTransaction;
  global: PsbtField[];
  inputs: PsbtField[][];
  outputs: PsbtField[][];
};

const MAGIC = Buffer.from('70736274ff', 'hex');
const GLOBAL_UNSIGNED_TX = 0x00;
const GLOBAL_VERSION = 0xfb;
const MAP_END = Buffer.from([0]);

/**
 * Splits a PSBT into its maps. Unlike a PSBT library it parses no previous transaction and checks no public key: this
 * service takes only signatures from a PSBT it is given and verifies each against what it stored, and the checks of a
 * library take several times as long as those signatures (docs/response-time-rule.md). Throws for bytes that are no PSBT, for a
 * key given twice, and for anything after the last map.
 */
export function readPsbt(bytes: Buffer): PsbtMaps {
  let offset = MAGIC.length;
  if (!bytes.subarray(0, offset).equals(MAGIC)) {
    throw new Error('no PSBT');
  }
  const take = (length: number): Buffer => {
    if (offset + length > bytes.length) {
      throw new Error('PSBT ends early');
    }
    offset += length;
    return bytes.subarray(offset - length, offset);
  };
  // No length needs more than four bytes: the whole PSBT is shorter than that.
  const compactSize = (): number => {
    const first = take(1)[0];
    if (first === 0xff) {
      throw new Error('PSBT length out of range');
    }
    return first < 0xfd ? first : first === 0xfd ? take(2).readUInt16LE() : take(4).readUInt32LE();
  };
  const map = (): PsbtField[] => {
    const fields: PsbtField[] = [];
    const seen = new Set<string>();
    for (let length = compactSize(); length > 0; length = compactSize()) {
      const key = take(length);
      const name = key.toString('latin1');
      if (seen.has(name)) {
        throw new Error('PSBT key given twice');
      }
      seen.add(name);
      fields.push({ type: key[0], keyData: key.subarray(1), value: take(compactSize()) });
    }
    return fields;
  };
  const global = map();
  const unsigned = global.find((field) => field.type === GLOBAL_UNSIGNED_TX && field.keyData.length === 0);
  if (!unsigned || global.some((field) => field.type === GLOBAL_VERSION && !field.value.equals(Buffer.alloc(4)))) {
    throw new Error('no PSBT of version 0');
  }
  const transaction = parseRawTransaction(unsigned.value);
  if (transaction.segwit || transaction.inputs.some((input) => input.scriptSigLength > 0)) {
    throw new Error('PSBT transaction is signed');
  }
  const inputs = transaction.inputs.map(map);
  const outputs = transaction.outputs.map(map);
  if (offset !== bytes.length) {
    throw new Error('PSBT goes on after its last map');
  }
  return { transaction, global, inputs, outputs };
}

/** The bytes of a PSBT of these maps, the fields of each in the order of their types. */
export function writePsbt({ global, inputs, outputs }: Omit<PsbtMaps, 'transaction'>): Buffer {
  const parts: Buffer[] = [MAGIC];
  for (const map of [global, ...inputs, ...outputs]) {
    for (const { type, keyData, value } of [...map].sort((a, b) => a.type - b.type)) {
      parts.push(encodeVarInt(1 + keyData.length), Buffer.from([type]), keyData, encodeVarInt(value.length), value);
    }
    parts.push(MAP_END);
  }
  return Buffer.concat(parts);
}

/** The items of a serialized witness stack; throws when it is none. */
export function readWitness(bytes: Buffer): Buffer[] {
  let offset = 0;
  const compactSize = (): number => {
    const first = bytes.readUInt8(offset++);
    if (first < 0xfd) {
      return first;
    }
    if (first > 0xfd) {
      throw new Error('witness item too long');
    }
    offset += 2;
    return bytes.readUInt16LE(offset - 2);
  };
  const items: Buffer[] = [];
  for (let left = compactSize(); left > 0; left--) {
    const length = compactSize();
    if (offset + length > bytes.length) {
      throw new Error('witness ends early');
    }
    items.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  if (offset !== bytes.length) {
    throw new Error('witness goes on after its last item');
  }
  return items;
}

/** A witness stack as a transaction carries it. */
export function writeWitness(items: readonly Uint8Array[]): Buffer {
  return Buffer.concat([encodeVarInt(items.length), ...items.flatMap((item) => [encodeVarInt(item.length), item])]);
}
