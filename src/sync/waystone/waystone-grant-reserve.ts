import { inspect } from 'node:util';
import { secp256k1 } from '@noble/curves/secp256k1';
import * as btc from '@scure/btc-signer';
import { REGTEST_PARAMS } from '../../bitcoin/bitcoin-network';

/**
 * The operator reserve of the welcome grant of the shared Waystone test network (README.md, "Welcome grant";
 * docs/sync-service.md, "Welcome grant"). Only the sync service holds it; wallet-api never reads the variable.
 *
 * `WAYSTONE_GRANT_RESERVE_KEY` is a dedicated secp256k1 scalar, 64 lower-case hex digits, delivered to the sync process
 * by the device's secret process (as `SYNC_DFX_CREDENTIAL_KEY` is). No seed and no derivation: its compressed public
 * key gives the native P2WPKH address of the regtest chain (`bcrt1q...`, script `0014 <hash160>`). Every operation on
 * it goes through `@scure/btc-signer` and `@noble/curves`; nothing here is cryptography of its own.
 */
export const GRANT_RESERVE_KEY_VARIABLE = 'WAYSTONE_GRANT_RESERVE_KEY';

/** The amount of every grant, in sats. */
export const GRANT_AMOUNT_SATS = 10_000;
/** The fee of every grant transaction, in sats. */
export const GRANT_FEE_SATS = 1_000;
/** Change below this goes to the fee instead (Bitcoin Core's dust bound of a P2WPKH output is 294; kept above it). */
export const GRANT_MIN_CHANGE_SATS = 546;
/** The most reserve outputs one grant spends. */
export const GRANT_MAX_INPUTS = 8;

const KEY_HEX = /^[0-9a-f]{64}$/;

/** A reserve output the grant may spend. */
export type ReserveOutput = { txid: string; vout: number; amountSats: number };

/** A signed grant transaction; `changeSats` is the change of all its outputs to the reserve together. */
export type SignedGrant = { txid: string; hex: string; feeSats: number; changeSats: number };

/** Why the variable cannot be used, never with its value. */
export class ReserveKeyInvalid extends Error {}

/**
 * The reserve of one sync process. The scalar stays in a private field: the object prints, logs and serializes only
 * its address, and no method answers the key.
 */
export class GrantReserve {
  readonly #key: Uint8Array;
  /** The P2WPKH address of the reserve on the regtest chain. */
  readonly address: string;
  /** Its scriptPubKey, hex (`0014<hash160>`). */
  readonly scriptPubKey: string;

  private constructor(key: Uint8Array) {
    this.#key = key;
    const payment = btc.p2wpkh(secp256k1.getPublicKey(key, true), REGTEST_PARAMS);
    this.address = payment.address as string;
    this.scriptPubKey = Buffer.from(payment.script).toString('hex');
  }

  /** Reads the key of the variable; throws `ReserveKeyInvalid` (naming the variable only) when it is no valid scalar. */
  static fromHex(raw: string): GrantReserve {
    const value = raw.trim();
    if (!KEY_HEX.test(value)) {
      throw new ReserveKeyInvalid(`${GRANT_RESERVE_KEY_VARIABLE} must be 64 lower-case hex digits`);
    }
    const key = Uint8Array.from(Buffer.from(value, 'hex'));
    if (!secp256k1.utils.isValidPrivateKey(key)) {
      throw new ReserveKeyInvalid(`${GRANT_RESERVE_KEY_VARIABLE} is not a secp256k1 private key`);
    }
    return new GrantReserve(key);
  }

  /**
   * Signs a grant: the inputs (reserve outputs), exactly `GRANT_AMOUNT_SATS` to `recipientScript` as output 0, the
   * change back to the reserve from output 1 on, unless it is below `GRANT_MIN_CHANGE_SATS` (then it goes to the fee).
   * The change is one output, or up to `changeOutputs` equal ones (the first takes the remainder) as long as each can
   * pay a grant of its own. Version 2, lock time 0. The time `signedAt` (ms) goes into the sequence of the inputs, so the
   * same inputs signed at another time give another txid, because the producer refuses a txid for good; the sequence is
   * always `0x80000000` or above, so it locks nothing (BIP 68).
   * Throws when the inputs do not cover amount and fee, or when one of them comes twice.
   */
  sign(inputs: readonly ReserveOutput[], recipientScript: string, changeOutputs = 1, signedAt = 0): SignedGrant {
    const sequence = 0xffffffff - (signedAt % 2 ** 31);
    if (new Set(inputs.map((input) => `${input.txid}:${input.vout}`)).size !== inputs.length) {
      throw new Error('a reserve output comes twice in the inputs of the grant');
    }
    const total = inputs.reduce((sum, input) => sum + input.amountSats, 0);
    const rest = total - GRANT_AMOUNT_SATS - GRANT_FEE_SATS;
    if (inputs.length === 0 || rest < 0) {
      throw new Error('the reserve outputs do not cover the grant and its fee');
    }
    const changeSats = rest >= GRANT_MIN_CHANGE_SATS ? rest : 0;
    // The recipient is a P2MR output (witness version 2), which the library treats as an unknown output type.
    const tx = new btc.Transaction({ version: 2, lockTime: 0, allowUnknownOutputs: true });
    const reserveScript = Uint8Array.from(Buffer.from(this.scriptPubKey, 'hex'));
    for (const input of inputs) {
      tx.addInput({
        txid: input.txid,
        index: input.vout,
        sequence,
        witnessUtxo: { script: reserveScript, amount: BigInt(input.amountSats) },
      });
    }
    tx.addOutput({ script: Uint8Array.from(Buffer.from(recipientScript, 'hex')), amount: BigInt(GRANT_AMOUNT_SATS) });
    if (changeSats > 0) {
      const most = Math.floor(changeSats / (GRANT_AMOUNT_SATS + GRANT_FEE_SATS));
      const parts = Math.max(1, Math.min(changeOutputs, most));
      const each = Math.floor(changeSats / parts);
      for (let part = 0; part < parts; part++) {
        tx.addOutput({ script: reserveScript, amount: BigInt(part === 0 ? changeSats - each * (parts - 1) : each) });
      }
    }
    tx.sign(this.#key);
    tx.finalize();
    return { txid: tx.id, hex: tx.hex, feeSats: total - GRANT_AMOUNT_SATS - changeSats, changeSats };
  }

  /** The outputs a signed grant `hex` of this service paid back to the reserve: its change. */
  changeOf(txid: string, hex: string): ReserveOutput[] {
    const tx = btc.Transaction.fromRaw(Uint8Array.from(Buffer.from(hex, 'hex')), { allowUnknownOutputs: true });
    return Array.from({ length: tx.outputsLength }, (_, vout) => ({ vout, output: tx.getOutput(vout) }))
      .filter(({ output }) => Buffer.from(output.script as Uint8Array).toString('hex') === this.scriptPubKey)
      .map(({ vout, output }) => ({ txid, vout, amountSats: Number(output.amount) }));
  }

  toString(): string {
    return `GrantReserve(${this.address})`;
  }

  toJSON(): { address: string } {
    return { address: this.address };
  }

  [inspect.custom](): string {
    return this.toString();
  }
}
