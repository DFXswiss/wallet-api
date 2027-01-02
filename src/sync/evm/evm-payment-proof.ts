import { keccak256 } from '../../ens/keccak';
import { Hex, bytesOf, hexOf } from '../../evm/evm-hex';
import type { EvmNetwork } from '../../evm/evm-networks';
import { EvmAncestry, EvmParents, EvmProvenBlock, EvmUnproven } from './evm-ancestry';
import type { EvmOutgoing } from './evm-payment-store';
import { EvmBlock, EvmProvider, EvmProviderUnavailable, EvmReceipt, EvmTransactionState } from './evm-provider';

/**
 * A transaction in a block the parent hashes of a head lead to: the evidence every end of a payment needs. Only
 * {@link EvmPaymentProof} makes one, and the store accepts nothing else (`lockProof`).
 */
export type EvmProvenTransaction = { hash: Hex; block: EvmProvenBlock };

/** A transaction of ours that is in a block, by its receipt. */
export type EvmMined = { transaction: EvmProvenTransaction; receipt: EvmReceipt };

/** The version of a payment as far as its receipt has to match it. */
export type EvmSignedVersion = Pick<EvmOutgoing, 'id' | 'hash' | 'from' | 'nonce' | 'callTo'>;

/**
 * Who used the nonce of a payment. `unused`: nobody, at the confirmed depth. `ours`: this version, which is in a block.
 * `ahead`: one of ours is in a block the head has not reached. `other`: a transaction that is none of ours.
 */
export type EvmNonceUser =
  | { by: 'unused' }
  | { by: 'ahead' }
  | { by: 'ours'; version: EvmSignedVersion; transaction: EvmProvenTransaction }
  | { by: 'other'; transaction: EvmProvenTransaction };

/** The chain counts the nonce as used, and nothing names the transaction that did it: nothing is decided by that. */
export class EvmUndecided extends EvmProviderUnavailable {
  constructor(network: string) {
    super(`${network}: who used the nonce of a payment is not known`);
    this.name = 'EvmUndecided';
  }
}

/**
 * The one place that proves what became of a payment (docs/evm-foundation.md, section 9, "What ends a payment"). Each
 * answer is about a block of the chain of the head it is asked with; whatever is missing for that throws
 * `EvmProviderUnavailable`, so nothing is decided by it.
 */
export class EvmPaymentProof {
  private readonly ancestry: EvmAncestry;

  constructor(
    private readonly network: EvmNetwork,
    private readonly provider: EvmProvider,
    parents?: EvmParents,
  ) {
    this.ancestry = new EvmAncestry(network, provider, parents);
  }

  /**
   * The receipt of exactly this transaction, in a block of the chain the head belongs to; null without one, `ahead` for
   * a block the head has not reached. An answer that names another transaction, another sender or another target than
   * the signed bytes, or a block that is not proven to be on that chain, is none, and does not say either that there is
   * no receipt. The provider does the same for a status that is neither success nor failure.
   */
  async minedOf(
    head: EvmBlock,
    { hash, from, callTo }: Pick<EvmSignedVersion, 'hash' | 'from' | 'callTo'>,
  ): Promise<EvmMined | 'ahead' | null> {
    const receipt = await this.provider.receipt(hash);
    if (receipt === null) {
      return null;
    }
    if (receipt.hash !== hash || receipt.from !== from || receipt.to !== callTo) {
      throw new EvmProviderUnavailable(`${this.network.id} receipt: the answer is that of another transaction`);
    }
    if (receipt.height > head.height) {
      return 'ahead';
    }
    const block = await this.ancestry.prove(head, { height: receipt.height, hash: receipt.blockHash });
    return { transaction: { hash, block }, receipt };
  }

  /**
   * Who used the nonce of this payment, at the block of this height or below. That the chain counts it as used names
   * nobody, and neither does a missing receipt: the transaction itself is looked for, in the block where the nonce of
   * the address passed that of the payment.
   */
  async userOfNonce(
    head: EvmBlock,
    height: number,
    payment: Pick<EvmSignedVersion, 'from' | 'nonce'>,
    versionsOf: () => Promise<readonly EvmSignedVersion[]>,
  ): Promise<EvmNonceUser> {
    const top = Math.max(0, height);
    if (!(await this.isUsedAt(head, top, payment))) {
      return { by: 'unused' };
    }
    const versions = await versionsOf();
    for (const version of versions) {
      const mined = await this.minedOf(head, version);
      if (mined === 'ahead') {
        return { by: 'ahead' };
      }
      if (mined !== null) {
        return { by: 'ours', version, transaction: mined.transaction };
      }
    }
    const transaction = await this.transactionAt(head, await this.firstUsed(head, top, payment), payment);
    const version = versions.find(({ hash }) => hash === transaction.hash);
    // Its receipt lags behind; the block that holds it proves the same.
    return version === undefined ? { by: 'other', transaction } : { by: 'ours', version, transaction };
  }

  /**
   * What a node says of the transaction of a payment; null when it does not know it. An answer that is not the very
   * transaction that was signed, by its hash, sender, nonce, target and value, is none, and neither is one for a stored
   * hash that is not that of the signed bytes.
   */
  async knownOf(
    payment: Pick<EvmOutgoing, 'hash' | 'raw' | 'from' | 'nonce' | 'callTo' | 'callValue'>,
  ): Promise<EvmTransactionState | null> {
    const { hash, raw, from, nonce, callTo, callValue } = payment;
    const known = await this.provider.transaction(hash);
    if (known === null) {
      return null;
    }
    const isSame =
      known.hash === hash &&
      known.from === from &&
      known.nonce === Number(nonce) &&
      known.to === callTo &&
      known.value === BigInt(callValue);
    if (!isSame || hexOf(keccak256(bytesOf(raw))) !== hash) {
      throw new EvmProviderUnavailable(`${this.network.id} transaction: the answer is not the signed one`);
    }
    return known;
  }

  private async hashAt(head: EvmBlock, height: number): Promise<Hex> {
    const hash = await this.ancestry.hashAt(head, height);
    if (hash === null) {
      throw new EvmUnproven(this.network.id, 'it is too far below it for one attempt');
    }
    return hash;
  }

  private async isUsedAt(
    head: EvmBlock,
    height: number,
    { from, nonce }: Pick<EvmSignedVersion, 'from' | 'nonce'>,
  ): Promise<boolean> {
    return (await this.provider.nonce(from, await this.hashAt(head, height))) > Number(nonce);
  }

  /** The first block after which the nonce is used, from one where it is: mostly that one, so the steps grow from it. */
  private async firstUsed(
    head: EvmBlock,
    top: number,
    payment: Pick<EvmSignedVersion, 'from' | 'nonce'>,
  ): Promise<number> {
    let used = top;
    let unused = -1;
    for (let step = 1; used > 0 && unused < 0; step *= 2) {
      const below = Math.max(0, used - step);
      if (await this.isUsedAt(head, below, payment)) {
        used = below;
      } else {
        unused = below;
      }
    }
    while (used - unused > 1) {
      const between = Math.floor((used + unused) / 2);
      if (await this.isUsedAt(head, between, payment)) {
        used = between;
      } else {
        unused = between;
      }
    }
    return used;
  }

  /**
   * The transaction of this block that used the nonce: the one of the address with exactly that nonce, or, where the
   * address sent none, the one that carries its authorization (EIP-7702), which uses a nonce too.
   */
  private async transactionAt(
    head: EvmBlock,
    height: number,
    { from, nonce }: Pick<EvmSignedVersion, 'from' | 'nonce'>,
  ): Promise<EvmProvenTransaction> {
    const hash = await this.hashAt(head, height);
    const block = await this.provider.blockTransactions(height);
    if (block === null || block.hash !== hash) {
      throw new EvmUnproven(this.network.id, 'the provider has another block');
    }
    const found =
      block.transactions.find((one) => one.from === from && one.nonce === Number(nonce)) ??
      block.transactions.find(({ authorities }) => authorities?.includes(from));
    if (found === undefined) {
      throw new EvmUndecided(this.network.id);
    }
    return { hash: found.hash, block: { height, hash, provenBelow: head.hash } };
  }
}
