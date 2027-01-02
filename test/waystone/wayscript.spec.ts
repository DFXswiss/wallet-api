import { schnorr } from '@noble/curves/secp256k1';
import { Bytes, buildTree, fromHex, leafHash, sha256, taggedHash, toHex } from '../../src/waystone/p2mr';
import { Prevout, Transaction, parseTransaction, serializeTransaction } from '../../src/waystone/p2mr-transaction';
import { verifyP2mrInput } from '../../src/waystone/p2mr-verify';
import {
  HASH_TYPES,
  checksigPublicKey,
  checksigScript,
  isDefinedKeyType,
  isUsablePublicKey,
  publicKeyBytes,
  pushData,
  signatureMessage,
  verifySignatureBody,
} from '../../src/waystone/wayscript';
import { WaystoneRegtestService } from '../../src/waystone/waystone-regtest.service';
import { p521PublicKey, signP521 } from './p521-signer';
import * as file from './vectors/wayscript.json';

// Spends written from the text of the two drafts by a program of its own, with the reference implementations of the
// signature schemes (vectors/README.md): the Wayscript draft publishes no vectors.
type Spend = {
  name: string;
  tx: Transaction;
  prevouts: Prevout[];
  inputIndex: number;
  annexes: (Bytes | undefined)[];
  witness: Bytes[];
  hashType: number;
  publicKey: Bytes;
  given: (typeof file.spends)[number];
};
const spends: Spend[] = file.spends.map((given) => ({
  name: given.name,
  tx: parseTransaction(fromHex(given.unsignedTx)),
  prevouts: given.prevouts.map((prevout) => ({
    amountSats: BigInt(prevout.amountSats),
    scriptPubKey: fromHex(prevout.scriptPubKey),
  })),
  inputIndex: given.inputIndex,
  annexes: given.annexes.map((annex) => (annex === null ? undefined : fromHex(annex))),
  witness: given.witness.map(fromHex),
  hashType: parseInt(given.witness[0].slice(-2), 16),
  publicKey: checksigPublicKey(fromHex(given.witness[1])) as Bytes,
  given,
}));

const check = (spend: Spend) =>
  verifyP2mrInput(spend.tx, spend.inputIndex, spend.prevouts, spend.witness, spend.annexes);

/** The spend with another transaction, previous outputs, witness or annexes. */
const changed = (spend: Spend, change: Partial<Spend>) => check({ ...spend, ...change });

/** A copy of bytes with one bit flipped. */
function flipped(bytes: Bytes, offset: number): Bytes {
  const copy = Uint8Array.from(bytes);
  copy[offset] ^= 1;
  return copy;
}

describe('the signature message of Wayscript', () => {
  it('has spends of every hash type and every combination of schemes', () => {
    expect([...new Set(spends.map((spend) => spend.hashType))].sort()).toEqual([...HASH_TYPES].sort());
    expect([...new Set(spends.map((spend) => spend.publicKey[0]))].sort((a, b) => a - b)).toEqual([
      0x01, 0x02, 0x03, 0x40, 0x41, 0x42, 0x43,
    ]);
  });

  it.each(spends.map((spend) => [spend.name, spend]))(
    '%s: the message, its hash and a valid witness',
    (_name, spend) => {
      const [, script, control] = spend.witness;
      const annex = spend.witness[3];
      const message = signatureMessage(
        {
          tx: spend.tx,
          inputIndex: spend.inputIndex,
          prevouts: spend.prevouts,
          annexes: spend.annexes.map((entry, index) => (index === spend.inputIndex ? annex : entry)),
          tapleafHash: leafHash(script, 0xc2),
          merklePath: control.slice(1),
          publicKey: spend.publicKey,
        },
        spend.hashType,
      );
      expect(message && toHex(message.message)).toBe(spend.given.message);
      expect(message && toHex(message.hash)).toBe(spend.given.sigHash);
      expect(check(spend)).toEqual({ valid: true, leafVersion: 0xc2, merkleRoot: expect.any(String) });
      // The same through the request check of POST verify.
      const { unsignedTx, prevouts, inputIndex, annexes, witness } = spend.given;
      expect(new WaystoneRegtestService().verify({ unsignedTx, prevouts, inputIndex, annexes, witness })).toEqual(
        check(spend),
      );
    },
  );

  // What each hash type commits to: the valid spend with one thing changed, still valid only where it is left out.
  const byHashType = (hashType: number) => spends.find((spend) => spend.hashType === hashType) as Spend;
  it.each(HASH_TYPES.map((hashType) => [hashType.toString(16), byHashType(hashType)]))(
    'commits with the hash type %s to exactly what the draft names',
    (_name, spend) => {
      const { tx, prevouts, annexes, hashType, inputIndex } = spend;
      const all = (hashType & 3) === 1;
      const single = (hashType & 3) === 3;
      const everyInput = (hashType & 0x80) === 0;
      const inputs = (index: number, change: object) =>
        tx.inputs.map((input, at) => (at === index ? { ...input, ...change } : input));
      const outputs = (index: number) =>
        tx.outputs.map((output, at) => (at === index ? { ...output, amount: output.amount - 1n } : output));
      const prevout = (index: number, change: Partial<Prevout>) =>
        prevouts.map((entry, at) => (at === index ? { ...entry, ...change } : entry));
      const other = inputIndex + 1;
      expect({
        version: changed(spend, { tx: { ...tx, version: 1 } }).valid,
        lockTime: changed(spend, { tx: { ...tx, lockTime: 102 } }).valid,
        ownOutpoint: changed(spend, { tx: { ...tx, inputs: inputs(inputIndex, { vout: 7 }) } }).valid,
        ownSequence: changed(spend, { tx: { ...tx, inputs: inputs(inputIndex, { sequence: 1 }) } }).valid,
        ownAmount: changed(spend, { prevouts: prevout(inputIndex, { amountSats: 1n }) }).valid,
        otherOutpoint: changed(spend, { tx: { ...tx, inputs: inputs(other, { vout: 7 }) } }).valid,
        otherSequence: changed(spend, { tx: { ...tx, inputs: inputs(other, { sequence: 1 }) } }).valid,
        otherAmount: changed(spend, { prevouts: prevout(other, { amountSats: 1n }) }).valid,
        otherScript: changed(spend, { prevouts: prevout(0, { scriptPubKey: fromHex('51') }) }).valid,
        otherAnnex: changed(spend, { annexes: annexes.map((_, at) => (at === other ? fromHex('5001') : undefined)) })
          .valid,
        outputOfTheInput: changed(spend, { tx: { ...tx, outputs: outputs(inputIndex) } }).valid,
        otherOutput: changed(spend, { tx: { ...tx, outputs: outputs(0) } }).valid,
      }).toEqual({
        version: false,
        lockTime: false,
        ownOutpoint: false,
        ownSequence: false,
        ownAmount: false,
        otherOutpoint: !everyInput,
        otherSequence: !everyInput,
        otherAmount: !everyInput,
        otherScript: !everyInput,
        otherAnnex: !everyInput,
        outputOfTheInput: !all && !single,
        otherOutput: !all,
      });
    },
  );

  it('commits to the annex of the input itself with every hash type', () => {
    for (const spend of spends) {
      const [signature, script, control, annex] = spend.witness;
      const another = annex ? [signature, script, control] : [signature, script, control, fromHex('50')];
      expect([spend.name, changed(spend, { witness: another })]).toEqual([
        spend.name,
        expect.objectContaining({ valid: false, error: 'invalid-signature' }),
      ]);
    }
  });

  it('has no message for SIGHASH_SINGLE without an output of the index of the input', () => {
    const spend = byHashType(0x83);
    expect(changed(spend, { tx: { ...spend.tx, outputs: spend.tx.outputs.slice(0, 1) } })).toMatchObject({
      valid: false,
      error: 'invalid-hash-type',
    });
  });

  it('commits to the position of the last executed code separator, none by default', () => {
    const [spend] = spends;
    const context = {
      tx: spend.tx,
      inputIndex: spend.inputIndex,
      prevouts: spend.prevouts,
      annexes: spend.annexes,
      tapleafHash: new Uint8Array(32),
      merklePath: new Uint8Array(0),
      publicKey: spend.publicKey,
    };
    const end = (position?: number) =>
      toHex(signatureMessage({ ...context, codeSeparatorPosition: position }, 1)!.message).slice(-8);
    expect([end(), end(0xffffffff), end(1)]).toEqual(['ffffffff', 'ffffffff', '01000000']);
  });
});

describe('the signature of a hybrid key', () => {
  const secret1 = sha256(new TextEncoder().encode('dfx.swiss/waystone-regtest/hybrid/1'));
  const secret2 = fromHex(`10${'00'.repeat(33)}${toHex(sha256(new TextEncoder().encode('hybrid/2')))}`);
  const aux = new Uint8Array(32);
  const key1 = schnorr.getPublicKey(secret1);
  const key2 = p521PublicKey(secret2);
  const publicKey = Uint8Array.from([0x03, ...key1, ...key2]);
  const message = sha256(new TextEncoder().encode('message'));
  const first = schnorr.sign(message, secret1, aux);
  const combined = taggedHash('TapCombine', message, first);
  const second = signP521(combined, secret2, aux);

  it('is every component over the hash of the message and the signature before it', () => {
    expect(verifySignatureBody(Uint8Array.from([...first, ...second]), message, publicKey)).toBe(true);
    // The second one over the message itself, or over the first signature alone, is none.
    const unbound = signP521(message, secret2, aux);
    expect(verifySignatureBody(Uint8Array.from([...first, ...unbound]), message, publicKey)).toBe(false);
    // Another valid signature of the first key invalidates the second.
    const again = schnorr.sign(message, secret1, new Uint8Array(32).fill(1));
    expect(verifySignatureBody(Uint8Array.from([...again, ...second]), message, publicKey)).toBe(false);
  });

  it('needs every component, in the order of the key, with nothing left over', () => {
    for (const body of [
      first,
      second,
      Uint8Array.from([...second, ...first]),
      Uint8Array.from([...first, ...second, 0]),
      Uint8Array.from([...first, ...second.slice(0, -1)]),
      Uint8Array.from([...flipped(first, 5), ...second]),
      Uint8Array.from([...first, ...flipped(second, 5)]),
      new Uint8Array(0),
    ]) {
      expect(verifySignatureBody(body, message, publicKey)).toBe(false);
    }
  });

  it('takes no component of the wallet key out: each of the three alone decides', () => {
    const spend = spends[13];
    expect(spend.publicKey[0]).toBe(0x43);
    const [signature, ...rest] = spend.witness;
    for (const offset of [10, 64 + 10, 64 + 131 + 1000]) {
      expect(changed(spend, { witness: [flipped(signature, offset), ...rest] })).toMatchObject({
        valid: false,
        error: 'invalid-signature',
      });
    }
  });
});

describe('the public keys of Wayscript', () => {
  it('knows the key types of the three bits and their sizes', () => {
    const defined = Array.from({ length: 256 }, (_, keyType) => keyType).filter(isDefinedKeyType);
    expect(defined).toEqual([0x01, 0x02, 0x03, 0x40, 0x41, 0x42, 0x43]);
    expect(defined.map(publicKeyBytes)).toEqual([33, 67, 99, 49, 81, 115, 147]);
  });

  it('uses a key of a defined type and its size whose components are all usable', () => {
    for (const { publicKey } of spends) {
      expect(isUsablePublicKey(publicKey)).toBe(true);
      expect(isUsablePublicKey(publicKey.slice(0, -1))).toBe(false);
      expect(isUsablePublicKey(Uint8Array.from([...publicKey, 0]))).toBe(false);
    }
    const [k1] = spends;
    expect(isUsablePublicKey(new Uint8Array(0))).toBe(false);
    expect(isUsablePublicKey(Uint8Array.from([0x05, ...k1.publicKey.slice(1)]))).toBe(false);
    expect(isUsablePublicKey(fromHex(`01${'ff'.repeat(32)}`))).toBe(false);
    expect(isUsablePublicKey(fromHex(`02${'ff'.repeat(66)}`))).toBe(false);
    // The stateless component disabled: `sl_root` of zero bytes.
    expect(isUsablePublicKey(fromHex(`40${'11'.repeat(16)}${'00'.repeat(16)}${'11'.repeat(16)}`))).toBe(false);
  });

  it('writes and reads the one leaf script, with the shortest push only', () => {
    expect(toHex(pushData(new Uint8Array(75))).slice(0, 2)).toBe('4b');
    expect(toHex(pushData(new Uint8Array(76))).slice(0, 4)).toBe('4c4c');
    for (const { publicKey } of spends) {
      expect(checksigPublicKey(checksigScript(publicKey))).toEqual(publicKey);
    }
    const key = toHex(spends[0].publicKey);
    for (const other of ['', 'ac', '00ac', `4c21${key}ac`, `21${key}ad`, `21${key}`, `21${key}acac`, `22${key}ac`]) {
      expect([other, checksigPublicKey(fromHex(other))]).toEqual([other, undefined]);
    }
  });
});

describe('the leaves the check runs', () => {
  const [spend] = spends;
  /** The spend of an output whose only leaf is `script`, with `stack` before it. */
  const through = (script: string, stack: Bytes[], leafVersion = 0xc2) => {
    const tree = buildTree({ script: fromHex(script), leafVersion });
    const scriptPubKey = fromHex(`5220${toHex(tree.merkleRoot)}`);
    const prevouts = spend.prevouts.map((entry, at) => (at === spend.inputIndex ? { ...entry, scriptPubKey } : entry));
    return changed(spend, { prevouts, witness: [...stack, fromHex(script), tree.leaves[0].controlBlock] });
  };
  const signature = spend.witness[0];
  const key = toHex(spend.publicKey);

  it.each([
    ['BIP-360 leaf version 0xc0', `21${key}ac`, 0xc0, 'unsupported-leaf-version'],
    ['the parity bit set', `21${key}ac`, 0xc3, 'unsupported-leaf-version'],
    ['OP_TRUE', '51', 0xc2, 'unsupported-script'],
    ['an undefined key type', `2184${key.slice(2)}ac`, 0xc2, 'unsupported-key-type'],
    ['an x-only key without its key type byte', `20${'00'.repeat(32)}ac`, 0xc2, 'unsupported-key-type'],
    ['a key of the wrong size', `2201${'11'.repeat(33)}ac`, 0xc2, 'invalid-public-key-size'],
  ])('refuses %s', (_case, script, leafVersion, error) => {
    expect(through(script, [signature], leafVersion)).toMatchObject({ valid: false, error, leafVersion });
  });

  it('refuses the hash types the draft does not define, 0x00 among them', () => {
    for (let hashType = 0; hashType < 256; hashType++) {
      if (!HASH_TYPES.includes(hashType)) {
        const other = Uint8Array.from([...signature.slice(0, -1), hashType]);
        expect(through(`21${key}ac`, [other])).toMatchObject({ valid: false, error: 'invalid-hash-type' });
      }
    }
  });

  it('judges the payments of the live path input by input', () => {
    for (const payment of [file.walletPayment, file.largestPayment]) {
      const { witnesses, ...tx } = parseTransaction(fromHex(payment.signedTx));
      expect(toHex(serializeTransaction(tx))).toBe(payment.unsignedTx);
      const prevouts = payment.utxos.map((utxo) => ({
        amountSats: BigInt(utxo.amountSats),
        scriptPubKey: fromHex(payment.scriptPubKey),
      }));
      expect(witnesses).toHaveLength(prevouts.length);
      (witnesses as Bytes[][]).forEach((witness, index) => {
        expect(verifyP2mrInput(tx, index, prevouts, witness).valid).toBe(true);
        // The signature of one input is none of another.
        expect(verifyP2mrInput(tx, (index + 1) % prevouts.length, prevouts, witness).valid).toBe(false);
      });
    }
  });
});
