import type { WalletEnvironment } from '../../config/environment';
import { LNURL_LOCAL_ORIGINS_VARIABLE, LnurlHostList } from '../../config/lnurl-hosts';
import { readWalletFamilies } from '../../config/wallet-families';
import { readWalletFeatures } from '../../config/wallet-features';
import { WalletNetwork, effectiveWalletNetworks, readWalletNetworks } from '../../config/wallet-networks';
import { EVM_NETWORKS, EvmNetworkId, evmChainId } from '../../evm/evm-networks';
import { EVM_OUTGOING_CHANNEL } from '../../evm/evm-payment';
import { OPEN_CRYPTO_PAY_CHANNEL } from '../../migrations/1799552160000-OpenCryptoPay';
import {
  BITCOIN_METHOD_ID,
  OPEN_CRYPTO_PAY_METHODS,
  OpenCryptoPayEvmAsset,
  OpenCryptoPayMethod,
  offeredWay,
  openCryptoPayBitcoin,
  openCryptoPayEvmNetworks,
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
import { DueEvmHandover, OpenCryptoPayEvmStore } from './open-crypto-pay-evm-store';
import {
  DFX_EVM_REFUSED_BEFORE_BROADCAST,
  EvmActivationChecks,
  activate,
  handOver,
  resolveOffer,
} from './open-crypto-pay-resolver';
import { DueHandover, OpenCryptoPaySyncStore, SelectedPayment } from './open-crypto-pay-store';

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

/**
 * The ways that go through an LNURL lookup (src/sync/lnurl). Every other one the provider activates and broadcasts:
 * Bitcoin, and each asset of the registry on an EVM network.
 */
const LOOKUP_METHOD_IDS = OPEN_CRYPTO_PAY_METHODS.filter(({ flow }) => flow === 'lnurlLookup').map(({ id }) => id);

/** The registry of the EVM networks that pay a link, as one run of the job read it. */
type EvmRegistry = readonly (OpenCryptoPayEvmAsset & { send: boolean })[];

/**
 * What the activation of an EVM way is checked against, from the registry of now and the environment; undefined when
 * the way cannot be paid here anymore: its network is off, or the registry does not send the asset it was offered with.
 */
export function evmActivationChecks(
  method: OpenCryptoPayMethod,
  registry: EvmRegistry,
  environment: WalletEnvironment,
): EvmActivationChecks | undefined {
  const asset = registry.find(({ id, send }) => id === method.id && send);
  if (!asset || asset.contract !== method.contract) {
    return undefined;
  }
  return {
    chainId: evmChainId(EVM_NETWORKS[asset.network], environment),
    contracts: registry.flatMap(({ network, contract }) => (network === asset.network && contract ? [contract] : [])),
  };
}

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

/** The EVM networks that pay a link in the environment ({@link openCryptoPayEvmNetworks}). */
function evmNetworksOf(switches: WalletEnvironment, environment: WalletEnvironment): EvmNetworkId[] {
  return openCryptoPayEvmNetworks(effectiveNetwork(switches, environment), environment);
}

/** The feature `openCryptoPay` is on, and at least one network that can pay a link is effective. */
export function openCryptoPayOn(switches: WalletEnvironment, environment: WalletEnvironment = switches): boolean {
  const effective = effectiveNetwork(switches, environment);
  return (
    readWalletFeatures(switches).openCryptoPay &&
    (openCryptoPayMethods(openCryptoPayBitcoin(effective)).some(({ network }) => effective(network)) ||
      evmNetworksOf(switches, environment).length > 0)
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
    const evmNetworks = evmNetworksOf(switchesOf(config), config.environment);
    const limits = OPEN_CRYPTO_PAY_SYNC_LIMITS;
    const hosts = LnurlHostList.forEnvironment(config.environment, env[LNURL_LOCAL_ORIGINS_VARIABLE]);
    const client = new LnurlClient(hosts, deps.fetch);
    const getJson: LnurlGetJson = (url) => client.getJson(url);
    const store = new OpenCryptoPaySyncStore(db);
    const evmStore = new OpenCryptoPayEvmStore(db);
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
    if (evmNetworks.length > 0) {
      listener.on(EVM_OUTGOING_CHANNEL, () => trigger(OPEN_CRYPTO_PAY_JOBS.handovers));
    }

    const readLink = async ({ id, link }: { id: string; link: string }, registry: EvmRegistry) => {
      const result = await resolveOffer(
        getJson,
        new URL(link),
        now(),
        registry.filter(({ send }) => send),
      );
      if (result === 'retry') {
        return;
      }
      await ('ok' in result ? store.offered(id, result.ok) : store.notOffered(id, result.failed));
    };

    const activateOne = async (payment: SelectedPayment, registry: EvmRegistry) => {
      const offered = payment.offer.methods.find(({ id }) => id === payment.methodId);
      const method = offered && offeredWay(offered, bitcoin);
      if (!method) {
        // The offer names no way the wallet serves under this id: nothing to ask the provider for.
        await store.activated(payment, { error: 'noMethod' });
        return;
      }
      const checks = method.family === 'evm' ? evmActivationChecks(method, registry, config.environment) : undefined;
      const result = await activate(getJson, payment.offer, method, now(), checks);
      if (result !== 'retry') {
        await store.activated(payment, 'ok' in result ? { activation: result.ok } : { error: result.failed });
      }
    };

    const handOverOne = async (row: DueHandover) => {
      const outcome = await handOver(
        (url) => client.handOver(url),
        row.offer,
        // This outbox holds Bitcoin transactions only.
        openCryptoPayMethod(BITCOIN_METHOD_ID, bitcoin),
        row,
        row.previousSentAt === null,
      );
      await store.handedOver(row, outcome, handoverRetryMs(row.attempts));
      if (outcome.kind !== 'accepted') {
        log.warn('OpenCryptoPay hand-over without acceptance', { txid: row.txid, outcome: outcome.kind });
      }
    };

    /** The provider names the method of an EVM network by the network; the refusals that prove anything are its own. */
    const handOverEvm = async (row: DueEvmHandover) => {
      const outcome = await handOver(
        (url) => client.handOver(url),
        row.offer,
        { method: row.network },
        row,
        row.previousSentAt === null,
        DFX_EVM_REFUSED_BEFORE_BROADCAST,
      );
      await evmStore.handedOver(row, outcome, handoverRetryMs(row.attempts));
      if (outcome.kind !== 'accepted') {
        // Neither the address nor the hash: both belong to a customer.
        log.warn('OpenCryptoPay hand-over without acceptance', { network: row.network, outcome: outcome.kind });
      }
    };

    return {
      jobs: [
        {
          name: OPEN_CRYPTO_PAY_JOBS.payments,
          intervalMs: limits.intervalMs,
          run: async () => {
            await store.expire(LOOKUP_METHOD_IDS, limits.timeoutMs);
            const [links, chosen] = await Promise.all([
              store.pending(limits.batch),
              store.selected(LOOKUP_METHOD_IDS, limits.batch),
            ]);
            // Read once for all of a run, and only when there is work and an EVM network pays a link here.
            const registry: EvmRegistry =
              evmNetworks.length > 0 && links.length + chosen.length > 0 ? await store.evmAssets(evmNetworks) : [];
            await Promise.all([
              ...links.map((link) => readLink(link, registry)),
              ...chosen.map((payment) => activateOne(payment, registry)),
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
            while (evmNetworks.length > 0 && running.length < limits.batch) {
              const row = await evmStore.take(evmNetworks, limits.leaseMs).catch(keep);
              if (!row) {
                break;
              }
              running.push(handOverEvm(row).catch(keep));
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
