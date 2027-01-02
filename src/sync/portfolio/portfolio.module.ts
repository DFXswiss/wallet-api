import { createHash } from 'node:crypto';
import type { WalletEnvironment } from '../../config/environment';
import { readWalletFamilies } from '../../config/wallet-families';
import { readWalletFeatures } from '../../config/wallet-features';
import { effectiveWalletNetworks, readWalletNetworks } from '../../config/wallet-networks';
import {
  WAYSTONE_PORTFOLIO_CHANNEL,
  WAYSTONE_PORTFOLIO_CHECK_CHANNEL,
} from '../../migrations/1799581500000-WaystonePortfolio';
import { sparkHoldings } from '../spark/spark-portfolio-source';
import { PORTFOLIO_STALE_AFTER_MS } from '../../portfolio/portfolio-model';
import { syncedBitcoinBlockchains } from '../bitcoin/bitcoin-config';
import { Env, integerVariable, switchesOf } from '../config';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, ListenClientFactory, pgListenClient } from '../database-listener';
import { fiatRateJob } from '../dfx/dfx-fiat-jobs';
import { fiatHoldings } from '../dfx/fiat-portfolio-source';
import type { Queryable } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { TransactionalDb } from '../prices/price-writer';
import type { SyncModuleFactory } from '../sync-app';
import {
  WaystonePortfolioDeadline,
  WaystonePortfolioDeadlineOptions,
  waystonePortfolioDeadline,
} from '../waystone/waystone-portfolio-deadline';
import {
  WaystonePortfolioNet,
  WaystonePortfolioNetOptions,
  waystonePortfolioNet,
} from '../waystone/waystone-portfolio-net';
import { waystoneHoldings, waystoneTime } from '../waystone/waystone-portfolio-source';
import { TipState, bitcoinHoldings, readTips } from './bitcoin-portfolio-source';
import { HoldingInput, computePortfolio, seriesVersions } from './portfolio-series';
import { PortfolioStore } from './portfolio-store';

export const PORTFOLIO_JOB = 'portfolio';

/** Accounts one run computes at most; with more due, the job runs again right after the run. */
export const PORTFOLIO_BATCH = 100;

/**
 * The longest interval of the job: the routes answer an account `stale` once the job has not looked at it for
 * `PORTFOLIO_STALE_AFTER_MS`, which allows four missed runs, so a healthy job never makes an account stale.
 */
export const PORTFOLIO_MAX_INTERVAL_SECONDS = PORTFOLIO_STALE_AFTER_MS / 4 / 1000;

/** The interval of the fiat rate job `dfx.fiat-rates` while the fiat balances are part of the portfolio. */
export const FIAT_RATES_INTERVAL_MS = 60_000;

/**
 * What the job needs: its interval, the accounts per run, the blockchains the sync service syncs, and `fiat`: whether
 * the fiat balances of the linked DFX account are holdings of the portfolio (absent: no).
 */
export type PortfolioJobConfig = {
  intervalMs: number;
  batch: number;
  blockchains: readonly string[];
  fiat?: boolean;
  /** Whether the account's Spark wallet (Lightning) is a holding of the portfolio (absent: no). */
  spark?: boolean;
  /** Whether the account's live address of the Waystone test network is a holding of the portfolio (absent: no). */
  waystone?: boolean;
};

export type PortfolioSyncConfig = { enabled: false } | ({ enabled: true } & PortfolioJobConfig);

/** Whether the fiat balances are part of the portfolio: while the features `fiatBalances` and `dfxHistory` are on. */
const fiatOf = (environment: WalletEnvironment): boolean => {
  const features = readWalletFeatures(environment);
  return features.fiatBalances && features.dfxHistory;
};

/** Whether the network `Waystone` is effective, by the one rule of wallet-api: its switch and its feature. */
const waystoneOf = (environment: WalletEnvironment, switches: WalletEnvironment): boolean =>
  effectiveWalletNetworks({
    switches: readWalletNetworks(environment),
    families: readWalletFamilies(switches),
    features: readWalletFeatures(switches),
    environment,
  }).Waystone;

/**
 * Reads the configuration of the portfolio job. It runs only while the feature `portfolioHistory` of the environment
 * is on (src/config/environments/<env>.ts); `SYNC_PORTFOLIO_INTERVAL_SECONDS` sets its interval (default and at most 30 s).
 * It values the blockchains the sync service syncs (`SYNC_BITCOIN_BLOCKCHAINS`), and the EUR and CHF balances of the
 * linked DFX account while the features `fiatBalances` and `dfxHistory` are on as well (`fiat`), the same switches the
 * fiat balance job runs with (src/sync/dfx/dfx-fiat-config.ts), and the account's Spark wallet while the spark family
 * is on (`spark`, `walletFamilies.spark`), and the account's live address of the Waystone test network while that network
 * is effective (`waystone`).
 */
export function readPortfolioSyncConfig(
  env: Env,
  environment: WalletEnvironment,
  enabled: (environment: WalletEnvironment) => boolean = (name) => readWalletFeatures(name).portfolioHistory,
  fiat: (environment: WalletEnvironment) => boolean = fiatOf,
  /** The environment of the switch file (`switchesOf`); `environment` keeps deciding the blockchains. */
  switches: WalletEnvironment = environment,
  spark: (environment: WalletEnvironment) => boolean = (name) => readWalletFamilies(name).spark,
): PortfolioSyncConfig {
  if (!enabled(switches)) {
    return { enabled: false };
  }
  const intervalMs =
    integerVariable(env, 'SYNC_PORTFOLIO_INTERVAL_SECONDS', 30, 5, PORTFOLIO_MAX_INTERVAL_SECONDS) * 1000;
  const blockchains = syncedBitcoinBlockchains(env, environment);
  return {
    enabled: true,
    intervalMs,
    batch: PORTFOLIO_BATCH,
    blockchains,
    fiat: fiat(switches),
    spark: spark(switches),
    waystone: waystoneOf(environment, switches),
  };
}

/** What the job reads per account of the chain: the Bitcoin on-chain holdings (the fiat ones come with `fiat`). */
export type HoldingReader = (
  db: Parameters<typeof bitcoinHoldings>[0],
  walletAccountId: string,
  tips: ReadonlyMap<string, TipState>,
  blockchains: ReadonlySet<string>,
) => Promise<HoldingInput[]>;

const sha256 = (parts: readonly string[]) => createHash('sha256').update(parts.join('\n')).digest('hex');

/**
 * The portfolio job (docs/sync-service.md, "Portfolio"). Each run reads the prices and the chain tips once, then the
 * key of every account's inputs in one query. An account whose key (with the first price of each series and its prices
 * at the grid times, the tips, and the current 15-minute step of the grid) is the one stored is only marked as
 * checked; the others are computed again, those never computed first, then the ones checked longest ago, at most
 * `batch` per run, each in a database transaction of its own that sees one snapshot of its rows. A portfolio whose
 * account has no wallet any more is deleted. The current prices are not part of the key: when they change, the run
 * revalues the current values of all accounts in SQL (`PortfolioStore.revalue`) and recomputes no series.
 */
export function portfolioJob(
  db: TransactionalDb,
  config: PortfolioJobConfig,
  trigger: () => void,
  log: SyncLogger,
  readHoldings: HoldingReader = bitcoinHoldings,
  now: () => number = Date.now,
  /** The safety net of the event of Waystone; absent: a change without its notification is not logged. */
  net?: WaystonePortfolioNet,
  /** The timer for the end of the current state of Waystone; absent: only the interval finds that it ended. */
  deadline?: WaystonePortfolioDeadline,
): SyncJob {
  const fiat = config.fiat === true;
  const spark = config.spark === true;
  const waystone = config.waystone === true;
  const store = new PortfolioStore(db, { fiat, spark, waystone });
  const blockchains = new Set(config.blockchains);
  // The current prices the stored current values were last revalued with; unknown after a start.
  let revalued: string | undefined;
  return {
    name: PORTFOLIO_JOB,
    intervalMs: config.intervalMs,
    run: async () => {
      const started = now();
      const prices = await store.prices();
      const tips = await readTips(db, started);
      // The first price of a series or its price at a grid time, a new block or a tip that turns stale, the next step
      // of the grid, and another set of synced blockchains change every account.
      const globalKey = sha256([
        ...seriesVersions(prices.series, Math.floor(started / 1000)),
        ...[...tips].map(([chain, tip]) => `tip:${chain}:${tip.height}:${tip.hash}:${tip.current}`),
        `step:${Math.floor(started / 1000 / 900)}`,
        `blockchains:${[...blockchains].sort().join(',')}`,
      ]);
      // Before the keys, so the run reads every write whose mark it takes, and a state that ends from now on has its timer.
      await net?.judge(db);
      let looked = await deadline?.look();
      /**
       * Runs `work` in a transaction that sees one snapshot, with the time its Waystone balances are read for. When it finds
       * another state than the look of this run, the job runs once more after this run. The state changed in between, and a
       * check may have moved the end without this snapshot seeing it: told before the end, it finds the state of the look,
       * starts no run and replaces the timer. So whatever a run leaves stored either agrees with its look, from which on
       * the events find every other state, or is read again.
       */
      const inSnapshot = <T>(work: (tx: Queryable, waystoneAt?: string) => Promise<T>): Promise<T> =>
        db.transaction(async (tx) => {
          await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          const time = waystone ? await waystoneTime(tx) : undefined;
          if (time !== undefined && looked !== undefined && time.current !== looked) {
            looked = undefined;
            trigger();
          }
          return work(tx, time?.at);
        });
      const live = waystone
        ? await inSnapshot((tx, waystoneAt) => store.accountKeys(tx, started, waystoneAt))
        : await store.accountKeys(db, started);
      const stored = await store.storedAccounts();
      await store.remove(
        db,
        [...stored.keys()].filter((account) => !live.has(account)),
      );

      const current: string[] = [];
      const due: string[] = [];
      for (const [account, keys] of live) {
        (stored.get(account)?.inputsKey === sha256([globalKey, keys.inputsKey]) ? current : due).push(account);
      }
      await store.touch(current, started);
      due.sort((a, b) => (stored.get(a)?.checkedAt.getTime() ?? -1) - (stored.get(b)?.checkedAt.getTime() ?? -1));

      for (const account of due.slice(0, config.batch)) {
        await inSnapshot(async (tx, waystoneAt) => {
          // The fiat balances count as current or stale at the time of the run, as in its keys.
          const keys = await store.accountKeysOf(tx, account, started, waystoneAt);
          if (!keys) {
            await store.remove(tx, [account]);
            return;
          }
          const at = now();
          const inputsKey = sha256([globalKey, keys.inputsKey]);
          const inputs: HoldingInput[] = await readHoldings(tx, account, tips, blockchains);
          if (fiat) {
            inputs.push(...(await fiatHoldings(tx, account, started)));
          }
          if (spark) {
            inputs.push(...(await sparkHoldings(tx, account)));
          }
          if (waystoneAt !== undefined) {
            inputs.push(...(await waystoneHoldings(tx, account, waystoneAt)));
          }
          // With the same wallets as stored, a holding computed before that syncs again (a reorg, an address back to
          // pending or in error, a descriptor scanned again after its gap grew) is no initial synchronization: its
          // stored portfolio stays until its wallets are synced again, and every synced holding of the account is marked
          // stale, since none of them is computed meanwhile (one still syncing stays so). A new wallet syncs from the
          // start. A holding with an address refused for its long history never syncs again while the address stays:
          // the account is computed with that holding syncing, so the other holdings stay current.
          const states = await store.holdingStates(tx, account, keys.walletsKey);
          const resyncing = inputs.some(
            (input) =>
              input.data === null &&
              input.refused !== true &&
              (states.get(`${input.assetId}|${input.source}`) ?? 'syncing') !== 'syncing',
          );
          if (resyncing) {
            await store.keepResyncing(tx, account, inputsKey, at);
            return;
          }
          const time = Math.floor(at / 1000);
          // The time up to which the computed values are known current: the computation, or the last confirmation of a
          // chain tip that is behind, or the last sync of fiat balances or of a Waystone balance that is stale, whichever
          // is earliest.
          const syncedAt = Math.min(at, ...inputs.map((input) => input.data?.currentAt ?? at));
          const portfolio = computePortfolio(inputs, prices, time);
          await store.save(tx, account, portfolio, { ...keys, inputsKey }, { time, now: at, syncedAt });
        });
      }
      // The current prices alone revalue the current values of every account, once per change of a price.
      const quotes = JSON.stringify(prices.quoteRows);
      if (quotes !== revalued) {
        await store.revalue(prices.quoteRows);
        revalued = quotes;
      }
      if (due.length > config.batch) {
        log.info('portfolio backlog', { due: due.length, batch: config.batch });
        trigger();
      }
    },
  };
}

/**
 * The portfolio part of the sync service: one job while the feature `portfolioHistory` is on, none while it is off
 * (the tables then stay as they are, and the routes answer 403). While the fiat balances are part of the portfolio
 * (`fiat`), it also runs the fiat rate job `dfx.fiat-rates`, which derives the value of one EUR and one CHF from the
 * stored BTC prices, so the fiat holdings are valued like any other asset; without fiat holdings its rows would only
 * make every account due, so it does not run then. While the Waystone test network is part of it (`waystone`), the job
 * also runs at once when the database announces a change of one of its balances (`WAYSTONE_PORTFOLIO_CHANNEL`): the event
 * comes from the database and not from the Waystone job, which may run in a process of its own. It also runs at the moment
 * at which the balances become old because nobody checked the node or scanned for 60 s, by a timer every check sets again
 * (`WAYSTONE_PORTFOLIO_CHECK_CHANNEL`, {@link waystonePortfolioDeadline}). The interval of the job is then only the safety
 * net of these changes: one it finds without its event is logged ({@link waystonePortfolioNet}).
 */
export const portfolioModuleOf =
  (
    listenClient: ListenClientFactory = pgListenClient,
    options?: WaystonePortfolioNetOptions & WaystonePortfolioDeadlineOptions,
  ): SyncModuleFactory =>
  ({ env, config, db, metrics, log, trigger }) => {
    const portfolio = readPortfolioSyncConfig(env, config.environment, undefined, undefined, switchesOf(config));
    if (!portfolio.enabled) {
      return { jobs: [] };
    }
    const run = () => trigger(PORTFOLIO_JOB);
    if (!portfolio.waystone) {
      return { jobs: portfolioJobs(db, portfolio, run, log) };
    }
    const net = waystonePortfolioNet(log, options);
    const deadline = waystonePortfolioDeadline(db, log, run, options);
    const listener = new DatabaseListener(config.databaseUrl, log, metrics, DEFAULT_LISTEN_OPTIONS, listenClient);
    // Without a payload the listener has just connected: the run it starts catches up with what was sent meanwhile.
    listener.on(WAYSTONE_PORTFOLIO_CHANNEL, (payload) => {
      if (payload === undefined) {
        net.connected();
      } else {
        net.notified(WAYSTONE_PORTFOLIO_CHANNEL, payload);
      }
      run();
    });
    // After a connect the run above looks itself. A check starts no run, so its notification settles only its own mark.
    listener.on(WAYSTONE_PORTFOLIO_CHECK_CHANNEL, (payload) => {
      if (payload !== undefined) {
        net.notified(WAYSTONE_PORTFOLIO_CHECK_CHANNEL, payload);
        void deadline.checked();
      }
    });
    return {
      jobs: portfolioJobs(db, portfolio, run, log, net, deadline),
      start: async () => listener.start(),
      stop: async () => {
        net.stop();
        deadline.stop();
        await listener.stop();
      },
    };
  };

/** The module of the sync service; its listen client is taken at the start, like that of every other module. */
export const portfolioModule: SyncModuleFactory = (context) => portfolioModuleOf()(context);

/** The jobs of the module while the feature `portfolioHistory` is on: the portfolio job, and with `fiat` the rates. */
export function portfolioJobs(
  db: TransactionalDb,
  config: PortfolioJobConfig,
  trigger: () => void,
  log: SyncLogger,
  net?: WaystonePortfolioNet,
  deadline?: WaystonePortfolioDeadline,
): SyncJob[] {
  const job = portfolioJob(db, config, trigger, log, undefined, undefined, net, deadline);
  return config.fiat === true ? [job, fiatRateJob(db, FIAT_RATES_INTERVAL_MS)] : [job];
}
