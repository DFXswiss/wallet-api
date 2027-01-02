import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import { EvmAccountReader, MAX_EVENT_BLOCKS } from './evm-account-reader';
import { MAX_READ_BLOCKS } from './evm-blocks';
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
 * Before that it reads the senders of each new block, once for all addresses, and who signed an authorization in it
 * (EIP-7702): whoever of them sent something is due, also when the balance is the same again. The nonce is only the
 * safety net beside it, compared when the user asks, when a wallet opens, and every five minutes while it is open. What
 * it finds is logged as a lost event, unless nobody could read the blocks, as after a longer stop, or one of them held
 * more authorizations than are read: then it is the way to catch up.
 */
export class EvmChangesJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = CHANGES_INTERVAL_MS;
  /** When the last complete run over all addresses began. */
  private allAt = -Infinity;
  /** When the nonce of an address was compared last, while that is not longer ago than `NONCE_MS`. */
  private readonly nonceAt = new Map<Hex, number>();
  /**
   * The newest block whose senders are noted, the first one of the unbroken row of blocks up to it, and the newest one of
   * them that holds more authorizations than are read (0: none): it does not name everybody whose nonce it can have moved.
   */
  private noted: { height: number; hash: Hex; from: number; cutAt: number } | null = null;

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
      await this.noteSenders(head);
      const registry = await store.registry(network.id);
      await this.check(head, registry, false);
      const now = this.now();
      if (now - this.allAt >= ALL_ADDRESSES_MS) {
        await this.check(head, registry, true);
        this.allAt = now;
      }
    });
  }

  /** Makes the addresses that sent something in the blocks since the last run due. */
  private async noteSenders(head: EvmBlock): Promise<void> {
    const { network, store, blocks, log } = this.deps;
    const { sentAt } = blocks;
    if (this.noted?.hash !== head.hash) {
      const last = this.noted;
      const oldest = Math.max(0, head.height - MAX_READ_BLOCKS + 1);
      // A block that could not be read is asked for again with each head while it is among these: the ones that were read
      // cost nothing.
      const isWhole = last !== null && last.from <= oldest;
      let read = await blocks.downTo(isWhole ? last.height + 1 : oldest, head);
      const goesOn = last !== null && read[head.height - last.height - 1]?.parentHash === last.hash;
      if (!goesOn) {
        // The first run, a gap or a reorg: every block that can be read counts.
        read = await blocks.downTo(oldest, head);
        if (read.length === 0) {
          await requireAnswer(this.deps, head);
        }
        sentAt.clear();
        if (read.length < head.height - oldest + 1) {
          // The nonces say what those below hold.
          log.warn('evm block senders not read', { network: network.id, below: head.height - read.length + 1 });
        }
      }
      const senders = new Map<Hex, number>();
      for (const [at, { transactions }] of read.entries()) {
        // Who signed an authorization that somebody else sent used a nonce as well.
        transactions
          .flatMap(({ from, authorities = [] }) => [from, ...authorities])
          .forEach((address) => senders.set(address, Math.max(senders.get(address) ?? 0, head.height - at)));
      }
      for (const address of senders.size === 0 ? [] : await store.watched(network.id, [...senders.keys()])) {
        sentAt.set(address, senders.get(address));
      }
      const lowest = head.height - read.length + 1;
      const newestCut = read.findIndex(({ hasMoreAuthorities }) => hasMoreAuthorities);
      const cutAt = newestCut < 0 ? 0 : head.height - newestCut;
      this.noted = {
        height: head.height,
        hash: head.hash,
        from: goesOn ? Math.min(last.from, lowest) : lowest,
        cutAt: goesOn ? Math.max(last.cutAt, cutAt) : cutAt,
      };
      for (const [address, height] of sentAt) {
        if (height < oldest) {
          sentAt.delete(address);
        }
      }
    }
    // Again with each head: an address can have been read at the head before when its block was noted.
    if (sentAt.size > 0 && (await store.markSent(network.id, sentAt))) {
      this.deps.onChanged();
    }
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
        (error) => requireAnswer(this.deps, head, error),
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
    const balances = await provider.balances(addresses, [], head.hash);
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
    const { sentAt } = this.deps.blocks;
    rows
      .filter(({ address, ...row }) => sentAt.get(address) > (row.isOpen ? row.syncedHeight : row.nonceHeight))
      .forEach(({ address }) => changed.add(address));
    // Nothing is said of the nonce of an address whose history is open: the address job still counts from the old one.
    const settled = rows.filter(({ isOpen }) => !isOpen);
    const sent = new Set(settled.filter((row) => this.isCovered(row)).map(({ address }) => address));
    // Nobody looks at the others: the nonce of one of them is compared when its wallet opens.
    const now = this.now();
    const same = settled.filter(({ address }) => !changed.has(address));
    const compared = all ? [] : await this.compareNonces(head, same, now);
    for (const [address, isSame] of compared) {
      (isSame ? sent : changed).add(address);
    }
    await this.save(
      head,
      [...changed],
      addresses.filter((address) => !changed.has(address)),
      [...sent],
    );
    // Only now: when one of them fails, or a reorg came, nothing of the others is stored, and all are compared again.
    compared.forEach(([address]) => this.nonceAt.set(address, now));
  }

  /** Whether every block since the nonce of the address was known is noted with everybody who used one. */
  private isCovered({ nonceHeight }: EvmCandidate): boolean {
    return nonceHeight >= Math.max(this.noted.from - 1, this.noted.cutAt);
  }

  /** The addresses whose nonce is compared now, and whether it is the one of their last sync. */
  private async compareNonces(head: EvmBlock, rows: readonly EvmCandidate[], now: number): Promise<[Hex, boolean][]> {
    const { network, provider, metrics, log } = this.deps;
    for (const [address, at] of this.nonceAt) {
      if (now - at >= NONCE_MS) {
        this.nonceAt.delete(address);
      }
    }
    const wanted = rows.filter((row) => row.asked || !this.nonceAt.has(row.address) || !this.isCovered(row));
    // The turn of these comes with the next head, also when only the user's request made them wanted.
    wanted.slice(MAX_NONCES).forEach(({ address }) => this.nonceAt.delete(address));
    const asked = wanted.slice(0, MAX_NONCES);
    const nonces = await Promise.all(asked.map(({ address }) => provider.nonce(address, head.hash)));
    return asked.map((row, at): [Hex, boolean] => {
      const isSame = nonces[at] === row.nonce;
      if (!isSame && this.isCovered(row)) {
        // Its block was read and did not name it.
        const help = 'Transactions of an address the safety net found without the event of their block.';
        metrics.inc('wallet_sync_evm_sender_event_gaps_total', help, { network: network.id });
        log.warn('evm sender event gap', { network: network.id });
      }
      return [row.address, isSame];
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async save(
    head: EvmBlock,
    changed: readonly Hex[],
    unchanged: readonly Hex[],
    sent: readonly Hex[] = [],
  ): Promise<void> {
    if (changed.length + unchanged.length === 0) {
      return;
    }
    if (!(await this.deps.store.saveChecked(this.deps.network.id, head, { changed, unchanged, sent }))) {
      throw new EvmHeadMoved();
    }
    if (changed.length > 0) {
      this.deps.onChanged();
    }
  }
}
