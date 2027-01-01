import type { BalanceReloadSource } from '../balances/balance-reloads';
import type { BitcoinStore } from './bitcoin-store';

/** Confirmed addresses read for reloads in one pass; the next pass goes on, and the addresses on probation come between. */
export const RELOAD_ADDRESSES_PER_PASS = 100;

type Address = { scripthash: string | null; confirmed: boolean };

/**
 * The reloads of the balances on one Bitcoin blockchain (docs/sync-service.md, "Reload of the balances"): which addresses
 * of the accounts that asked are still to be read. A reload is answered once every address of its account was read from
 * the server by a read that began after the reload was taken up, whatever started that read, and is stored. An address
 * that could not be read stays open until a later run reads it. One refused for its long history shows no balance and
 * is not read; one the account no longer has does not count either.
 */
export class AddressReloads {
  /** Per reload the addresses still to be read, and those a read since it was taken up has stored. */
  private readonly left = new Map<string, Map<string, Address>>();
  private readonly read = new Map<string, Set<string>>();
  /** Whether the last pass left addresses out for its limit, and whether any was read since the last look. */
  private hasMore = false;
  private hasRead = false;

  constructor(
    private readonly store: Pick<BitcoinStore, 'balanceAddresses'>,
    private readonly source: BalanceReloadSource | undefined,
  ) {}

  /** Takes the open reloads up, and answers those without an address that is still to be read. */
  async look(): Promise<void> {
    this.hasMore = false;
    this.hasRead = false;
    this.left.clear();
    const pending = this.source?.pending() ?? [];
    const isPending = new Set(pending.map(({ key }) => key));
    [...this.read.keys()].filter((key) => !isPending.has(key)).forEach((key) => this.read.delete(key));
    if (pending.length === 0) {
      return;
    }
    const addresses = new Map(pending.map(({ accountId }) => [accountId, new Map<string, Address>()]));
    for (const row of await this.store.balanceAddresses([...addresses.keys()])) {
      addresses.get(row.accountId).set(row.address, row);
    }
    for (const { key, accountId } of pending) {
      const read = this.read.get(key) ?? new Set();
      this.read.set(key, read);
      // An account has one open reload, so the addresses are this one's alone.
      const left = addresses.get(accountId);
      read.forEach((address) => left.delete(address));
      this.left.set(key, left);
      this.answerIfDone(key);
    }
  }

  /** The scripthashes to read in this pass, taken from the reloads in turns, so no account holds up another. */
  next(): string[] {
    const lists = [...this.left.values()].map((left) =>
      [...left.values()].filter(({ confirmed }) => confirmed).map(({ scripthash }) => scripthash),
    );
    const hashes = new Set<string>();
    const longest = Math.max(0, ...lists.map((list) => list.length));
    for (let turn = 0; turn < longest; turn += 1) {
      lists.filter((list) => turn < list.length).forEach((list) => hashes.add(list[turn]));
    }
    this.hasMore = hashes.size > RELOAD_ADDRESSES_PER_PASS;
    return [...hashes].slice(0, RELOAD_ADDRESSES_PER_PASS);
  }

  /** A read of this address begins; call the answer once it is stored. */
  begin(address: string): () => void {
    const keys = [...this.left].filter(([, left]) => left.has(address)).map(([key]) => key);
    return () => {
      for (const key of keys) {
        this.hasRead = true;
        this.read.get(key).add(address);
        this.left.get(key).delete(address);
        this.answerIfDone(key);
      }
    };
  }

  /** Whether another run has to follow at once: one that read nothing would only repeat itself. */
  get goesOn(): boolean {
    return this.hasMore && this.hasRead;
  }

  private answerIfDone(key: string): void {
    if (this.left.get(key).size === 0) {
      this.left.delete(key);
      this.source.answered(key);
    }
  }
}
