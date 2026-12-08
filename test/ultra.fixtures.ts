import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { BITCOIN_NETWORKS } from '../src/bitcoin/bitcoin-network';
import { AddressChain } from '../src/bitcoin/chain/wallet-descriptor';
import { descriptorChecksum } from '../src/bitcoin/chain/wallet-descriptor';
import {
  deriveMultisigAddress,
  multisigAccountKey,
  parseMultisigDescriptor,
} from '../src/bitcoin/chain/multisig-descriptor';
import { parseRawTransaction } from '../src/bitcoin/raw-transaction';

/**
 * Test keys of a DFX Ultra 2-of-3 account, made in the test from fixed seeds (never a real key): seed byte 1, 2 and 3,
 * BIP-48 P2WSH account 0. Nothing here reaches the service but the public descriptor and signed PSBTs.
 */
export const REGTEST = BITCOIN_NETWORKS.BitcoinRegtest;
export const MAINNET = BITCOIN_NETWORKS.Bitcoin;

const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf };

export type TestCosigner = { fingerprint: string; account: HDKey };

/** The three cosigners on the test networks (`m/48'/1'/0'/2'`), or on mainnet (`m/48'/0'/0'/2'`). */
export function cosigners(mainnet = false, seeds: readonly number[] = [1, 2, 3]): TestCosigner[] {
  return seeds.map((seed) => {
    const root = HDKey.fromMasterSeed(Buffer.alloc(32, seed), mainnet ? undefined : TEST_VERSIONS);
    return {
      fingerprint: root.fingerprint.toString(16).padStart(8, '0'),
      account: root.derive(`m/48'/${mainnet ? 0 : 1}'/0'/2'`),
    };
  });
}

/** `wsh(sortedmulti(2,...))` of the cosigners' public account keys, without checksum. */
export function ultraDescriptorBody(keys: readonly TestCosigner[], mainnet = false): string {
  const coin = mainnet ? 0 : 1;
  return `wsh(sortedmulti(2,${keys
    .map((key) => `[${key.fingerprint}/48h/${coin}h/0h/2h]${key.account.publicExtendedKey}/<0;1>/*`)
    .join(',')}))`;
}

/** The descriptor with its checksum. */
export function ultraDescriptor(keys: readonly TestCosigner[] = cosigners(), mainnet = false): string {
  const body = ultraDescriptorBody(keys, mainnet);
  return `${body}#${descriptorChecksum(body)}`;
}

/** SQL value of `account_key` for the descriptor. */
export function ultraAccountKey(descriptor: string, network = REGTEST): string {
  return multisigAccountKey(parseMultisigDescriptor(descriptor, network));
}

/** The address, script and witness script of `chain/index` of the test descriptor. */
export function ultraAddress(chain: AddressChain, index: number, descriptor = ultraDescriptor(), network = REGTEST) {
  return deriveMultisigAddress(parseMultisigDescriptor(descriptor, network), chain, index);
}

/**
 * A previous transaction (without witness) whose output `vout` pays `value` sats to `script`; `marker` makes its txid
 * unique.
 */
export function previousTransactionTo(
  script: Uint8Array,
  value: number,
  marker: number,
  vout = 0,
): { txid: string; hex: string } {
  const output = (amount: number, bytes: Uint8Array) => {
    const value = Buffer.alloc(8);
    value.writeBigUInt64LE(BigInt(amount));
    return Buffer.concat([value, Buffer.from([bytes.length]), Buffer.from(bytes)]);
  };
  // Version 2, one input (an outpoint of `marker` bytes with the script `OP_1`), `vout` empty OP_RETURN outputs before
  // the payment, lock time 0.
  const raw = Buffer.concat([
    Buffer.from('02000000', 'hex'),
    Buffer.from([1]),
    Buffer.alloc(32, marker),
    Buffer.from('00000000', 'hex'),
    Buffer.from([1, 0x51]),
    Buffer.from('ffffffff', 'hex'),
    Buffer.from([vout + 1]),
    ...Array.from({ length: vout }, () => output(0, new Uint8Array([0x6a]))),
    output(value, script),
    Buffer.from('00000000', 'hex'),
  ]);
  return { txid: parseRawTransaction(raw).txid, hex: raw.toString('hex') };
}

/**
 * Signs every input of the PSBT with the cosigner's child keys of the inputs' paths (`bip32Derivation` of the PSBT),
 * as a hardware device does; answers the partially signed PSBT, base64.
 */
export function cosign(psbtBase64: string, cosigner: TestCosigner): string {
  const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbtBase64, 'base64')));
  const fingerprint = parseInt(cosigner.fingerprint, 16);
  for (let index = 0; index < tx.inputsLength; index++) {
    const own = (tx.getInput(index).bip32Derivation ?? []).find(([, origin]) => origin.fingerprint === fingerprint);
    if (!own) {
      throw new Error(`input ${index} names no key of cosigner ${cosigner.fingerprint}`);
    }
    const [chain, child] = own[1].path.slice(-2);
    tx.signIdx(cosigner.account.deriveChild(chain).deriveChild(child).privateKey as Uint8Array, index);
  }
  return Buffer.from(tx.toPSBT()).toString('base64');
}
