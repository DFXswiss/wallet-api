import { secp256k1 } from '@noble/curves/secp256k1';
import type { AuthorizationEntry } from '../../../simulators/evm/chain';
import { EvmSimulator, SimulatorOptions } from '../../../simulators/evm/server';
import { UnsignedTransaction, addressOf, signTransaction } from '../../../simulators/evm/transaction';
import { encodeCall } from '../../../src/evm/evm-abi';
import { authorizationDigest } from '../../../src/evm/evm-authorization';
import { Hex, toQuantity } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS, EvmNetworkId } from '../../../src/evm/evm-networks';
import { ComputeBudget } from '../../../src/sync/evm/compute-budget';
import { createEvmProvider } from '../../../src/sync/evm/evm-module';
import type { EvmProvider } from '../../../src/sync/evm/evm-provider';

/**
 * The simulator in this process on a free port, its clock stopped: blocks come by `chain(...).mine()`. It keeps every
 * request in `requests`.
 */
export async function startSimulator(options: SimulatorOptions = {}) {
  const simulator = new EvmSimulator({ manual: true, record: true, ...options });
  const origin = `http://127.0.0.1:${await simulator.listen(0, '127.0.0.1')}`;
  /** The deployed client against the simulator, with a budget of its own that never waits. */
  const provider = (id: EvmNetworkId, budget = unlimitedBudget()): EvmProvider =>
    createEvmProvider(EVM_NETWORKS[id], { kind: 'simulator', origin }, 'payment', budget);
  return { simulator, origin, provider };
}

export const unlimitedBudget = (): ComputeBudget => {
  let now = 0;
  // Every look at the clock is a minute later, so the budget is never used up.
  return new ComputeBudget(() => (now += 60_000));
};

export class TestKey {
  private readonly key: Uint8Array;
  readonly address: Hex;

  constructor(seed: number) {
    this.key = new Uint8Array(32).fill(seed);
    this.address = addressOf(secp256k1.getPublicKey(this.key, false));
  }

  sign(network: EvmNetworkId, fields: Partial<UnsignedTransaction> & Pick<UnsignedTransaction, 'to'>): Hex {
    const { simulatedChainId, transactionType } = EVM_NETWORKS[network];
    return signTransaction(
      {
        type: transactionType === 'legacy' ? 0 : 2,
        chainId: simulatedChainId,
        nonce: 0,
        gasLimit: 80_000n,
        maxFee: 200_000_000_000n,
        priorityFee: transactionType === 'legacy' ? 200_000_000_000n : 1_000_000_000n,
        value: 0n,
        data: '0x',
        ...fields,
      },
      this.key,
    );
  }

  /** An authorization (EIP-7702) of this address, as a node answers it. */
  authorize(network: EvmNetworkId, nonce: number): AuthorizationEntry {
    const chainId = EVM_NETWORKS[network].simulatedChainId;
    const address: Hex = `0x${'7c'.repeat(20)}`;
    const digest = authorizationDigest({ chainId, address, nonce: BigInt(nonce) });
    const { r, s, recovery } = secp256k1.sign(digest, this.key);
    return {
      chainId: toQuantity(chainId),
      address,
      nonce: toQuantity(nonce),
      yParity: toQuantity(recovery),
      r: toQuantity(r),
      s: toQuantity(s),
    };
  }
}

export const tokenTransfer = (to: Hex, amount: bigint): Hex => encodeCall('transfer(address,uint256)', [to, amount]);

/** Sent by a spender the owner allowed (`SimulatedChain.allow`). */
export const tokenTransferFrom = (owner: Hex, to: Hex, amount: bigint): Hex =>
  encodeCall('transferFrom(address,address,uint256)', [owner, to, amount]);

/** A recipient with the ending that chooses a flow. */
export const recipientOf = (ending: string): Hex => `0x${'d0'.repeat(17)}${ending}`;
