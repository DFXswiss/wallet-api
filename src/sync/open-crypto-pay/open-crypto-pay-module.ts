import type { WalletEnvironment } from '../../config/environment';
import { LNURL_LOCAL_ORIGINS_VARIABLE, LnurlHostList } from '../../config/lnurl-hosts';
import { readWalletFamilies } from '../../config/wallet-families';
import { readWalletFeatures } from '../../config/wallet-features';
import { WalletNetwork, effectiveWalletNetworks, readWalletNetworks } from '../../config/wallet-networks';
import { OPEN_CRYPTO_PAY_CHANNEL } from '../../migrations/1799552160000-OpenCryptoPay';
import {
  OPEN_CRYPTO_PAY_METHODS,
  openCryptoPayBitcoin,
  openCryptoPayMethod,
  openCryptoPayMethods,
} from '../../open-crypto-pay/open-crypto-pay';
import { OUTGOING_CHANNEL } from '../bitcoin/outgoing-store';
import { switchesOf } from '../config';
import {
  DEFAULT_LISTEN_OPTIONS,
  DatabaseListener,
  ListenClientFactory,
  ListenOptions,
  pgListenClient,
} from '../database-listener';
import { LNURL_TIMEOUT_MS, LnurlClient } from '../lnurl/lnurl-client';
import type { LnurlGetJson } from '../lnurl/lnurl-resolver';
import { FetchLike } from '../prices/http-json';
import type { SyncModuleFactory } from '../sync-app';
import { activate, handOver, resolveOffer } from './open-crypto-pay-resolver';
import { DueHandover, OpenCryptoPaySyncStore } from './open-crypto-pay-store';

export const OPEN_CRYPTO_PAY_JOBS = {
  payments: 'openCryptoPay.payments',
  handovers: 'openCryptoPay.handovers',
  purge: 'openCryptoPay.purge',
} as const;

export const OPEN_CRYPTO_PAY_SYNC_LIMITS = {
  /** How often the jobs look for work besides the notifications. */
  intervalMs: 2_000,
  /** Links read, ways activated and transactions handed over in one run, each at the same time. */
  batch: 10,
  /** A link not read, or a way not activated, for longer ends `unreachable`. */
  timeoutMs: 60_000,
  /** A transaction taken for its hand-over is not taken again for this long: longer than its request may take. */
  leaseMs: 2 * LNURL_TIMEOUT_MS,
  /** The pause after a hand-over without a known outcome: doubled each time, up to the longest. */
  retryMs: 5_000,
  maxRetryMs: 60_000,
  /** Payments without a transaction are kept this long, then removed. */
  keepMs: 24 * 60 * 60 * 1000,
  purgeIntervalMs: 60 * 60 * 1000,
} as const;

/** The ways the provider activates and broadcasts; the others go through an LNURL lookup (src/sync/lnurl). */
const HANDOVER_METHOD_IDS = OPEN_CRYPTO_PAY_METHODS.filter(({ flow }) => flow === 'handover').map(({ id }) => id);

export type OpenCryptoPayModuleDependencies = {
  /** Whether the jobs run in the environment ({@link openCryptoPayOn}); tests pass their own. */
  enabled?: (switches: WalletEnvironment, environment: WalletEnvironment) => boolean;
  fetch?: FetchLike;
  listenClient?: ListenClientFactory;
  listenOptions?: ListenOptions;
  now?: () => number;
};

/**
 * Whether a network is effective, as the endpoints decide it (`WalletNetworks.isEffective`): the families and features
 * of `switches`, on `loc` those of its test profile, and the networks of the environment itself.
 */
function effectiveNetwork(switches: WalletEnvironment, environment: WalletEnvironment) {
  const effective = effectiveWalletNetworks({
    switches: readWalletNetworks(environment),
    families: readWalletFamilies(switches),
    features: readWalletFeatures(switches),
    environment,
  });
  return (network: WalletNetwork) => effective[network];
}

/** The feature `openCryptoPay` is on, and at least one network that can pay a link is effective. */
export function openCryptoPayOn(switches: WalletEnvironment, environment: WalletEnvironment = switches): boolean {
  const effective = effectiveNetwork(switches, environment);
  return (
    readWalletFeatures(switches).openCryptoPay &&
    openCryptoPayMethods(openCryptoPayBitcoin(effective)).some(({ network }) => effective(network))
  );
}

/** The pause before the next hand-over after `attempts` of them. */
export function handoverRetryMs(attempts: number): number {
  const { retryMs, maxRetryMs } = OPEN_CRYPTO_PAY_SYNC_LIMITS;
  return Math.min(maxRetryMs, retryMs * 2 ** Math.min(attempts - 1, 10));
}

/**
 * OpenCryptoPay in the sync service (README.md, "OpenCryptoPay"): it reads the links the endpoints stored, activates the
 * chosen way where the provider has to, and hands a signed transaction to the provider, which broadcasts it; this
 * service never does (`OutgoingStore.sendNext`). Every request goes to a host of the environment's list, without a login
 * and without payer data. Off (no jobs, no listener, no request) while {@link openCryptoPayOn} is false.
 */
export function openCryptoPayModule(deps: OpenCryptoPayModuleDependencies = {}): SyncModuleFactory {
  return ({ env, config, db, metrics, log, trigger }) => {
    if (!(deps.enabled ?? openCryptoPayOn)(switchesOf(config), config.environment)) {
      return { jobs: [] };
    }
    const bitcoin = openCryptoPayBitcoin(effectiveNetwork(switchesOf(config), config.environment));
    const limits = OPEN_CRYPTO_PAY_SYNC_LIMITS;
    const hosts = LnurlHostList.forEnvironment(config.environment, env[LNURL_LOCAL_ORIGINS_VARIABLE]);
    const client = new LnurlClient(hosts, deps.fetch);
    const getJson: LnurlGetJson = (url) => client.getJson(url);
    const store = new OpenCryptoPaySyncStore(db);
    const now = deps.now ?? Date.now;
    const listener = new DatabaseListener(
      config.databaseUrl,
      log,
      metrics,
      deps.listenOptions ?? DEFAULT_LISTEN_OPTIONS,
      deps.listenClient ?? pgListenClient,
    );
    listener.on(OPEN_CRYPTO_PAY_CHANNEL, () => trigger(OPEN_CRYPTO_PAY_JOBS.payments));
    listener.on(OUTGOING_CHANNEL, () => trigger(OPEN_CRYPTO_PAY_JOBS.handovers));

    const readLink = async ({ id, link }: { id: string; link: string }) => {
      const result = await resolveOffer(getJson, new URL(link), now());
      if (result === 'retry') {
        return;
      }
      await ('ok' in result ? store.offered(id, result.ok) : store.notOffered(id, result.failed));
    };

    const handOverOne = async (row: DueHandover) => {
      const outcome = await handOver(
        (url) => client.handOver(url),
        row.offer,
        // The outbox holds Bitcoin transactions only.
        openCryptoPayMethod(HANDOVER_METHOD_IDS[0], bitcoin),
        row,
        row.previousSentAt === null,
      );
      await store.handedOver(row, outcome, handoverRetryMs(row.attempts));
      if (outcome.kind !== 'accepted') {
        log.warn('OpenCryptoPay hand-over without acceptance', { txid: row.txid, outcome: outcome.kind });
      }
    };

    return {
      jobs: [
        {
          name: OPEN_CRYPTO_PAY_JOBS.payments,
          intervalMs: limits.intervalMs,
          run: async () => {
            await store.expire(HANDOVER_METHOD_IDS, limits.timeoutMs);
            const [links, chosen] = await Promise.all([
              store.pending(limits.batch),
              store.selected(HANDOVER_METHOD_IDS, limits.batch),
            ]);
            await Promise.all([
              ...links.map(readLink),
              ...chosen.map(async (payment) => {
                const method = openCryptoPayMethod(payment.methodId, bitcoin);
                const result = await activate(getJson, payment.offer, method, now());
                if (result !== 'retry') {
                  await store.activated(payment, 'ok' in result ? { activation: result.ok } : { error: result.failed });
                }
              }),
            ]);
          },
        },
        {
          name: OPEN_CRYPTO_PAY_JOBS.handovers,
          intervalMs: limits.intervalMs,
          run: async () => {
            const running: Promise<void>[] = [];
            const failures: unknown[] = [];
            // Attached at once: a hand-over may fail while the next one is taken, and nobody waits for it yet.
            const keep = (error: unknown): undefined => {
              failures.push(error);
              return undefined;
            };
            while (running.length < limits.batch) {
              const row = await store.takeHandover(limits.leaseMs).catch(keep);
              if (!row) {
                break;
              }
              running.push(handOverOne(row).catch(keep));
            }
            // Also after a failure every hand-over that began ends first. The job runner logs the first failure.
            await Promise.all(running);
            failures.slice(1).forEach((error) => log.error('OpenCryptoPay hand-over failed', { error }));
            if (failures.length > 0) {
              throw failures[0];
            }
          },
        },
        {
          name: OPEN_CRYPTO_PAY_JOBS.purge,
          intervalMs: limits.purgeIntervalMs,
          run: () => store.purge(limits.keepMs),
        },
      ],
      start: async () => {
        listener.start();
      },
      stop: async () => {
        await listener.stop();
      },
    };
  };
}
