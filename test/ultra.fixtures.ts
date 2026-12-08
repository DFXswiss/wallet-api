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
  const tx = new btc.Transaction({ version: 2, allowUnknownOutputs: true });
  tx.addInput({ txid: new Uint8Array(32).fill(marker), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  for (let index = 0; index < vout; index++) {
    tx.addOutput({ script: new Uint8Array([0x6a]), amount: 0n });
  }
  tx.addOutput({ script, amount: BigInt(value) });
  const hex = Buffer.from(tx.toBytes(true, false)).toString('hex');
  return { txid: parseRawTransaction(Buffer.from(hex, 'hex')).txid, hex };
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
