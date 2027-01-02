import * as btc from '@scure/btc-signer';
import { HttpException } from '@nestjs/common';
import { MAX_PSBT_BASE64_LENGTH, parseRawTransaction } from '../../src/bitcoin/raw-transaction';
import { RBF_SEQUENCE } from '../../src/bitcoin/psbt-builder';
import { estimateVsize } from '../../src/bitcoin/coin-selection';
import {
  P2WSH_MULTISIG_SPEND,
  buildUnsignedMultisigPayment,
  combineMultisigPsbts,
  decodePsbt,
  finalizeMultisigPayment,
  p2wshSighashPreimage,
  verifiesMultisigSignature,
  witnessScriptKeys,
} from '../../src/bitcoin/ultra/ultra-psbt';
import { readPsbt, writePsbt } from '../../src/bitcoin/ultra/psbt-maps';
import { cosign, cosigners, previousTransactionTo, ultraAddress } from '../ultra.fixtures';

const [a, b, c] = cosigners();
const psbtTxid = (tx: btc.Transaction) => parseRawTransaction(Buffer.from(tx.unsignedTx)).txid;
const stranger = cosigners(false, [9])[0];

/** An unsigned payment of two inputs (receive 0 and 1) to a destination, with change on change address 0. */
function payment(sequence = RBF_SEQUENCE) {
  const inputs = [0, 1].map((index) => {
    const derived = ultraAddress(0, index);
    const previous = previousTransactionTo(derived.script, 50_000 + index, 10 + index, index);
    return {
      txid: previous.txid,
      vout: index,
      value: 50_000 + index,
      script: derived.script,
      previousTransaction: Buffer.from(previous.hex, 'hex'),
      witnessScript: derived.witnessScript,
      derivations: derived.derivations,
    };
  });
  const change = ultraAddress(1, 0);
  const destination = btc.OutScript.encode({ type: 'wpkh', hash: new Uint8Array(20).fill(7) });
  return buildUnsignedMultisigPayment(
    inputs,
    [
      { value: 60_000, script: destination },
      { value: 39_000, script: change.script, witnessScript: change.witnessScript, derivations: change.derivations },
    ],
    sequence,
  );
}

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return ((error as HttpException).getResponse() as { code: string }).code;
  }
  return undefined;
}

describe('DFX Ultra PSBT', () => {
  it('carries witnessUtxo, nonWitnessUtxo, witnessScript and three derivations on every input and on the change', () => {
    const unsigned = payment();
    const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.psbt, 'base64')));
    expect(psbtTxid(tx)).toBe(unsigned.txid);
    for (let index = 0; index < tx.inputsLength; index++) {
      const input = tx.getInput(index);
      expect(input.witnessUtxo?.amount).toBe(BigInt(50_000 + index));
      expect(input.nonWitnessUtxo).toBeDefined();
      expect(Buffer.from(input.witnessScript as Uint8Array)).toEqual(ultraAddress(0, index).witnessScript);
      expect(input.bip32Derivation).toHaveLength(3);
      expect(input.sequence).toBe(RBF_SEQUENCE);
      const fingerprints = (input.bip32Derivation ?? []).map(([, origin]) => origin.fingerprint).sort();
      expect(fingerprints).toEqual([a, b, c].map((key) => parseInt(key.fingerprint, 16)).sort());
      for (const [, origin] of input.bip32Derivation ?? []) {
        expect(origin.path.slice(-2)).toEqual([0, index]);
      }
    }
    expect(tx.getOutput(0).bip32Derivation).toBeUndefined();
    expect(tx.getOutput(1).bip32Derivation).toHaveLength(3);
    expect(Buffer.from(tx.getOutput(1).witnessScript as Uint8Array)).toEqual(ultraAddress(1, 0).witnessScript);
    for (const [, origin] of tx.getOutput(1).bip32Derivation ?? []) {
      expect(origin.path.slice(-2)).toEqual([1, 0]);
    }
    // The stored PSBT has no previous transactions.
    const stored = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.storedPsbt, 'base64')));
    expect(stored.getInput(0).nonWitnessUtxo).toBeUndefined();
    expect(psbtTxid(stored)).toBe(unsigned.txid);
  });

  it('combines two devices, verifies every signature and finalizes in the order of the witness script', () => {
    const unsigned = payment();
    const first = combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [cosign(unsigned.psbt, c)]);
    expect(first).toMatchObject({ signatures: [1, 1], complete: false });
    // The second device signs the PSBT the first one returned; the same signature twice counts once.
    const both = cosign(cosign(unsigned.psbt, c), a);
    const combined = combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [both, cosign(unsigned.psbt, c)]);
    expect(combined.signatures).toEqual([2, 2]);
    expect(combined.complete).toBe(true);
    const merged = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(combined.psbt, 'base64')));
    expect(merged.getInput(0).partialSig).toHaveLength(2);

    const raw = finalizeMultisigPayment(unsigned.storedPsbt, combined);
    const tx = parseRawTransaction(raw);
    expect(tx.txid).toBe(unsigned.txid);
    for (let index = 0; index < tx.inputs.length; index++) {
      const [empty, first, second, script] = tx.inputs[index].witness;
      expect(empty).toHaveLength(0);
      const witnessScript = ultraAddress(0, index).witnessScript;
      expect(script.equals(witnessScript)).toBe(true);
      const keys = witnessScriptKeys(witnessScript);
      const value = BigInt(50_000 + index);
      const signer = (signature: Buffer) =>
        keys.findIndex((key) => verifiesMultisigSignature(tx, index, witnessScript, value, key, signature));
      // CHECKMULTISIG needs the signatures in the order of their keys in the script.
      expect(signer(first)).toBeGreaterThanOrEqual(0);
      expect(signer(first)).toBeLessThan(signer(second));
    }
    // The estimate of the coin selection never undershoots the real size.
    const weight = raw.length - tx.withoutWitness.length + tx.withoutWitness.length * 4;
    expect(estimateVsize(2, [22, 34], P2WSH_MULTISIG_SPEND)).toBeGreaterThanOrEqual(Math.ceil(weight / 4));
  });

  it('answers the combined PSBT without previous transactions, so devices can be combined one at a time', () => {
    const unsigned = payment();
    const byC = cosign(unsigned.psbt, c);
    const first = combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [byC]);
    const answered = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(first.psbt, 'base64')));
    for (let index = 0; index < answered.inputsLength; index++) {
      expect(answered.getInput(index).nonWitnessUtxo).toBeUndefined();
    }
    expect(first.psbt.length).toBeLessThan(byC.length);
    // The answer of the first combine and the second device's PSBT complete the payment in a second combine.
    const second = combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [first.psbt, cosign(unsigned.psbt, a)]);
    expect(second).toMatchObject({ signatures: [2, 2], complete: true });
  });

  it('takes the signatures of an input a device finalized', () => {
    const unsigned = payment();
    const signed = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(cosign(cosign(unsigned.psbt, b), c), 'base64')));
    signed.finalize();
    const combined = combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [
      Buffer.from(signed.toPSBT()).toString('base64'),
    ]);
    expect(combined).toMatchObject({ signatures: [2, 2], complete: true });
  });

  it('refuses a PSBT of another transaction, a foreign key and a broken signature', () => {
    const unsigned = payment();
    const other = payment(0xffffffff);
    expect(code(() => combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [cosign(other.psbt, a)]))).toBe(
      'TransactionMismatch',
    );
    const signedByA = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(cosign(unsigned.psbt, a), 'base64')));
    const [[keyA, signatureA]] = signedByA.getInput(0).partialSig ?? [];
    const keyB = (signedByA.getInput(0).bip32Derivation ?? []).find(
      ([key]) => Buffer.compare(Buffer.from(key), Buffer.from(keyA)) !== 0,
    )?.[0] as Uint8Array;
    // A key that is not in the witness script.
    const foreign = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.psbt, 'base64')));
    const strangerKey = stranger.account.deriveChild(0).deriveChild(0).publicKey as Uint8Array;
    foreign.updateInput(0, { partialSig: [[strangerKey, signatureA]] }, true);
    expect(
      code(() =>
        combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [Buffer.from(foreign.toPSBT()).toString('base64')]),
      ),
    ).toBe('SignatureInvalid');
    // The signature of A under the key of B.
    const swapped = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.psbt, 'base64')));
    swapped.updateInput(0, { partialSig: [[keyB, signatureA]] }, true);
    expect(
      code(() =>
        combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [Buffer.from(swapped.toPSBT()).toString('base64')]),
      ),
    ).toBe('SignatureInvalid');
    // Another sighash type than ALL.
    const anyone = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.psbt, 'base64')));
    anyone.updateInput(
      0,
      { partialSig: [[keyA, Uint8Array.from([...signatureA.subarray(0, signatureA.length - 1), 0x81])]] },
      true,
    );
    expect(
      code(() =>
        combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [Buffer.from(anyone.toPSBT()).toString('base64')]),
      ),
    ).toBe('SignatureInvalid');
    // A signature that is not strict DER.
    const broken = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.psbt, 'base64')));
    broken.updateInput(0, { partialSig: [[keyA, Uint8Array.from([0x30, 0x01, 0x01])]] }, true);
    expect(
      code(() =>
        combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [Buffer.from(broken.toPSBT()).toString('base64')]),
      ),
    ).toBe('SignatureInvalid');
    // A finalized input whose signature verifies under no key of the script.
    const strangerFinal = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.psbt, 'base64')));
    strangerFinal.updateInput(
      0,
      {
        finalScriptWitness: [
          new Uint8Array(0),
          signatureA.subarray(0, signatureA.length - 2),
          ultraAddress(0, 0).witnessScript,
        ],
      },
      true,
    );
    expect(
      code(() =>
        combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [
          Buffer.from(strangerFinal.toPSBT()).toString('base64'),
        ]),
      ),
    ).toBe('SignatureInvalid');
  });

  it('takes a final witness only in its exact shape, and at most three distinct signatures per input', () => {
    const unsigned = payment();
    const signed = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(cosign(cosign(unsigned.psbt, a), b), 'base64')));
    const [[, first], [, second]] = signed.getInput(0).partialSig ?? [];
    const script = ultraAddress(0, 0).witnessScript;
    const otherScript = ultraAddress(0, 1).witnessScript;
    const withWitness = (witness: Uint8Array[]) => {
      const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.psbt, 'base64')));
      tx.updateInput(0, { finalScriptWitness: witness }, true);
      return Buffer.from(tx.toPSBT()).toString('base64');
    };
    const empty = new Uint8Array(0);
    for (const witness of [
      [empty, first, second, otherScript], // another witness script
      [empty, first, second, second, script], // three signatures
      [empty, script], // no signature
      [new Uint8Array([1]), first, script], // no empty first item
      [empty, first, Uint8Array.from([...script, 0x00])], // a longer script
    ]) {
      expect(code(() => combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [withWitness(witness)]))).toBe(
        'TransactionInvalid',
      );
    }
    // One signature in the exact shape counts.
    expect(
      combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [withWitness([empty, first, script])]),
    ).toMatchObject({ signatures: [1, 0] });
    // More than three distinct signatures offered for one input: refused before any is verified.
    const crowded = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.psbt, 'base64')));
    const keys = witnessScriptKeys(script);
    crowded.updateInput(
      0,
      {
        partialSig: [
          [keys[0], first],
          [keys[1], second],
          [keys[2], first],
          [stranger.account.deriveChild(0).deriveChild(0).publicKey as Uint8Array, second],
        ],
      },
      true,
    );
    expect(
      code(() =>
        combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [Buffer.from(crowded.toPSBT()).toString('base64')]),
      ),
    ).toBe('TransactionInvalid');
  });

  // Two signatures spend an input: a request verifies no more, however many PSBTs it brings.
  it('looks at no signature of an input that has its two', () => {
    const unsigned = payment();
    const complete = cosign(cosign(unsigned.psbt, a), b);
    const third = readPsbt(Buffer.from(cosign(unsigned.psbt, c), 'base64'));
    const expected = combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [complete]);
    const partial = third.inputs[0].find((entry) => entry.type === 0x02);
    for (const signature of [partial?.value, Buffer.from([0x30, 0x01, 0x01])]) {
      Object.assign(partial as object, { value: signature });
      const more = writePsbt(third).toString('base64');
      expect(combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [complete, more])).toEqual(expected);
    }
    expect(expected).toMatchObject({ signatures: [2, 2], complete: true });
  });

  it('takes no signature without a sighash byte', () => {
    const unsigned = payment();
    const tx = parseRawTransaction(
      Buffer.from(btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.storedPsbt, 'base64'))).unsignedTx),
    );
    const script = ultraAddress(0, 0).witnessScript;
    const [key] = witnessScriptKeys(script);
    expect(verifiesMultisigSignature(tx, 0, script, 50_000n, key, Uint8Array.from([1]))).toBe(false);
  });

  it('refuses a final witness that is no witness', () => {
    const unsigned = payment();
    const maps = readPsbt(Buffer.from(unsigned.storedPsbt, 'base64'));
    maps.inputs[0].push({ type: 0x08, keyData: Buffer.alloc(0), value: Buffer.from([2, 0]) });
    const broken = writePsbt(maps).toString('base64');
    expect(code(() => combineMultisigPsbts(unsigned.storedPsbt, unsigned.txid, [broken]))).toBe('TransactionInvalid');
  });

  it.each([
    ['no string', 42],
    ['no base64', 'not base64!'],
    ['too long', 'A'.repeat(MAX_PSBT_BASE64_LENGTH + 4)],
    ['no PSBT', Buffer.from('not a psbt').toString('base64')],
  ])('refuses a PSBT that is %s', (_name, psbt) => {
    expect(code(() => decodePsbt(psbt))).toBe('TransactionInvalid');
  });

  it('answers no keys for a witness script that is no multisig', () => {
    expect(witnessScriptKeys(btc.OutScript.encode({ type: 'wpkh', hash: new Uint8Array(20) }))).toEqual([]);
  });

  it('builds the BIP-143 preimage with the witness script as script code', () => {
    const unsigned = payment();
    const tx = parseRawTransaction(
      Buffer.from(btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(unsigned.storedPsbt, 'base64'))).unsignedTx),
    );
    const script = ultraAddress(0, 0).witnessScript;
    const preimage = p2wshSighashPreimage(tx, 0, script, 50_000n);
    // version | hashPrevouts | hashSequence | outpoint | script code | value | sequence | hashOutputs | locktime | type
    expect(preimage.length).toBe(4 + 32 + 32 + 36 + 1 + script.length + 8 + 4 + 32 + 4 + 4);
    expect(preimage.subarray(104, 105)[0]).toBe(script.length);
  });
});
