import type { EvmAccountStore } from '../../../../src/sync/evm/evm-account-store';
import { EvmBroadcastJob } from '../../../../src/sync/evm/evm-broadcast.job';
import type { EvmPaymentDependencies } from '../../../../src/sync/evm/evm-estimates.job';
import { EvmFollowJob } from '../../../../src/sync/evm/evm-follow.job';

export type PaymentJob = 'broadcast' | 'follow';

/**
 * The two jobs that send and follow payments, as one service runs them: each wakes itself and the other one. Only what
 * is due at once wakes here; `onWake` is told every moment a job asked for.
 */
export function paymentJobs(
  deps: Omit<EvmPaymentDependencies, 'wake'>,
  heads: Pick<EvmAccountStore, 'head'>,
  onWake: (job: PaymentJob, ms: number) => void = () => undefined,
) {
  const woken = new Set<PaymentJob>();
  const wakeOf = (job: PaymentJob) => ({
    in: (ms: number) => {
      onWake(job, ms);
      if (ms <= 0) {
        woken.add(job);
      }
    },
  });
  const sender = new EvmBroadcastJob({ ...deps, wake: wakeOf('broadcast'), onSent: () => void woken.add('follow') });
  const follower = new EvmFollowJob({
    ...deps,
    wake: wakeOf('follow'),
    heads,
    onLost: () => void woken.add('broadcast'),
  });
  const jobs = { broadcast: sender, follow: follower };
  const flights = { broadcast: [sender.flights], follow: [follower.nonces.flights, follower.flights] };

  /** Runs these jobs until all they started is over and nothing wakes them anymore. */
  async function quiet(names: readonly PaymentJob[]): Promise<void> {
    names.forEach((name) => woken.add(name));
    while (names.some((name) => woken.has(name))) {
      for (const name of names) {
        if (woken.delete(name)) {
          await jobs[name].run();
          for (const open of flights[name]) {
            await open.landed();
            open.rethrow();
          }
        }
      }
    }
  }

  return {
    sender,
    follower,
    run: () => quiet(['broadcast', 'follow']),
    /** The following alone, whatever the sending waits for. */
    follow: () => quiet(['follow']),
  };
}
