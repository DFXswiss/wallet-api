import * as btc from '@scure/btc-signer';
import { REGTEST_PARAMS, decodeWalletAddress, BITCOIN_NETWORKS } from '../src/bitcoin/bitcoin-network';
import {
  Bip32Derivation,
  FINAL_SEQUENCE,
  PsbtInput,
  PsbtOutput,
  RBF_SEQUENCE,
  buildUnsignedPayment,
  serializeWithoutWitness,
  txidFromSerialization,
  unsignedTxid,
} from '../src/bitcoin/psbt-builder';
import { createPublicKey } from 'node:crypto';
import {
  PreparedPrevout,
  SIGHASH_ALL,
  extractFromPsbt,
  MAX_PREVIOUS_TRANSACTION_BYTES,
  hasValidP2wpkhSignatures,
  inputTxidsOf,
  isSignedP2wpkh,
  outpointKey,
  p2wpkhSighashPreimage,
  parseRawTransaction,
  parseTransactionHex,
  strictLowSSignature,
} from '../src/bitcoin/raw-transaction';
import {
  SECP256K1_N,
  SECP256K1_SPKI_PREFIX,
  derSignature as der,
  ecdsaSign,
  p2wpkh,
  privateKey,
  publicKey,
  walletCode,
} from './bitcoin-fixtures';
import { previousTransaction } from './bitcoin-service.fixtures';

const regtest = BITCOIN_NETWORKS.BitcoinRegtest;

function script(seed: number): Uint8Array {
  return decodeWalletAddress(regtest, p2wpkh(seed, REGTEST_PARAMS)).script;
}

/** An input spending output `vout` of a real previous transaction that pays `value` to the key `seed`. */
function spending(value: number, byte: string, seed: number, vout: number): PsbtInput {
  const previous = previousTransaction(value, byte, p2wpkh(seed, REGTEST_PARAMS), vout);
  return { txid: txidFromSerialization(previous), vout, value, script: script(seed), previousTransaction: previous };
}

const inputs: PsbtInput[] = [spending(60_000, 'a', 1, 1), spending(40_000, 'b', 2, 0)];

const outputs: PsbtOutput[] = [
  { value: 70_000, script: script(3) },
  { value: 29_791, script: script(2) },
];

const prevoutScripts = new Map(inputs.map((input) => [outpointKey(input.txid, input.vout), input.script]));

/** Re-serializes `raw` with the witness stacks `witnesses` (one per input). */
function withWitnesses(raw: Buffer, witnesses: Buffer[][]): Buffer {
  const unsigned = serializeWithoutWitness(inputs, outputs, RBF_SEQUENCE);
  expect(parseRawTransaction(raw).txid).toBe(parseRawTransaction(unsigned).txid);
  // Every count and length here is below 0xfd, so each varint is one byte.
  const item = (bytes: Buffer) => Buffer.concat([Buffer.from([bytes.length]), bytes]);
  const stacks = witnesses.map((stack) => Buffer.concat([Buffer.from([stack.length]), ...stack.map(item)]));
  return Buffer.concat([
    unsigned.subarray(0, 4),
    Buffer.from([0x00, 0x01]),
    unsigned.subarray(4, unsigned.length - 4),
    ...stacks,
    unsigned.subarray(unsigned.length - 4),
  ]);
}

function signAll(psbt: string, finalize = true): btc.Transaction {
  const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbt, 'base64')));
  tx.signIdx(privateKey(1), 0);
  tx.signIdx(privateKey(2), 1);
  if (finalize) {
    tx.finalize();
  }
  return tx;
}

describe('unsigned PSBT', () => {
  it('carries witnessUtxo, the sequence, and the outputs', () => {
    const { psbt } = buildUnsignedPayment(inputs, outputs, RBF_SEQUENCE);
    const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbt, 'base64')));
    expect(tx.inputsLength).toBe(2);
    expect(tx.outputsLength).toBe(2);
    const first = tx.getInput(0);
    expect(Buffer.from(first.txid as Uint8Array).toString('hex')).toBe(inputs[0].txid);
    expect(first.index).toBe(1);
    expect(first.sequence).toBe(RBF_SEQUENCE);
    expect(first.witnessUtxo?.amount).toBe(60_000n);
    expect(Buffer.from(first.witnessUtxo?.script as Uint8Array).equals(Buffer.from(script(1)))).toBe(true);
    expect(first.bip32Derivation ?? []).toHaveLength(0);
    expect(tx.getOutput(0).amount).toBe(70_000n);
    expect(tx.getOutput(1).amount).toBe(29_791n);
  });

  it('carries the full previous transaction of every input as nonWitnessUtxo', () => {
    const { psbt } = buildUnsignedPayment(inputs, outputs, RBF_SEQUENCE);
    const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbt, 'base64')));
    inputs.forEach((input, index) => {
      const previous = tx.getInput(index).nonWitnessUtxo;
      expect(previous).toBeDefined();
      const raw = Buffer.from(btc.RawTx.encode(previous as NonNullable<typeof previous>));
      expect(raw.equals(Buffer.from(input.previousTransaction))).toBe(true);
      expect(txidFromSerialization(raw)).toBe(input.txid);
      expect(previous?.outputs[input.vout].amount).toBe(BigInt(input.value));
    });
  });

  // btc-signer is the reference: the bytes this service writes are those of the library it wrote them with before.
  it('writes byte for byte what btc-signer writes', () => {
    const reference = (from: PsbtInput[], to: PsbtOutput[], sequence: number, withPrevious: boolean) => {
      const field = (derivation: Bip32Derivation | undefined) =>
        derivation
          ? {
              bip32Derivation: [
                [derivation.publicKey, { fingerprint: derivation.fingerprint, path: derivation.path }] as [
                  Uint8Array,
                  { fingerprint: number; path: number[] },
                ],
              ],
            }
          : {};
      const tx = new btc.Transaction({ version: 2, lockTime: 0 });
      for (const input of from) {
        tx.addInput({
          txid: new Uint8Array(Buffer.from(input.txid, 'hex')),
          index: input.vout,
          sequence,
          witnessUtxo: { script: input.script, amount: BigInt(input.value) },
          ...(withPrevious ? { nonWitnessUtxo: input.previousTransaction } : {}),
          ...field(input.derivation),
        });
      }
      for (const output of to) {
        tx.addOutput({ script: output.script, amount: BigInt(output.value), ...field(output.derivation) });
      }
      return Buffer.from(tx.toPSBT()).toString('base64');
    };
    const derivation = (seed: number, index: number): Bip32Derivation => ({
      publicKey: publicKey(seed),
      fingerprint: index % 2 === 0 ? 0xe2867bb6 : 0x00000001,
      path: [0x80000054, 0x80000001, 0x80000000, index % 2, index],
    });
    const p2tr = { value: 21_000_000_00000000, script: btc.p2tr(publicKey(5).subarray(1)).script };
    // 300 inputs pass the first length of a varint that takes three bytes, in the transaction and in the PSBT.
    for (const count of [1, 2, 3, 252, 253, 300]) {
      const from = Array.from({ length: count }, (_, index) => {
        const input = spending(10_000 + index, 'c', 1 + (index % 4), index % 3);
        return index % 5 === 4 ? input : { ...input, derivation: derivation(1 + (index % 4), index) };
      });
      for (const to of [outputs, [{ ...outputs[0], derivation: derivation(3, 7) }, p2tr], [p2tr]]) {
        for (const sequence of [RBF_SEQUENCE, FINAL_SEQUENCE]) {
          const built = buildUnsignedPayment(from, to, sequence);
          expect(built.psbt).toBe(reference(from, to, sequence, true));
          expect(built.storedPsbt).toBe(reference(from, to, sequence, false));
          expect(built.txid).toBe(unsignedTxid(from, to, sequence));
        }
      }
    }
  });

  it('has the txid of the signed transaction', () => {
    const unsigned = buildUnsignedPayment(inputs, outputs, RBF_SEQUENCE);
    const signed = signAll(unsigned.psbt);
    const parsed = parseRawTransaction(Buffer.from(signed.extract()));
    expect(parsed.txid).toBe(unsigned.txid);
    expect(signed.id).toBe(unsigned.txid);
    expect(parsed.segwit).toBe(true);
    expect(isSignedP2wpkh(parsed, prevoutScripts)).toBe(true);
    expect(parsed.inputs.map((input) => input.sequence)).toEqual([RBF_SEQUENCE, RBF_SEQUENCE]);
  });

  it('changes the txid with the sequence', () => {
    expect(unsignedTxid(inputs, outputs, RBF_SEQUENCE)).not.toBe(unsignedTxid(inputs, outputs, FINAL_SEQUENCE));
    const signed = signAll(buildUnsignedPayment(inputs, outputs, FINAL_SEQUENCE).psbt);
    expect(parseRawTransaction(Buffer.from(signed.extract())).inputs[0].sequence).toBe(FINAL_SEQUENCE);
  });
});

describe('raw transaction parser', () => {
  it('round-trips the serialization without witness', () => {
    const raw = serializeWithoutWitness(inputs, outputs, RBF_SEQUENCE);
    const parsed = parseRawTransaction(raw);
    expect(parsed).toMatchObject({ version: 2, locktime: 0, segwit: false });
    expect(parsed.txid).toBe(unsignedTxid(inputs, outputs, RBF_SEQUENCE));
    expect(parsed.inputs.map((input) => [input.txid, input.vout])).toEqual(
      inputs.map((input) => [input.txid, input.vout]),
    );
    expect(parsed.outputs.map((output) => output.value)).toEqual([70_000n, 29_791n]);
    expect(isSignedP2wpkh(parsed, prevoutScripts)).toBe(false);
  });

  it('refuses truncated, padded, and empty bytes', () => {
    const raw = serializeWithoutWitness(inputs, outputs, RBF_SEQUENCE);
    for (const bytes of [Buffer.alloc(0), raw.subarray(0, raw.length - 1), Buffer.concat([raw, Buffer.from([0])])]) {
      expect(walletCode(() => parseRawTransaction(bytes))).toEqual({ status: 400, code: 'TransactionInvalid' });
    }
  });

  it('refuses a transaction without inputs or outputs', () => {
    const noInputs = Buffer.from('02000000000100000000', 'hex');
    expect(walletCode(() => parseRawTransaction(noInputs))).toEqual({ status: 400, code: 'TransactionInvalid' });
    const noOutputs = serializeWithoutWitness(inputs, [], RBF_SEQUENCE);
    expect(walletCode(() => parseRawTransaction(noOutputs))).toEqual({ status: 400, code: 'TransactionInvalid' });
  });

  it('reads the input txids as the parser does, and refuses exactly what the parser refuses', () => {
    // Transactions of every shape the parser reads (legacy and segwit, 1 to 4 inputs, varints of 1, 3, 5 and 9 bytes,
    // empty scripts and witness items, inputs without witness; the shapes are counted and asserted below), fixed ones
    // the generator does not make (zero inputs in a long count, zero outputs) and the smallest case of one it also
    // makes (a witness only on an input before the last), each also cut at every length, with one byte more, with each
    // byte replaced by 0x00, 0x01, 0xfd, 0xfe, 0xff and its complement, and under a `maxBytes` one byte too small.
    let seed = 7;
    // A linear congruential generator, computed exactly (BigInt), whose high bits are read.
    const random = (below: number) => {
      seed = Number((BigInt(seed) * 1_103_515_245n + 12_345n) % 2_147_483_648n);
      return Math.floor((seed / 2_147_483_648) * below);
    };
    const bytes = (length: number) => Buffer.from(Array.from({ length }, () => random(256)));
    // The widths of the varints of the transaction being built.
    let widths = new Set<number>();
    // A varint of `value` in the shortest form, or now and then in a longer one (3, 5 or 9 bytes).
    const varInt = (value: number) => {
      const form = random(8);
      let encoded: Buffer;
      if (value < 0xfd && form > 2) {
        encoded = Buffer.from([value]);
      } else if (form === 0 || form > 2) {
        encoded = Buffer.alloc(3, 0xfd);
        encoded.writeUInt16LE(value, 1);
      } else if (form === 1) {
        encoded = Buffer.alloc(5, 0xfe);
        encoded.writeUInt32LE(value, 1);
      } else {
        encoded = Buffer.alloc(9, 0xff);
        encoded.writeBigUInt64LE(BigInt(value), 1);
      }
      widths.add(encoded.length);
      return encoded;
    };
    const transaction = () => {
      widths = new Set<number>();
      const segwit = random(2) === 1;
      const inputCount = 1 + random(4);
      const parts = [bytes(4), segwit ? Buffer.from([0x00, 0x01]) : Buffer.alloc(0), varInt(inputCount)];
      for (let input = 0; input < inputCount; input++) {
        const scriptSig = bytes(random(3) === 0 ? random(4) : 0);
        parts.push(bytes(36), varInt(scriptSig.length), scriptSig, bytes(4));
      }
      const outputCount = 1 + random(3);
      parts.push(varInt(outputCount));
      for (let output = 0; output < outputCount; output++) {
        const script = bytes(random(26));
        parts.push(bytes(8), varInt(script.length), script);
      }
      if (segwit) {
        const bare = random(4) === 0;
        for (let input = 0; input < inputCount; input++) {
          const items = bare ? 0 : random(3);
          parts.push(varInt(items));
          for (let item = 0; item < items; item++) {
            const data = bytes(random(6));
            parts.push(varInt(data.length), data);
          }
        }
      }
      parts.push(bytes(4));
      return { raw: Buffer.concat(parts), segwit, inputCount, widths };
    };
    const outcome = <T>(run: () => T) => {
      try {
        return { txids: run() };
      } catch (error) {
        return walletCode(() => {
          throw error;
        });
      }
    };
    const same = (raw: Buffer, maxBytes = MAX_PREVIOUS_TRANSACTION_BYTES) =>
      expect(outcome(() => inputTxidsOf(raw, maxBytes))).toEqual(
        outcome(() => parseRawTransaction(raw, maxBytes).inputs.map((input) => input.txid)),
      );
    const signed = Buffer.from(signAll(buildUnsignedPayment(inputs, outputs, RBF_SEQUENCE).psbt).extract());
    // Zero inputs in a count of 3, 5 and 9 bytes, with one output and the locktime: the parser refuses them.
    const noInputs = ['fd0000', 'fe00000000', 'ff0000000000000000'].map((count) =>
      Buffer.from(`01000000${count}01${'00'.repeat(8)}0000000000`, 'hex'),
    );
    const input = `${'11'.repeat(32)}00000000` + '00' + 'ffffffff';
    // One input and zero outputs in a count of 1, 3, 5 and 9 bytes, then the locktime: the parser refuses them.
    const noOutputs = ['00', 'fd0000', 'fe00000000', 'ff0000000000000000'].map((count) =>
      Buffer.from(`0100000001${input}${count}00000000`, 'hex'),
    );
    // Segwit, two inputs, a witness item only on the first: the parser reads it.
    const witnessFirst = Buffer.from(
      `020000000001` + `02${input}${input}` + `01${'00'.repeat(8)}00` + `0101aa` + `00` + '00000000',
      'hex',
    );
    const samples = [
      serializeWithoutWitness(inputs, outputs, RBF_SEQUENCE),
      signed,
      ...noInputs,
      ...noOutputs,
      witnessFirst,
    ];
    // The shapes of the generated transactions the parser reads.
    const shapes = {
      generated: 0,
      read: 0,
      refused: 0,
      segwitRead: 0,
      severalInputsRead: 0,
      widths: new Set<number>(),
    };
    for (let index = 0; index < 80; index++) {
      const generated = transaction();
      samples.push(generated.raw);
      shapes.generated++;
      generated.widths.forEach((width) => shapes.widths.add(width));
      if ('txids' in outcome(() => parseRawTransaction(generated.raw, MAX_PREVIOUS_TRANSACTION_BYTES))) {
        shapes.read++;
        shapes.segwitRead += generated.segwit ? 1 : 0;
        shapes.severalInputsRead += generated.inputCount > 1 ? 1 : 0;
      } else {
        shapes.refused++;
      }
    }
    expect(noInputs.map((raw) => 'code' in outcome(() => parseRawTransaction(raw)))).toEqual([true, true, true]);
    expect(noOutputs.map((raw) => 'code' in outcome(() => parseRawTransaction(raw)))).toEqual([true, true, true, true]);
    expect(parseRawTransaction(witnessFirst).inputs.map((each) => each.witness.length)).toEqual([1, 0]);
    let read = 0;
    let refused = 0;
    for (const raw of samples) {
      read += 'txids' in outcome(() => parseRawTransaction(raw, MAX_PREVIOUS_TRANSACTION_BYTES)) ? 1 : 0;
      same(raw);
      same(raw, raw.length);
      same(raw, raw.length - 1);
      same(Buffer.concat([raw, Buffer.from([0])]));
      for (let length = 0; length < raw.length; length++) {
        same(raw.subarray(0, length));
      }
      for (let at = 0; at < raw.length; at++) {
        for (const value of [0x00, 0x01, 0xfd, 0xfe, 0xff, raw[at] ^ 0xff]) {
          const changed = Buffer.from(raw);
          changed[at] = value;
          same(changed);
          refused += 'code' in outcome(() => parseRawTransaction(changed, MAX_PREVIOUS_TRANSACTION_BYTES)) ? 1 : 0;
        }
      }
    }
    // The generated shapes the comment above names: segwit transactions and ones of several inputs read, every varint
    // width, and both ways (read, refused) among the generated and the changed transactions.
    if (process.env.PSBT_SHAPES === '1') {
      // `read` and `refused` count every sample and every changed one: printed under their own names.
      console.log(
        JSON.stringify({ ...shapes, widths: [...shapes.widths].sort(), samplesRead: read, changedRefused: refused }),
      );
    }
    expect({
      segwitRead: shapes.segwitRead >= 10,
      severalInputsRead: shapes.severalInputsRead >= 20,
      widths: [...shapes.widths].sort((a, b) => a - b),
      generatedRead: shapes.read >= 40,
      generatedRefused: shapes.refused >= 5,
      read: read > 40,
      refused: refused > 4_000,
    }).toEqual({
      segwitRead: true,
      severalInputsRead: true,
      widths: [1, 3, 5, 9],
      generatedRead: true,
      generatedRefused: true,
      read: true,
      refused: true,
    });
    expect(inputTxidsOf(signed)).toEqual(inputs.map((input) => input.txid));
    // About 4.5 s on one core: tens of thousands of changed transactions, each read both ways.
  }, 30_000);

  it('refuses hex that is not hex', () => {
    for (const hex of ['', 'abc', 'zz', '0x00']) {
      expect(walletCode(() => parseTransactionHex(hex))).toEqual({ status: 400, code: 'TransactionInvalid' });
    }
    expect(parseTransactionHex('00FF').equals(Buffer.from([0, 255]))).toBe(true);
  });
});

describe('P2WPKH signature shape', () => {
  const signed = () => {
    const raw = Buffer.from(signAll(buildUnsignedPayment(inputs, outputs, RBF_SEQUENCE).psbt).extract());
    return { raw, witnesses: parseRawTransaction(raw).inputs.map((input) => input.witness) };
  };
  const check = (raw: Buffer, scripts: ReadonlyMap<string, Uint8Array> = prevoutScripts) =>
    isSignedP2wpkh(parseRawTransaction(raw), scripts);

  it('accepts the device-signed transaction and its re-serialization', () => {
    const { raw, witnesses } = signed();
    expect(check(raw)).toBe(true);
    expect(withWitnesses(raw, witnesses).equals(raw)).toBe(true);
  });

  it('refuses an empty or oversized signature item', () => {
    const { raw, witnesses } = signed();
    for (const signature of [Buffer.alloc(0), Buffer.alloc(74, 0x30)]) {
      expect(check(withWitnesses(raw, [[signature, witnesses[0][1]], witnesses[1]]))).toBe(false);
    }
    expect(check(withWitnesses(raw, [[Buffer.alloc(73, 0x30), witnesses[0][1]], witnesses[1]]))).toBe(true);
  });

  it('refuses a witness that is not two items, and an input without witness', () => {
    const { raw, witnesses } = signed();
    expect(check(withWitnesses(raw, [[witnesses[0][1]], witnesses[1]]))).toBe(false);
    expect(check(withWitnesses(raw, [[...witnesses[0], Buffer.from([1])], witnesses[1]]))).toBe(false);
    expect(check(withWitnesses(raw, [[], witnesses[1]]))).toBe(false);
  });

  it('refuses a public key that is not the prepared input key or not compressed', () => {
    const { raw, witnesses } = signed();
    const other = Buffer.from(publicKey(3));
    expect(check(withWitnesses(raw, [[witnesses[0][0], other], witnesses[1]]))).toBe(false);
    // Swapped keys: each is a valid wallet key, but not the key of the input it signs.
    expect(
      check(
        withWitnesses(raw, [
          [witnesses[0][0], witnesses[1][1]],
          [witnesses[1][0], witnesses[0][1]],
        ]),
      ),
    ).toBe(false);
    const badPrefix = Buffer.from(witnesses[0][1]);
    badPrefix[0] = 0x04;
    expect(check(withWitnesses(raw, [[witnesses[0][0], badPrefix], witnesses[1]]))).toBe(false);
  });

  it('refuses when the prepared inputs do not cover every input', () => {
    const { raw } = signed();
    const partial = new Map([...prevoutScripts].slice(0, 1));
    expect(check(raw, partial)).toBe(false);
    expect(check(raw, new Map())).toBe(false);
  });
});

describe('P2WPKH signature verification', () => {
  const prevouts = new Map<string, PreparedPrevout>(
    inputs.map((input) => [outpointKey(input.txid, input.vout), { script: input.script, value: input.value }]),
  );
  const signedRaw = (sighash?: number) => {
    const tx = btc.Transaction.fromPSBT(
      new Uint8Array(Buffer.from(buildUnsignedPayment(inputs, outputs, RBF_SEQUENCE).psbt, 'base64')),
    );
    if (sighash === undefined) {
      tx.signIdx(privateKey(1), 0);
    } else {
      tx.updateInput(0, { sighashType: sighash });
      tx.signIdx(privateKey(1), 0, [sighash]);
    }
    tx.signIdx(privateKey(2), 1);
    tx.finalize();
    return Buffer.from(tx.extract());
  };
  const signed = () => {
    const raw = signedRaw();
    return { raw, witnesses: parseRawTransaction(raw).inputs.map((input) => input.witness) };
  };
  const verified = (raw: Buffer, map: ReadonlyMap<string, PreparedPrevout> = prevouts) =>
    hasValidP2wpkhSignatures(parseRawTransaction(raw), map);
  /** A low-s signature of key `seed` over the BIP-143 digest of input `index`, in DER with `sighash` appended. */
  const signInput = (raw: Buffer, index: number, seed: number, sighash = SIGHASH_ALL, highS = false) => {
    const parsed = parseRawTransaction(raw);
    const preimage = p2wpkhSighashPreimage(parsed, index, inputs[index].script, BigInt(inputs[index].value));
    const { r, s } = ecdsaSign(seed, preimage);
    return Buffer.concat([der(r, highS ? SECP256K1_N - s : s), Buffer.from([sighash])]);
  };

  it('accepts the device-signed transaction', () => {
    expect(verified(signed().raw)).toBe(true);
  });

  it('computes the preimage btc-signer signs', () => {
    const { raw, witnesses } = signed();
    // Our own signature over our preimage verifies, and so does the device's: both sign the same digest.
    const own = signInput(raw, 0, 1);
    expect(verified(withWitnesses(raw, [[own, witnesses[0][1]], witnesses[1]]))).toBe(true);
  });

  it('refuses a DER-shaped junk signature with the right public key', () => {
    const { raw, witnesses } = signed();
    const junk = [
      Buffer.concat([der(BigInt(1), BigInt(1)), Buffer.from([SIGHASH_ALL])]),
      Buffer.alloc(73, 0x30),
      Buffer.from([SIGHASH_ALL]),
    ];
    for (const signature of junk) {
      expect(verified(withWitnesses(raw, [[signature, witnesses[0][1]], witnesses[1]]))).toBe(false);
    }
  });

  it('refuses a signature by another key', () => {
    const { raw, witnesses } = signed();
    const foreign = signInput(raw, 0, 3);
    expect(verified(withWitnesses(raw, [[foreign, witnesses[0][1]], witnesses[1]]))).toBe(false);
    // The valid signature of the other input, under this input's key.
    expect(verified(withWitnesses(raw, [[witnesses[1][0], witnesses[0][1]], witnesses[1]]))).toBe(false);
  });

  it('refuses every sighash type but SIGHASH_ALL', () => {
    const { raw, witnesses } = signed();
    // Valid signatures over the digest of another sighash type.
    for (const sighash of [
      btc.SigHash.NONE,
      btc.SigHash.SINGLE,
      btc.SigHash.ALL_ANYONECANPAY,
      btc.SigHash.NONE_ANYONECANPAY,
      btc.SigHash.SINGLE_ANYONECANPAY,
    ]) {
      const other = signedRaw(sighash);
      const signature = parseRawTransaction(other).inputs[0].witness[0];
      expect(signature[signature.length - 1]).toBe(sighash);
      expect(isSignedP2wpkh(parseRawTransaction(other), prevoutScripts)).toBe(true);
      expect(verified(other)).toBe(false);
    }
    // The SIGHASH_ALL signature with another type byte.
    for (const sighash of [0x00, 0x02, 0x03, 0x41, 0x81]) {
      const retyped = Buffer.from(witnesses[0][0]);
      retyped[retyped.length - 1] = sighash;
      expect(verified(withWitnesses(raw, [[retyped, witnesses[0][1]], witnesses[1]]))).toBe(false);
    }
  });

  it('refuses a high s and a DER encoding that is not strict', () => {
    const { raw, witnesses } = signed();
    const high = signInput(raw, 0, 1, SIGHASH_ALL, true);
    expect(verified(withWitnesses(raw, [[high, witnesses[0][1]], witnesses[1]]))).toBe(false);
    const signature = witnesses[0][0];
    const lengthR = signature[3];
    // r with an extra leading zero byte: the same number, not the minimal encoding.
    const padded = Buffer.concat([
      Buffer.from([0x30, signature[1] + 1, 0x02, lengthR + 1, 0x00]),
      signature.subarray(4),
    ]);
    expect(verified(withWitnesses(raw, [[padded, witnesses[0][1]], witnesses[1]]))).toBe(false);
  });

  it('refuses a signature over another amount or a missing previous output', () => {
    const { raw } = signed();
    const [first, second] = [...prevouts];
    expect(verified(raw, new Map([first, [second[0], { ...second[1], value: second[1].value + 1 }]]))).toBe(false);
    expect(verified(raw, new Map([first]))).toBe(false);
  });

  it('refuses a public key that is no point of the curve and a witness that is not two items', () => {
    const { raw, witnesses } = signed();
    const offCurve = Array.from({ length: 20 }, (_, x) =>
      Buffer.concat([Buffer.from([0x02]), Buffer.alloc(31), Buffer.from([x])]),
    ).filter((key) => {
      try {
        createPublicKey({ key: Buffer.concat([SECP256K1_SPKI_PREFIX, key]), format: 'der', type: 'spki' });
        return false;
      } catch {
        return true;
      }
    });
    expect(offCurve.length).toBeGreaterThan(0);
    expect(verified(withWitnesses(raw, [[witnesses[0][0], offCurve[0]], witnesses[1]]))).toBe(false);
    expect(verified(withWitnesses(raw, [[witnesses[0][0]], witnesses[1]]))).toBe(false);
  });

  it('reads only the strict low-s DER encoding', () => {
    const r = Buffer.from([0x01]);
    const s = Buffer.from([0x02]);
    const encode = (rBytes: Buffer, sBytes: Buffer) =>
      Buffer.concat([
        Buffer.from([0x30, rBytes.length + sBytes.length + 4, 0x02, rBytes.length]),
        rBytes,
        Buffer.from([0x02, sBytes.length]),
        sBytes,
      ]);
    const valid = encode(r, s);
    expect(strictLowSSignature(valid)?.toString('hex')).toBe(`${'0'.repeat(63)}1${'0'.repeat(63)}2`);
    const changed = (index: number, value: number) => {
      const copy = Buffer.from(valid);
      copy[index] = value;
      return copy;
    };
    const order = Buffer.from(SECP256K1_N.toString(16), 'hex');
    const halfPlusOne = Buffer.from((SECP256K1_N / BigInt(2) + BigInt(1)).toString(16), 'hex');
    const refused = [
      Buffer.alloc(7, 0x30),
      Buffer.concat([valid, Buffer.alloc(65)]),
      changed(0, 0x31),
      changed(1, 0x07),
      changed(2, 0x03),
      encode(Buffer.alloc(0), Buffer.alloc(4, 1)),
      changed(3, 0x04),
      changed(5, 0x03),
      encode(Buffer.alloc(4, 1), Buffer.alloc(0)),
      changed(6, 0x02),
      encode(Buffer.from([0x81]), s),
      encode(r, Buffer.from([0x81])),
      encode(Buffer.from([0x00, 0x01]), s),
      encode(r, Buffer.from([0x00, 0x02])),
      encode(Buffer.from([0x00]), s),
      encode(r, Buffer.from([0x00])),
      encode(Buffer.concat([Buffer.from([0x00]), order]), s),
      encode(r, Buffer.concat([Buffer.from([0x00]), halfPlusOne])),
    ];
    for (const der of refused) {
      expect(strictLowSSignature(der)).toBeUndefined();
    }
    // The largest r and s that are allowed; s at half the order is low.
    const half = Buffer.from((SECP256K1_N / BigInt(2)).toString(16), 'hex');
    const largestR = Buffer.from((SECP256K1_N - BigInt(1)).toString(16), 'hex');
    expect(strictLowSSignature(encode(Buffer.concat([Buffer.from([0x00]), largestR]), half))).toBeDefined();
  });
});

describe('PSBT extraction', () => {
  it('finalizes a signed PSBT', () => {
    const unsigned = buildUnsignedPayment(inputs, outputs, RBF_SEQUENCE);
    const signed = signAll(unsigned.psbt, false);
    const raw = extractFromPsbt(Buffer.from(signed.toPSBT()).toString('base64'));
    expect(parseRawTransaction(raw).txid).toBe(unsigned.txid);
  });

  it('refuses an unsigned PSBT', () => {
    const unsigned = buildUnsignedPayment(inputs, outputs, RBF_SEQUENCE);
    expect(walletCode(() => extractFromPsbt(unsigned.psbt))).toEqual({ status: 400, code: 'TransactionNotSigned' });
  });

  it('refuses a PSBT that does not decode', () => {
    expect(walletCode(() => extractFromPsbt('cHNidP8='))).toEqual({ status: 400, code: 'TransactionInvalid' });
    expect(walletCode(() => extractFromPsbt('not base64!'))).toEqual({ status: 400, code: 'TransactionInvalid' });
  });
});
