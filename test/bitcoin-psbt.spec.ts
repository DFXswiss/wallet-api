import * as btc from '@scure/btc-signer';
import { REGTEST_PARAMS, decodeWalletAddress, BITCOIN_NETWORKS } from '../src/bitcoin/bitcoin-network';
import {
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
  hasValidP2wpkhSignatures,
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
    const offCurve = Array.from({ length: 20 }, (_, x) => Buffer.concat([Buffer.from([0x02]), Buffer.alloc(31), Buffer.from([x])]))
      .filter((key) => {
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
