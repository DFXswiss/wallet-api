import { createHash, randomBytes } from 'node:crypto';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { descriptorChecksum } from '../../../src/bitcoin/chain/wallet-descriptor';

const sha256d = (data: Buffer) => createHash('sha256').update(createHash('sha256').update(data).digest()).digest();

/** An 80-byte header (hex) on top of `previousHash`, and its hash. */
export function makeHeader(previousHash: string, time: number, salt = 0): { hex: string; hash: string } {
  const bytes = Buffer.alloc(80);
  bytes.writeUInt32LE(0x20000000, 0);
  Buffer.from(previousHash, 'hex').reverse().copy(bytes, 4);
  bytes.writeUInt32LE(salt, 36);
  bytes.writeUInt32LE(time, 68);
  bytes.writeUInt32LE(0x207fffff, 72);
  return { hex: bytes.toString('hex'), hash: Buffer.from(sha256d(bytes)).reverse().toString('hex') };
}

export type Block = { height: number; hex: string; hash: string; time: number };

/** Blocks 0..tip; from `forkAt` on, `salt` makes another branch. */
export function makeChain(tip: number, salt = 0, forkAt = 0, base: Block[] = []): Block[] {
  const blocks: Block[] = base.slice(0, forkAt);
  for (let height = blocks.length; height <= tip; height++) {
    const previous = height === 0 ? '00'.repeat(32) : blocks[height - 1].hash;
    const time = 1_700_000_000 + height * 600;
    const header = makeHeader(previous, time, height >= forkAt ? salt : 0);
    blocks.push({ height, ...header, time });
  }
  return blocks;
}

export const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf };

/**
 * SQL for the `account_key` of a descriptor row a test inserts directly: 130 hex characters derived from the descriptor
 * text in the query parameter `param` (for example `$1`), so each descriptor text gets its own.
 */
export const fixtureAccountKeySql = (param: string): string => `left(repeat(md5(${param}::text), 5), 130)`;

/** A regtest BIP-84 account with its descriptor (with checksum). */
export function testAccount(seed = randomBytes(32)) {
  const master = HDKey.fromMasterSeed(seed, TEST_VERSIONS);
  const account = master.derive("m/84'/1'/0'");
  const body = `wpkh([${master.fingerprint.toString(16).padStart(8, '0')}/84h/1h/0h]${account.publicExtendedKey}/<0;1>/*)`;
  const key = (chain: number, index: number) => account.deriveChild(chain).deriveChild(index);
  const payment = (chain: number, index: number) =>
    btc.p2wpkh(key(chain, index).publicKey as Uint8Array, REGTEST_PARAMS);
  return {
    descriptor: `${body}#${descriptorChecksum(body)}`,
    body,
    /** The master key: what a hardware wallet holds; tests sign with it as the device would. */
    master,
    fingerprint: master.fingerprint,
    key,
    address: (chain: number, index: number) => payment(chain, index).address as string,
    script: (chain: number, index: number) => Buffer.from(payment(chain, index).script),
  };
}

export type Tx = { txid: string; hex: string };

/** A transaction from an unknown previous output paying `outputs` (address, sats). */
export function fundingTx(outputs: [string, bigint][]): Tx {
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  outputs.forEach(([address, amount]) => tx.addOutputAddress(address, amount, REGTEST_PARAMS));
  tx.addInput({ txid: randomBytes(32), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  return { txid: tx.id, hex: tx.hex };
}

/** A signed P2WPKH spend of `prev:vout` (value `amount`, key `key`) paying `outputs`. */
export function spendTx(
  prev: Tx,
  vout: number,
  amount: bigint,
  key: HDKey,
  outputs: [string, bigint][],
  extraInput?: Tx,
): Tx {
  const tx = new btc.Transaction({ allowUnknownInputs: true });
  tx.addInput({
    txid: prev.txid,
    index: vout,
    witnessUtxo: { script: btc.p2wpkh(key.publicKey as Uint8Array, REGTEST_PARAMS).script, amount },
  });
  outputs.forEach(([address, value]) => tx.addOutputAddress(address, value, REGTEST_PARAMS));
  if (extraInput) {
    tx.addInput({
      txid: extraInput.txid,
      index: 0,
      finalScriptSig: new Uint8Array([0x51]),
      witnessUtxo: { script: new Uint8Array([0x51]), amount: 7n },
    });
  }
  tx.signIdx(key.privateKey as Uint8Array, 0);
  tx.finalizeIdx(0);
  return { txid: tx.id, hex: tx.hex };
}
