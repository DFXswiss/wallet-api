import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import type { TransactionConfirmations } from '../../../../src/bitcoin/transaction-confirmations';
import type { EvmPayment } from '../../../../src/evm/evm-api.types';
import type { Hex } from '../../../../src/evm/evm-hex';
import { EVM_NETWORKS, EvmNetworkId } from '../../../../src/evm/evm-networks';
import { EvmPaymentStore } from '../../../../src/evm/evm-payment.store';
import { EvmPayments } from '../../../../src/evm/evm-payments';
import { EvmReadStore } from '../../../../src/evm/evm-read.store';
import type { SyncDatabase } from '../../../../src/sync/database';
import { EvmEstimatesJob } from '../../../../src/sync/evm/evm-estimates.job';
import { createEvmProvider } from '../../../../src/sync/evm/evm-module';
import { EvmPaymentSyncStore } from '../../../../src/sync/evm/evm-payment-store';
import type { EvmProvider } from '../../../../src/sync/evm/evm-provider';
import { TestKey, startSimulator, unlimitedBudget } from '../../../evm/support/evm.fixtures';
import { accountJobs, databaseStores } from './accounts.fixtures';
import { paymentJobs } from './payment-jobs.fixtures';

/** What the device does: signs exactly the transaction a prepared payment names. */
export function signPayment(key: TestKey, { network, signing }: EvmPayment): Hex {
  const { transaction } = signing;
  const [maxFee, priorityFee] =
    transaction.type === 'legacy'
      ? [transaction.gasPrice, transaction.gasPrice]
      : [transaction.maxFeePerGas, transaction.maxPriorityFeePerGas];
  return key.sign(network, {
    to: transaction.to.toLowerCase() as Hex,
    value: BigInt(transaction.value),
    data: transaction.data,
    nonce: transaction.nonce,
    gasLimit: BigInt(transaction.gasLimit),
    maxFee: BigInt(maxFee),
    priorityFee: BigInt(priorityFee),
  });
}

/** The code a route would answer; `ok` without a refusal. */
export const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'ok',
    (error) => {
      if (error instanceof HttpException) {
        return (error.getResponse() as { code: string }).code;
      }
      throw error;
    },
  );

/** As a client does: a request another one of the address keeps waiting is made again. */
export async function patiently<T>(work: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await work();
    } catch (error) {
      const code = error instanceof HttpException ? (error.getResponse() as { code?: string }).code : null;
      if (code !== 'SpendLockBusy') {
        throw error;
      }
    }
  }
}

/** The payments as the routes call them; `check` is the confirmation, which the switch of its feature leaves out. */
export function paymentsOf(
  source: DataSource,
  check: TransactionConfirmations['check'] = async () => null,
): EvmPayments {
  return new EvmPayments(
    new EvmPaymentStore(source),
    new EvmReadStore(source),
    { check } as TransactionConfirmations,
    { get: () => 'dev' } as unknown as ConfigService,
  );
}

/**
 * One network with everything that sends: the jobs of the account data and the three of the payments against the
 * simulator. `fake` replaces what the provider answers the three, and can be set at any time.
 */
export function paymentNetwork(
  id: EvmNetworkId,
  started: Awaited<ReturnType<typeof startSimulator>>,
  db: SyncDatabase,
) {
  const fake: Partial<EvmProvider> = {};
  const network = EVM_NETWORKS[id];
  const real = createEvmProvider(network, { kind: 'simulator', origin: started.origin }, 'payment', unlimitedBudget());
  const provider = new Proxy(real, {
    get: (target, name: keyof EvmProvider) => fake[name] ?? (target[name] as () => unknown).bind(target),
  });
  let silent: Hex | null = null;
  const jobs = accountJobs(id, started, databaseStores(db), {
    wrap: (inner): EvmProvider =>
      Object.assign(Object.create(inner), {
        balances: async (...query: Parameters<EvmProvider['balances']>) => {
          const answer = [...(await inner.balances(...query))];
          const heard = (tokens: ReadonlyMap<Hex, bigint | null>) =>
            new Map([...tokens].map(([contract, amount]) => [contract, contract === silent ? null : amount]));
          return new Map(answer.map(([address, { native, tokens }]) => [address, { native, tokens: heard(tokens) }]));
        },
      }),
  });
  const { metrics, log, state } = jobs;
  const store = new EvmPaymentSyncStore(db);
  /** When each job wanted to be woken, in milliseconds. */
  const wakes = { estimates: [] as number[], broadcast: [] as number[], follow: [] as number[] };
  const deps = {
    network,
    chainId: network.simulatedChainId,
    store,
    provider,
    isConfirmed: () => state.confirmed,
    metrics,
    log,
  };
  /** The time the job of the estimates sees, which stands still until a test moves it. */
  const time = { ms: 0 };
  let isWoken = false;
  const estimator = new EvmEstimatesJob({
    ...deps,
    now: () => time.ms,
    wake: {
      in: (ms: number) => {
        wakes.estimates.push(ms);
        isWoken ||= ms <= 0;
      },
    },
  });
  const estimates = {
    time,
    listening: () => estimator.listening(),
    /** Runs the job until all it started is over and nothing wakes it at once anymore. */
    async run(): Promise<void> {
      do {
        isWoken = false;
        await estimator.run();
        await estimator.flights.landed();
        estimator.flights.rethrow();
      } while (isWoken);
    },
  };
  /** What sends and follows the payments, as one service runs it; each call is another service on the same payments. */
  const service = () => paymentJobs(deps, databaseStores(db).store, (job, ms) => void wakes[job].push(ms));
  const broadcast = service();
  const chain = started.simulator.chain(id);
  return {
    id,
    chain,
    fake,
    real,
    store,
    metrics,
    log,
    state,
    wakes,
    estimates,
    broadcast,
    service,
    head: jobs.head,
    /** The contract of a token that does not answer to the read of an address from now on; null for none. */
    silence: (contract: Hex | null) => void (silent = contract),
    /** One round as the service runs it after a new head. */
    async round() {
      await jobs.head.run();
      await jobs.changes.run();
      await jobs.compare();
      await broadcast.run();
    },
    /** New blocks whose addresses are not read: only the head and what follows a payment. */
    async mine(blocks: number) {
      chain.mine(blocks);
      await jobs.head.run();
      await broadcast.run();
    },
    count: (result: string) => metrics.get('wallet_sync_evm_payments_total', { network: id, result }) ?? 0,
  };
}
