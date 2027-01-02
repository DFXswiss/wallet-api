import { keccak256 } from '../../ens/keccak';
import { Hex, bytesOf, hexOf } from '../../evm/evm-hex';
import type { EvmNetwork } from '../../evm/evm-networks';
import {
  ANCESTRY_STEPS,
  EvmAncestry,
  EvmBlockRef,
  EvmParents,
  EvmProvenBlock,
  EvmUnproven,
  remember,
} from './evm-ancestry';
import { EvmHops, EvmUnfinished, unfinished } from './evm-hops';
import type { EvmOutgoing } from './evm-payment-store';
import {
  EvmBlock,
  EvmNonceRead,
  EvmProvider,
  EvmProviderUnavailable,
  EvmReceipt,
  EvmTransactionState,
} from './evm-provider';

/**
 * A transaction in a block the hashes of a head lead to: the evidence every end of a payment needs. Only
 * {@link EvmPaymentProof} makes one, and the store accepts nothing else (`lockProof`).
 */
export type EvmProvenTransaction = { hash: Hex; block: EvmProvenBlock };

/**
 * The block in which the nonce of a payment passed without a transaction that can be named: after the block below the nonce
 * was that of the payment or a lower one, after this one it is higher, and this one was read in full and holds none of
 * `absent`, the versions of the payment. None of them can be in any block of this chain then: one in a block below would
 * have raised the nonce past its own there, in this one they are not, and above it is used.
 */
export type EvmProvenPassed = { absent: readonly Hex[]; block: EvmProvenBlock };

/** A transaction of ours that is in a block, by its receipt. */
export type EvmMined = { transaction: EvmProvenTransaction; receipt: EvmReceipt };
/** A node has it in a block of this height, which the head has not reached. */
export type EvmAhead = { ahead: number };

/** The version of a payment as far as its receipt has to match it. */
export type EvmSignedVersion = Pick<EvmOutgoing, 'id' | 'hash' | 'from' | 'nonce' | 'callTo'>;

/**
 * Who used the nonce of a payment. `unused`: nobody, at the confirmed depth. `ours`: this version, which is in a block.
 * `ahead`: one of ours is in a block the head has not reached. `other`: a transaction that is none of ours. `passed`: none
 * of ours, and no transaction says who, as when delegated code of the address created a contract.
 */
export type EvmNonceUser =
  | { by: 'unused' }
  | { by: 'ahead'; height: number }
  | { by: 'ours'; version: EvmSignedVersion; transaction: EvmProvenTransaction }
  | { by: 'other'; transaction: EvmProvenTransaction }
  | { by: 'passed'; passed: EvmProvenPassed };

/** Pages of authorizations one attempt reads of a block; the next one goes on where it ended. */
export const PAGES_PER_ATTEMPT = 4;
/** Searches whose progress is kept. */
const MAX_SEARCHES = 10_000;

/**
 * How far the search for the block that used a nonce has come. All of it is about blocks by their hashes, so it holds
 * for every head that `used` is below, also for later ones.
 */
type NonceSearch = {
  /** The lowest block known after which the nonce is used. */
  used: EvmBlockRef;
  /** The highest block known after which it is not; null until there is one. */
  unused: EvmBlockRef | null;
  /** How far below `used` the next look for such a block is. */
  step: number;
  /** The authorizations of the block `used` that were read. */
  skip: number;
};

type NonceOf = Pick<EvmSignedVersion, 'from' | 'nonce'>;

/**
 * The chain counts the nonce as used, its whole block names no transaction that did it, and that the nonce was unused
 * right before that block is not proven on the chain of this head: nothing is decided by that, and the next attempt
 * searches anew.
 */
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
 *
 * What is about a block near the head is asked of `provider`. Everything about one further below, as after the service
 * was stopped, is asked of `farProvider`, whose requests have a share and a cap of their own in the budget, and is never
 * begun anew: the way down (`EvmHops`) and the search for a block (`NonceSearch`) go on with the next attempt.
 */
export class EvmPaymentProof {
  private readonly ancestry: EvmAncestry;
  private readonly searches = new Map<string, NonceSearch>();
  /** Whole blocks are read one after the other, so no number of payments holds more than one of them in memory. */
  private reading: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly network: EvmNetwork,
    private readonly provider: EvmProvider,
    parents?: EvmParents,
    private readonly farProvider: EvmProvider = provider,
    /** The same for every job of the network that goes that far, so each of them uses what the others have walked. */
    private readonly hops = new EvmHops(network, farProvider),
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
  ): Promise<EvmMined | EvmAhead | null> {
    const receipt = await this.provider.receipt(hash);
    if (receipt === null) {
      return null;
    }
    if (receipt.hash !== hash || receipt.from !== from || receipt.to !== callTo) {
      throw new EvmProviderUnavailable(`${this.network.id} receipt: the answer is that of another transaction`);
    }
    const { height, blockHash } = receipt;
    if (height > head.height) {
      return { ahead: height };
    }
    if ((await this.hashAt(head, height)) !== blockHash) {
      throw new EvmUnproven(this.network.id, 'it is on another chain');
    }
    return { transaction: { hash, block: { height, hash: blockHash, provenBelow: head.hash } }, receipt };
  }

  /**
   * Who used the nonce of this payment, at the block of this height or below. That the chain counts it as used names
   * nobody, and neither does a missing receipt: the transaction itself is looked for, in the block where the nonce of
   * the address passed that of the payment.
   */
  async userOfNonce(
    head: EvmBlock,
    height: number,
    payment: NonceOf,
    versionsOf: () => Promise<readonly EvmSignedVersion[]>,
  ): Promise<EvmNonceUser> {
    const search = await this.searchOf(head, Math.max(0, height), payment);
    if (search === null) {
      return { by: 'unused' };
    }
    const versions = await versionsOf();
    for (const version of versions) {
      const mined = await this.minedOf(head, version);
      if (mined !== null) {
        return 'ahead' in mined
          ? { by: 'ahead', height: mined.ahead }
          : { by: 'ours', version, transaction: mined.transaction };
      }
    }
    await this.firstUsed(head, search, payment);
    const user = await this.userIn(head, search, payment, versions);
    this.searches.delete(keyOf(payment));
    return user;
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

  /**
   * This version in the block of this height, which a node names for it although it has no receipt: proven by the whole
   * block alone, and null when that does not hold it. The word of the node is where to look and no proof.
   */
  async includedIn(
    head: EvmBlock,
    height: number,
    { hash, from, nonce }: Pick<EvmSignedVersion, 'hash' | 'from' | 'nonce'>,
  ): Promise<EvmProvenTransaction | null> {
    const block = { height, hash: await this.hashAt(head, height) };
    const { transactions } = await this.wholeBlock(head, block, { from, nonce }, 0);
    return transactions.includes(hash) ? { hash, block: { ...block, provenBelow: head.hash } } : null;
  }

  /** Whether this very block is the head or below it on its chain. */
  async holds(head: EvmBlock, { height, hash }: EvmBlockRef): Promise<boolean> {
    return height <= head.height && (await this.hashAt(head, height)) === hash;
  }

  /** Near the head the parents lead there, which the other jobs have read already; further below the hops. */
  private async hashAt(head: EvmBlock, height: number): Promise<Hex> {
    if (isFar(head, height)) {
      return this.hops.hashAt(head, height);
    }
    const hash = await this.ancestry.hashAt(head, height);
    if (hash === null) {
      throw new EvmUnproven(this.network.id, 'it is too far below it for one attempt');
    }
    return hash;
  }

  /** What `read` asks about a block of this height, of the provider for that depth. */
  private ask<T>(head: EvmBlock, height: number, read: (provider: EvmProvider) => Promise<T>): Promise<T> {
    return isFar(head, height) ? unfinished(this.network.id, read(this.farProvider)) : read(this.provider);
  }

  private async nonceAt(head: EvmBlock, height: number, { from, nonce }: NonceOf) {
    const hash = await this.hashAt(head, height);
    const next = await this.ask(head, height, (provider) => provider.nonce(from, hash));
    return { block: { height, hash }, isUsed: next > Number(nonce) };
  }

  /** The search an earlier attempt began, while its block is still below the head, or a new one; null while it is unused. */
  private async searchOf(head: EvmBlock, top: number, payment: NonceOf): Promise<NonceSearch | null> {
    const key = keyOf(payment);
    const begun = this.searches.get(key);
    if (
      begun !== undefined &&
      begun.used.height <= top &&
      (await this.hashAt(head, begun.used.height)) === begun.used.hash
    ) {
      return begun;
    }
    const { block, isUsed } = await this.nonceAt(head, top, payment);
    if (!isUsed) {
      this.searches.delete(key);
      return null;
    }
    const search: NonceSearch = { used: block, unused: null, step: 1, skip: 0 };
    remember(this.searches, key, search, MAX_SEARCHES);
    return search;
  }

  /**
   * Moves `used` down to the first block after which the nonce is used. It mostly is that one already, so the steps down
   * grow from it until the nonce is unused, and then halve what is in between.
   */
  private async firstUsed(head: EvmBlock, search: NonceSearch, payment: NonceOf): Promise<void> {
    for (;;) {
      const { used, unused, step } = search;
      const low = unused?.height ?? -1;
      if (used.height - low <= 1) {
        return;
      }
      const height = unused === null ? Math.max(0, used.height - step) : Math.floor((used.height + low) / 2);
      const { block, isUsed } = await this.nonceAt(head, height, payment);
      if (isUsed) {
        Object.assign(search, { used: block, step: step * 2, skip: 0 });
      } else {
        search.unused = block;
      }
    }
  }

  /**
   * What used the nonce in this block: a version of the payment that is in it, whether its receipt is there or not; else
   * the transaction of the address with exactly that nonce, or, where the address sent none, the one that carries its
   * authorization (EIP-7702), which uses a nonce too. Only once the whole block was read and names neither, the nonce
   * passed without one ({@link EvmProvenPassed}).
   */
  private async userIn(
    head: EvmBlock,
    search: NonceSearch,
    { from, nonce }: NonceOf,
    versions: readonly EvmSignedVersion[],
  ): Promise<EvmNonceUser> {
    // Two versions of a payment can be looked for at once and share the search, each below a head of its own. So all of
    // this is taken at one moment, and what another look changes meanwhile is not mixed with it.
    const { used, unused } = search;
    let { skip } = search;
    const { height, hash } = used;
    if ((await this.hashAt(head, height)) !== hash) {
      throw new EvmUnproven(this.network.id, 'it is on another chain');
    }
    const block = { height, hash, provenBelow: head.hash };
    for (let page = 0; page < PAGES_PER_ATTEMPT; page += 1) {
      const read = await this.wholeBlock(head, used, { from, nonce }, skip);
      const version = versions.find((own) => read.transactions.includes(own.hash));
      if (version !== undefined) {
        return { by: 'ours', version, transaction: { hash: version.hash, block } };
      }
      if (read.user !== null) {
        return { by: 'other', transaction: { hash: read.user, block } };
      }
      if (read.next === null) {
        if (await this.isPassed(head, used, unused)) {
          return { by: 'passed', passed: { absent: versions.map((own) => own.hash), block } };
        }
        this.searches.delete(keyOf({ from, nonce }));
        throw new EvmUndecided(this.network.id);
      }
      skip = read.next;
      if (search.used.hash === hash) {
        search.skip = skip;
      }
    }
    throw new EvmUnfinished(this.network.id);
  }

  /**
   * A page of this very block, whose hash is proven already. Every page names all its transactions, and the provider
   * answers none of them unless the list is complete (`EvmProvider.nonceUser`).
   */
  private async wholeBlock(
    head: EvmBlock,
    { height, hash }: EvmBlockRef,
    { from, nonce }: NonceOf,
    skip: number,
  ): Promise<EvmNonceRead> {
    const read = await this.alone(() =>
      this.ask(head, height, (provider) => provider.nonceUser(height, from, Number(nonce), skip)),
    );
    if (read === null || read.hash !== hash) {
      throw new EvmUnproven(this.network.id, 'the provider has another block');
    }
    if (read.transactions.length === 0) {
      // No nonce moves in an empty block, so the answer lacks what the block holds.
      throw new EvmUnproven(this.network.id, 'the provider names none of its transactions');
    }
    return read;
  }

  /** Whether the nonce was unused, its own or a lower one, after the block right below this one on the chain of the head. */
  private async isPassed(head: EvmBlock, used: EvmBlockRef, unused: NonceSearch['unused']): Promise<boolean> {
    if (unused === null || unused.height !== used.height - 1) {
      return false;
    }
    return (await this.hashAt(head, unused.height)) === unused.hash;
  }

  private alone<T>(read: () => Promise<T>): Promise<T> {
    const mine = this.reading.then(read);
    this.reading = mine.catch(() => undefined);
    return mine;
  }
}

const isFar = (head: EvmBlock, height: number): boolean => head.height - height > ANCESTRY_STEPS;
const keyOf = ({ from, nonce }: NonceOf): string => `${from}:${nonce}`;
