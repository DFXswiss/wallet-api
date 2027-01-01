import { AbiValue, decodeValues, encodeCall } from '../../deuro-frankencoin/calldata';
import { CONTRACTS, ContractView, VIEWS } from '../../deuro-frankencoin/contracts';
import { MULTICALL3, MulticallResult, decodeAggregate3, encodeAggregate3 } from '../../evm/evm-abi';
import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import type { AccountState, DeuroFrankencoinAccountsStore } from './deuro-frankencoin-accounts-store';
import { EvmAccountDependencies, EvmHeadMissing, untilStopped } from './evm-account-run';
import type { EvmBlock, EvmProvider } from './evm-provider';

/** The safety net alone: every stored head and every address wallet-api tells of starts a run. */
export const ACCOUNTS_INTERVAL_MS = 60_000;
/** Addresses of one read of the chain. */
export const ADDRESSES_PER_READ = 40;

type ContractName = keyof typeof CONTRACTS;

/** What is asked of each address, in this order; a second argument is the contract that may take the tokens. */
const READS: readonly (readonly [ContractName, ContractView, ContractName?])[] = [
  ['zchf', VIEWS.allowance, 'fps'],
  ['fps', VIEWS.allowance, 'wfps'],
  ['deuro', VIEWS.allowance, 'savingsV3'],
  ['fps', VIEWS.canRedeem],
  ['fps', VIEWS.holdingDuration],
  ['savingsV2', VIEWS.savings],
  ['savingsV2', VIEWS.accruedInterest],
  ['savingsV3', VIEWS.savings],
  ['savingsV3', VIEWS.accruedInterest],
  ['savingsV3', VIEWS.claimableInterest],
  ['savingsV3', VIEWS.nonCompounding],
];

const callsOf = (address: Hex) =>
  READS.map(([contract, view, spender]) => ({
    target: CONTRACTS[contract].address.toLowerCase() as Hex,
    data: encodeCall(view, spender ? [address, CONTRACTS[spender].address] : [address]) as Hex,
  }));

/** The state of one address, or null when a call failed or its answer is malformed: nothing of it is stored then. */
function stateOf(address: Hex, answers: readonly MulticallResult[]): AccountState | null {
  if (answers.some(({ success }) => !success)) {
    return null;
  }
  let values: AbiValue[];
  try {
    values = READS.flatMap(([, view], index) => decodeValues(view.outputs, answers[index].data));
  } catch {
    return null;
  }
  const [zchfAllowance, fpsAllowance, deuroAllowance] = values as bigint[];
  const [savedV2, ticksV2, interestV2, savedV3, ticksV3, interestV3, claimableInterest] = values.slice(5) as bigint[];
  return {
    address,
    zchfAllowance,
    fpsAllowance,
    deuroAllowance,
    canRedeem: values[3] as boolean,
    holdingDuration: values[4] as bigint,
    savings: [
      {
        version: 'v2',
        saved: savedV2,
        ticks: ticksV2,
        accruedInterest: interestV2,
        claimableInterest: 0n,
        nonCompounding: false,
      },
      {
        version: 'v3',
        saved: savedV3,
        ticks: ticksV3,
        accruedInterest: interestV3,
        claimableInterest,
        nonCompounding: values[12] as boolean,
      },
    ],
  };
}

/** Reads these addresses at one block, with one call of Multicall3. */
export async function readAccountStates(
  provider: Pick<EvmProvider, 'read'>,
  addresses: readonly Hex[],
): Promise<{ block: EvmBlock; states: AccountState[] }> {
  const { result, block } = await provider.read(MULTICALL3, encodeAggregate3(addresses.flatMap(callsOf)));
  const answers = decodeAggregate3(result);
  if (answers.length !== addresses.length * READS.length) {
    throw new Error('the state of the addresses is incomplete');
  }
  const states = addresses.map((address, index) =>
    stateOf(address, answers.slice(index * READS.length, (index + 1) * READS.length)),
  );
  return { block, states: states.filter((state) => state !== null) };
}

export type DeuroFrankencoinAccountsDependencies = EvmAccountDependencies & {
  states: DeuroFrankencoinAccountsStore;
  /** Takes the share of the history: for the wallets that are not open. */
  restProvider: Pick<EvmProvider, 'read'>;
  /** More wallets that are not open may be left to read. */
  onMore(): void;
};

/**
 * Keeps what the contracts of the feature `dEUROFrankencoin` hold of each EVM address (docs/sync-service.md, "EVM
 * networks"): the allowances, whether and since when FPS can be redeemed, and the savings. A stored head and an address
 * that is new, opened or asked for start a run (`eventRaised`). It reads the open wallets at once and as a whole, then at
 * most one batch of the others: those never read, and those whose balances changed.
 *
 * The interval is the safety net of these events. When it finds an open wallet to read although no event came since the
 * last complete run, one was lost, and the job says so.
 */
export class DeuroFrankencoinAccountsJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = ACCOUNTS_INTERVAL_MS;
  /** The events so far, and how many of them the last complete run knew at its start; null when the last one was none. */
  private events = 0;
  private eventsRead: number | null = null;
  /** The last address of the batch of the wallets that are not open. */
  private restAfter = '';

  constructor(private readonly deps: DeuroFrankencoinAccountsDependencies) {
    this.name = `evm.${deps.network.id}.deuro-frankencoin-accounts`;
  }

  /** A head was stored, or wallet-api told of an address. The caller triggers the run. */
  eventRaised(): void {
    this.events += 1;
  }

  run(): Promise<void> {
    const { events, eventsRead } = this;
    this.eventsRead = null;
    return untilStopped(this.deps, async () => {
      const head = await this.head();
      if (head === null) {
        return;
      }
      const { found, failed } = await this.readOpen(head);
      // Compared with the count of now: an event that came while the run was in flight was not lost.
      if (found > 0 && this.events === eventsRead) {
        this.deps.log.warn('evm account state event missed', { job: this.name, addresses: found });
      }
      // An address that failed is found again without an event, so the next run cannot judge.
      this.eventsRead = failed > 0 ? null : events;
      await this.readRest(head);
    });
  }

  /**
   * Reads the addresses of the accounts that asked for these reloads, and answers which of the reloads may end: all but
   * those whose address could not be read at the stored head or later. An account without an address waits for nothing.
   */
  async reload(keys: readonly string[]): Promise<string[]> {
    const asked = await this.deps.states.reloads(keys);
    const left = new Set(asked.flatMap(({ address }) => address ?? []));
    if (left.size > 0) {
      await untilStopped(this.deps, async () => {
        const head = await this.head();
        const addresses = [...left];
        for (let at = 0; head !== null && at < addresses.length; at += ADDRESSES_PER_READ) {
          const read = await this.read(this.deps.provider, head, addresses.slice(at, at + ADDRESSES_PER_READ));
          read.forEach((address) => left.delete(address));
        }
      });
    }
    const open = new Set(asked.filter(({ address }) => left.has(address)).map(({ key }) => key));
    return keys.filter((key) => !open.has(key));
  }

  private head(): Promise<EvmBlock | null> {
    return this.deps.store.head(this.deps.network.id);
  }

  /** How many open wallets were to read, and how many of them could not be. */
  private async readOpen(head: EvmBlock): Promise<{ found: number; failed: number }> {
    const count = { found: 0, failed: 0 };
    let after = '';
    for (;;) {
      const addresses = await this.deps.states.openAddresses(head, { after, limit: ADDRESSES_PER_READ });
      if (addresses.length === 0) {
        return count;
      }
      const read = await this.read(this.deps.provider, head, addresses);
      count.found += addresses.length;
      count.failed += addresses.length - read.length;
      after = addresses.at(-1);
    }
  }

  private async readRest(head: EvmBlock): Promise<void> {
    const page = { after: this.restAfter, limit: ADDRESSES_PER_READ };
    const addresses = await this.deps.states.outdatedAddresses(page);
    if (addresses.length > 0) {
      await this.read(this.deps.restProvider, head, addresses);
    }
    // After the last one the next run begins again with the first.
    const isFull = addresses.length === ADDRESSES_PER_READ;
    this.restAfter = isFull ? addresses.at(-1) : '';
    if (isFull) {
      this.deps.onMore();
    }
  }

  /** Reads and stores these addresses; answers those that could be read. The others keep what is stored of them. */
  private async read(provider: Pick<EvmProvider, 'read'>, head: EvmBlock, addresses: readonly Hex[]): Promise<Hex[]> {
    const { block, states } = await readAccountStates(provider, addresses);
    if (block.height < head.height) {
      throw new EvmHeadMissing();
    }
    await this.deps.states.save(block, states);
    if (states.length < addresses.length) {
      const failed = addresses.length - states.length;
      this.deps.log.warn('evm account state not readable', { job: this.name, addresses: failed });
    }
    return states.map(({ address }) => address);
  }
}
