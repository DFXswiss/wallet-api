import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import { EvmAccountReader, MAX_EVENT_BLOCKS } from './evm-account-reader';
import { EvmAccountDependencies, EvmHeadMoved, inHalves, requireAnswer, untilStopped } from './evm-account-run';
import type { EvmCandidate } from './evm-account-store';
import type { EvmRegistry } from './evm-ledger';
import type { EvmBlock } from './evm-provider';

/** The head job starts a run after each head; the interval only covers a head job that does not. */
export const CHANGES_INTERVAL_MS = 60_000;
export const ALL_ADDRESSES_MS = 5 * 60_000;
const ADDRESSES_PER_REQUEST = 500;
/** A nonce costs a request of its own per address, so those of an open wallet are compared in this distance. */
export const NONCE_MS = 5 * 60_000;
/** Nonces of one comparison, asked for at the same time; the rest is the next one's. */
export const MAX_NONCES = 25;

/**
 * Finds the addresses something happened to (docs/evm-foundation.md, section 7): after each head among those requested
 * lately, every five minutes among all. It compares the native balance with the stored one and looks for new `Transfer`
 * events of the registry tokens. A changed address becomes due; every other one is known up to this head.
 *
 * A payment that leaves the balance as it was, because exactly its amount and fee came in, shows only in the nonce. That
 * is compared when the user asks, when a wallet opens, and every five minutes while it is open.
 */
export class EvmChangesJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = CHANGES_INTERVAL_MS;
  /** When the last complete run over all addresses began. */
  private allAt = -Infinity;
  /** When the nonce of an address was compared last, while that is not longer ago than `NONCE_MS`. */
  private readonly nonceAt = new Map<Hex, number>();

  constructor(
    private readonly deps: EvmAccountDependencies & {
      /** Addresses have become due. */
      onChanged(): void;
      now?: () => number;
    },
  ) {
    this.name = `evm.${deps.network.id}.changes`;
  }

  run(): Promise<void> {
    return untilStopped(this.deps, async () => {
      const { network, store } = this.deps;
      const head = await store.head(network.id);
      if (head === null) {
        return;
      }
      const registry = await store.registry(network.id);
      await this.check(head, registry, false);
      const now = this.now();
      if (now - this.allAt >= ALL_ADDRESSES_MS) {
        await this.check(head, registry, true);
        this.allAt = now;
      }
    });
  }

  private async check(head: EvmBlock, registry: EvmRegistry, all: boolean): Promise<void> {
    const { network, store } = this.deps;
    for (;;) {
      const options = { all, limit: ADDRESSES_PER_REQUEST };
      const rows = await store.candidates(network.id, head.height, registry.native, options);
      if (rows.length === 0) {
        return;
      }
      const isNear = (row: EvmCandidate) => head.height - row.syncedHeight <= MAX_EVENT_BLOCKS;
      // The address job stores the balances of these and leaves the blocks in between to the history job.
      await this.save(
        head,
        rows.filter((row) => !isNear(row)).map(({ address }) => address),
        [],
      );
      await inHalves(
        rows.filter(isNear),
        (part) => this.compare(head, registry, part, all),
        // Too much for one answer: the address job reads it alone, and notes it when that fails too.
        ({ address }) => this.save(head, [address], []),
        () => requireAnswer(this.deps, head),
      );
    }
  }

  private async compare(
    head: EvmBlock,
    registry: EvmRegistry,
    rows: readonly EvmCandidate[],
    all: boolean,
  ): Promise<void> {
    const { provider } = this.deps;
    const addresses = rows.map(({ address }) => address);
    const balances = await provider.balances(addresses, [], head.height);
    const changed = new Set<Hex>(
      rows.filter(({ address, native }) => balances.get(address).native !== native).map(({ address }) => address),
    );
    const known = new Map(rows.map(({ address, syncedHeight }) => [address, syncedHeight]));
    const from = Math.min(...known.values()) + 1;
    const events = await new EvmAccountReader(this.deps, head).events([...registry.tokens.keys()], addresses, from);
    for (const { from: sender, to: recipient, value, height } of events) {
      for (const address of [sender, recipient]) {
        if (value > 0n && known.has(address) && height > known.get(address)) {
          changed.add(address);
        }
      }
    }
    // Nobody looks at the others: the nonce of one of them is compared when its wallet opens.
    if (!all) {
      const same = rows.filter(({ address }) => !changed.has(address));
      (await this.withOtherNonce(head, same)).forEach((address) => changed.add(address));
    }
    await this.save(
      head,
      [...changed],
      addresses.filter((address) => !changed.has(address)),
    );
  }

  /** Those of the addresses that are to be compared now and have sent a transaction since their last sync. */
  private async withOtherNonce(head: EvmBlock, rows: readonly EvmCandidate[]): Promise<Hex[]> {
    const now = this.now();
    for (const [address, at] of this.nonceAt) {
      if (now - at >= NONCE_MS) {
        this.nonceAt.delete(address);
      }
    }
    const wanted = rows.filter(({ address, asked }) => asked || !this.nonceAt.has(address));
    // The turn of these comes with the next head, also when only the user's request made them wanted.
    wanted.slice(MAX_NONCES).forEach(({ address }) => this.nonceAt.delete(address));
    const compared = await Promise.all(
      wanted.slice(0, MAX_NONCES).map(async ({ address, nonce }) => {
        const isSame = (await this.deps.provider.nonce(address, head.height)) === nonce;
        this.nonceAt.set(address, now);
        return isSame ? null : address;
      }),
    );
    return compared.filter((address) => address !== null);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async save(head: EvmBlock, changed: readonly Hex[], unchanged: readonly Hex[]): Promise<void> {
    if (changed.length + unchanged.length === 0) {
      return;
    }
    if (!(await this.deps.store.saveChecked(this.deps.network.id, head, { changed, unchanged }))) {
      throw new EvmHeadMoved();
    }
    if (changed.length > 0) {
      this.deps.onChanged();
    }
  }
}
