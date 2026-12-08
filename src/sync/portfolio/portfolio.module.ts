import { createHash } from 'node:crypto';
import type { WalletEnvironment } from '../../config/environment';
import { readWalletFeatures } from '../../config/wallet-features';
import { PORTFOLIO_STALE_AFTER_MS } from '../../portfolio/portfolio-model';
import { Env, integerVariable } from '../config';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { TransactionalDb } from '../prices/price-writer';
import type { SyncModuleFactory } from '../sync-app';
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

export type PortfolioSyncConfig = { enabled: false } | { enabled: true; intervalMs: number; batch: number };

/**
 * Reads the configuration of the portfolio job. It runs only while the feature `portfolioHistory` of the environment
 * is on (src/config/environments/<env>.ts); `SYNC_PORTFOLIO_INTERVAL_SECONDS` sets its interval (default and at most 30 s).
 */
export function readPortfolioSyncConfig(
  env: Env,
  environment: WalletEnvironment,
  enabled: (environment: WalletEnvironment) => boolean = (name) => readWalletFeatures(name).portfolioHistory,
): PortfolioSyncConfig {
  if (!enabled(environment)) {
    return { enabled: false };
  }
  const intervalMs =
    integerVariable(env, 'SYNC_PORTFOLIO_INTERVAL_SECONDS', 30, 5, PORTFOLIO_MAX_INTERVAL_SECONDS) * 1000;
  return { enabled: true, intervalMs, batch: PORTFOLIO_BATCH };
}

/** What the job reads per account: the holdings of every source (Bitcoin on-chain today). */
export type HoldingReader = (
  db: Parameters<typeof bitcoinHoldings>[0],
  walletAccountId: string,
  tips: ReadonlyMap<string, TipState>,
) => Promise<HoldingInput[]>;

const sha256 = (parts: readonly string[]) => createHash('sha256').update(parts.join('\n')).digest('hex');

/**
 * The portfolio job (docs/sync-service.md, "Portfolio"). Each run reads the prices and the chain tips once, then the
 * key of every account's inputs in one query. An account whose key (with the series prices at the grid times, the
 * tips, and the current 15-minute step of the grid) is the one stored is only marked as checked; the others are
 * computed again, those never computed first, then the ones checked longest ago, at most `batch` per run, each in a
 * database transaction of its own that sees one snapshot of its rows. A portfolio whose account has no wallet any more
 * is deleted. The current prices are not part of the key: when they change, the run revalues the current values of all
 * accounts in SQL (`PortfolioStore.revalue`) and recomputes no series.
 */
export function portfolioJob(
  db: TransactionalDb,
  config: { intervalMs: number; batch: number },
  trigger: () => void,
  log: SyncLogger,
  readHoldings: HoldingReader = bitcoinHoldings,
  now: () => number = Date.now,
): SyncJob {
  const store = new PortfolioStore(db);
  // The current prices the stored current values were last revalued with; unknown after a start.
  let revalued: string | undefined;
  return {
    name: PORTFOLIO_JOB,
    intervalMs: config.intervalMs,
    run: async () => {
      const started = now();
      const prices = await store.prices();
      const tips = await readTips(db, started);
      // A series price at a grid time, a new block or a tip that turns stale, and the next step of the grid change
      // every account.
      const globalKey = sha256([
        ...seriesVersions(prices.series, Math.floor(started / 1000)),
        ...[...tips].map(([chain, tip]) => `tip:${chain}:${tip.height}:${tip.hash}:${tip.current}`),
        `step:${Math.floor(started / 1000 / 900)}`,
      ]);
      const live = await store.accountKeys();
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
        await db.transaction(async (tx) => {
          await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          const keys = await store.accountKeysOf(tx, account);
          if (!keys) {
            await store.remove(tx, [account]);
            return;
          }
          const at = now();
          const inputsKey = sha256([globalKey, keys.inputsKey]);
          const inputs = await readHoldings(tx, account, tips);
          // With the same wallets as stored, a holding computed before that syncs again (a reorg, an address back to
          // pending or in error, a descriptor scanned again after its gap grew) is no initial synchronization: its
          // stored portfolio stays until its wallets are synced again, and every synced holding of the account is marked
          // stale, since none of them is computed meanwhile (one still syncing stays so). A new wallet syncs from the
          // start.
          const states = await store.holdingStates(tx, account, keys.walletsKey);
          const resyncing = inputs.some(
            (input) =>
              input.data === null && (states.get(`${input.assetId}|${input.source}`) ?? 'syncing') !== 'syncing',
          );
          if (resyncing) {
            await store.keepResyncing(tx, account, inputsKey, at);
            return;
          }
          const time = Math.floor(at / 1000);
          await store.save(tx, account, computePortfolio(inputs, prices, time), { ...keys, inputsKey }, time, at);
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
 * (the tables then stay as they are, and the routes answer 403).
 */
export const portfolioModule: SyncModuleFactory = ({ env, config, db, log, trigger }) => {
  const portfolio = readPortfolioSyncConfig(env, config.environment);
  if (!portfolio.enabled) {
    return { jobs: [] };
  }
  return { jobs: [portfolioJob(db, portfolio, () => trigger(PORTFOLIO_JOB), log)] };
};
