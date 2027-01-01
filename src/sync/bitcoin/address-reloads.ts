import type { BalanceReloadSource } from '../balances/balance-reloads';
import type { BitcoinStore } from './bitcoin-store';

/** Confirmed addresses read for reloads in one pass; the next pass goes on, and the addresses on probation come between. */
export const RELOAD_ADDRESSES_PER_PASS = 100;

/**
 * Reloads one pass takes its addresses from, in turns over all open ones. A wallet has tens of addresses, so these are
 * enough for a pass, and what the database is asked for does not grow with the number of open reloads.
 */
export const RELOADS_PER_PASS = 20;

/**
 * Reloads that wait only for addresses on probation and are looked at again in one pass, beside those above: the probe
 * answers them, so they take no turn of the others. The look finds the addresses that no longer count.
 */
export const WAITING_RELOADS_PER_PASS = 5;

/** Addresses of one reload a look asks for: one more than a pass reads tells that the pass leaves some. */
const ADDRESSES_PER_LOOK = RELOAD_ADDRESSES_PER_PASS + 1;

type Address = { scripthash: string | null; confirmed: boolean };

type OpenReload = {
  accountId: string;
  /** When the reload was taken up, by the clock of the database: only an address synced after it is done. */
  takenAt: string;
  /** Whether only addresses on probation were left at the last look. */
  waiting: boolean;
  /** The addresses the last look found still to be read; undefined while the reload is not part of this pass. */
  left?: Map<string, Address>;
  /** Whether `left` may lack further ones, so an empty one does not answer the reload. */
  partial: boolean;
};

/**
 * The reloads of the balances on one Bitcoin blockchain (docs/sync-service.md, "Reload of the balances"): which addresses
 * of the accounts that asked are still to be read. A reload is answered once every address of its account was read from
 * the server by a read that began after the reload was taken up, whatever started that read, and is stored. An address
 * that could not be read stays open until a later run reads it. One refused for its long history shows no balance and
 * is not read; one the account no longer has does not count either.
 *
 * A run takes reloads up before it reads anything, and only a run stores a read, so every address stored after that time
 * (`synced_at`) was read by a read that began after it. That tells what is done without keeping or loading the addresses
 * of all open reloads: a run asks for those of a few of them only (`RELOADS_PER_PASS`).
 */
export class AddressReloads {
  /** The open reloads, the one whose turn is next first. */
  private readonly open = new Map<string, OpenReload>();
  /** Whether the pass leaves addresses or reloads to the next one, and whether the run got any further. */
  private hasMore = false;
  private hasAdvanced = false;
  /** Whether a reload that can be read is not part of this pass. */
  private othersWait = false;

  constructor(
    private readonly store: Pick<BitcoinStore, 'balanceAddresses' | 'databaseTime'>,
    private readonly source: BalanceReloadSource | undefined,
  ) {}

  /** Takes the open reloads up, loads the addresses of those whose turn it is, and answers the ones without any left. */
  async look(): Promise<void> {
    this.hasMore = false;
    this.hasAdvanced = false;
    this.othersWait = false;
    await this.takeUp();
    if (this.open.size === 0) {
      return;
    }
    const inTurn = (waiting: boolean, count: number) =>
      [...this.open].filter(([, reload]) => reload.waiting === waiting).slice(0, count);
    const readable = inTurn(false, RELOADS_PER_PASS);
    const turn = [...readable, ...inTurn(true, WAITING_RELOADS_PER_PASS)];
    // Those of the last pass; a waiting one keeps its addresses, so the read of the probe answers it at once.
    this.open.forEach((reload) => {
      reload.left = reload.waiting ? reload.left : undefined;
    });
    const rows = await this.store.balanceAddresses(
      turn.map(([, reload]) => reload),
      ADDRESSES_PER_LOOK,
    );
    const found = new Map(turn.map(([, { accountId }]) => [accountId, new Map<string, Address>()]));
    rows.forEach((row) => found.get(row.accountId).set(row.address, row));
    for (const [key, reload] of turn) {
      reload.left = found.get(reload.accountId);
      reload.partial = reload.left.size === ADDRESSES_PER_LOOK;
      const waits = ![...reload.left.values()].some(({ confirmed }) => confirmed);
      this.hasAdvanced ||= waits && !reload.waiting;
      reload.waiting = waits;
      // Behind all others: the next pass is theirs.
      this.open.delete(key);
      this.open.set(key, reload);
      this.answerIfDone(key, reload);
    }
    this.othersWait = [...this.open.values()].some(({ waiting, left }) => !waiting && left === undefined);
  }

  /** The scripthashes to read in this pass, taken from the reloads in turns, so no account holds up another. */
  next(): string[] {
    const lists = [...this.open.values()].map(({ left = new Map<string, Address>() }) =>
      [...left.values()].filter(({ confirmed }) => confirmed).map(({ scripthash }) => scripthash),
    );
    const hashes = new Set<string>();
    const longest = lists.reduce((most, list) => Math.max(most, list.length), 0);
    for (let turn = 0; turn < longest; turn += 1) {
      lists.filter((list) => turn < list.length).forEach((list) => hashes.add(list[turn]));
    }
    // Until the next look: asked again in the middle of a pass, the addresses it read are gone and those it leaves are not.
    this.hasMore ||= this.othersWait || hashes.size > RELOAD_ADDRESSES_PER_PASS;
    return [...hashes].slice(0, RELOAD_ADDRESSES_PER_PASS);
  }

  /** Whether a reload of this pass still waits for a read of this address. */
  waitsFor(address: string): boolean {
    return [...this.open.values()].some(({ left }) => left?.has(address));
  }

  /** A read of this address begins; call the answer once it is stored. */
  begin(address: string): () => void {
    const reloads = [...this.open].filter(([, { left }]) => left?.has(address));
    return () => {
      for (const [key, reload] of reloads) {
        this.hasAdvanced = true;
        reload.left.delete(address);
        this.answerIfDone(key, reload);
      }
    };
  }

  /** Whether another run has to follow at once: one that got no further would only repeat itself. */
  get goesOn(): boolean {
    return this.hasMore && this.hasAdvanced;
  }

  /** The requests made since the last look, with the time of this one; those that are over are forgotten. */
  private async takeUp(): Promise<void> {
    const pending = this.source?.pending() ?? [];
    const isPending = new Set(pending.map(({ key }) => key));
    [...this.open.keys()].filter((key) => !isPending.has(key)).forEach((key) => this.open.delete(key));
    const added = pending.filter(({ key }) => !this.open.has(key));
    if (added.length > 0) {
      const takenAt = await this.store.databaseTime();
      added.forEach(({ key, accountId }) => this.open.set(key, { accountId, takenAt, waiting: false, partial: false }));
    }
  }

  private answerIfDone(key: string, { left, partial }: OpenReload): void {
    if (left.size === 0 && !partial) {
      this.hasAdvanced = true;
      this.open.delete(key);
      this.source.answered(key);
    }
  }
}
