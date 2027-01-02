import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { PROFILES } from '../../../../simulators/evm/profiles';
import type { Hex } from '../../../../src/evm/evm-hex';
import { EVM_NETWORKS, EvmNetworkId } from '../../../../src/evm/evm-networks';
import type { BalanceReloadSource } from '../../../../src/sync/balances/balance-reloads';
import type { SyncDatabase } from '../../../../src/sync/database';
import type { ComputeBudget } from '../../../../src/sync/evm/compute-budget';
import { EvmAccountStore } from '../../../../src/sync/evm/evm-account-store';
import { EvmAddressesJob } from '../../../../src/sync/evm/evm-addresses.job';
import { EvmChangesJob } from '../../../../src/sync/evm/evm-changes.job';
import { EvmBlocks } from '../../../../src/sync/evm/evm-blocks';
import { EvmHeadJob } from '../../../../src/sync/evm/evm-head.job';
import { EvmHistoryJob } from '../../../../src/sync/evm/evm-history.job';
import { EvmIndexJob } from '../../../../src/sync/evm/evm-index.job';
import { createEvmProvider } from '../../../../src/sync/evm/evm-module';
import type { EvmRegistry } from '../../../../src/sync/evm/evm-ledger';
import { lockHead } from '../../../../src/sync/evm/evm-ledger-store';
import type { EvmBlock, EvmProvider } from '../../../../src/sync/evm/evm-provider';
import { EvmStore } from '../../../../src/sync/evm/evm-store';
import { SyncMetrics } from '../../../../src/sync/metrics';
import { startSimulator, unlimitedBudget } from '../../../evm/support/evm.fixtures';
import { MemoryLogger } from '../../support/fakes';

type Simulator = Awaited<ReturnType<typeof startSimulator>>;

export const nativeAsset = (network: EvmNetworkId) => `${network}:${EVM_NETWORKS[network].nativeSymbol}`;

/** The registry of a network with the two tokens of the simulator. */
export const simulatedRegistry = (network: EvmNetworkId): EvmRegistry => ({
  native: nativeAsset(network),
  tokens: new Map(PROFILES[network].tokens.map(({ contract, symbol }) => [contract, `${network}:${symbol}`])),
  version: '2026-01-01 00:00:00+00',
});

/** The same as rows of the registry, where they are not there already. */
export async function insertRegistry(source: DataSource, network: EvmNetworkId): Promise<void> {
  await source.query(
    `INSERT INTO "wallet_network" ("id", "name", "family", "testnet", "sort_order")
     VALUES ($1, $1, 'evm', false, 900) ON CONFLICT DO NOTHING`,
    [network],
  );
  const assets = [
    { symbol: EVM_NETWORKS[network].nativeSymbol as string, decimals: 18, contract: null as Hex | null },
    ...PROFILES[network].tokens,
  ];
  for (const { symbol, decimals, contract } of assets) {
    await source.query(
      `INSERT INTO "wallet_asset_identity" ("id", "symbol", "name", "testnet", "sort_order")
       VALUES ($1, $1, $1, false, 900) ON CONFLICT DO NOTHING`,
      [symbol],
    );
    await source.query(
      `INSERT INTO "wallet_asset" ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send",
         "receive", "sort_order", "asset")
       VALUES ($1 || ':' || $2, $1, $2, $2, $3, $4, $5, false, false, 900, $2) ON CONFLICT DO NOTHING`,
      [network, symbol, decimals, contract === null ? 'native' : 'token', contract],
    );
  }
}

/**
 * How a wallet-sync of before `1799579400000-DeuroFrankencoinShares` stores a read on Ethereum: it takes no lock of the
 * address, sends nothing itself and keeps no row of a token without a balance. `balances` are what it got; with an open
 * look at the index the read says nowhere that a token did not answer. False, and nothing stored, when the block is gone.
 */
export function saveReadBefore(
  db: Pick<SyncDatabase, 'transaction'>,
  address: Hex,
  block: EvmBlock,
  balances: Readonly<Record<string, bigint>>,
  isLookOpen = false,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await lockHead(tx, 'Ethereum', block))) {
      return false;
    }
    const rows = await tx.query(
      `SELECT 1 FROM "evm_address" WHERE "network_id" = 'Ethereum' AND "address" = $1
         AND ("synced_height" IS NULL OR "synced_height" <= $2) FOR UPDATE`,
      [address, block.height],
    );
    if (rows.length === 0) {
      return true;
    }
    const isKept = ([asset, amount]: [string, bigint]) => amount > 0n || asset === nativeAsset('Ethereum');
    const kept = Object.entries(balances).filter(isKept);
    await tx.query(
      `DELETE FROM "evm_balance" WHERE "network_id" = 'Ethereum' AND "address" = $1 AND "asset_id" = ANY($2::text[])`,
      [address, Object.keys(balances).filter((asset) => !kept.some(([one]) => one === asset))],
    );
    await tx.query(
      `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height")
       SELECT 'Ethereum', $1, b."asset", b."amount", $2::bigint
       FROM unnest($3::text[], $4::numeric[]) AS b("asset", "amount")
       ON CONFLICT ("network_id", "address", "asset_id") DO UPDATE SET "amount" = EXCLUDED."amount",
         "height" = EXCLUDED."height"`,
      [address, block.height, kept.map(([asset]) => asset), kept.map(([, amount]) => String(amount))],
    );
    await tx.query(
      `UPDATE "evm_address" SET "synced_height" = greatest("synced_height", $2), "synced_at" = now(),
         "due_at" = CASE WHEN $3::boolean THEN now() + interval '1 minute' END,
         "incomplete_reads" = CASE WHEN $3::boolean THEN "incomplete_reads" ELSE 0 END
       WHERE "network_id" = 'Ethereum' AND "address" = $1`,
      [address, block.height, isLookOpen],
    );
    return true;
  });
}

/**
 * Writes the rows of a test with many thousands of addresses in one statement, without the triggers: a write of the
 * service has at most a few dozen, and each address takes a lock (`SHARES_ADVISORY_LOCK`) of the table all locks share.
 */
export const fillWithoutTriggers = (source: DataSource, work: (tx: Pick<DataSource, 'query'>) => Promise<unknown>) =>
  source.transaction(async (tx) => {
    await tx.query('SET LOCAL session_replication_role = replica');
    await work(tx);
  });

/** A wallet account with an EVM address, asked for just now. */
export async function insertAccount(source: DataSource, address: Hex): Promise<string> {
  const id = randomUUID();
  await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [id]);
  await source.query(`INSERT INTO "evm_account_address" ("wallet_account_id", "address") VALUES ($1, $2)`, [
    id,
    address,
  ]);
  return id;
}

/** The jobs of one network against the simulator; `wrap` changes what its provider answers. */
export function accountJobs(
  network: EvmNetworkId,
  { origin }: Pick<Simulator, 'origin'>,
  stores: { store: EvmAccountStore; chainStore?: EvmStore },
  options: {
    budget?: ComputeBudget;
    now?: () => number;
    wrap?: (provider: EvmProvider) => EvmProvider;
    balanceReloads?: BalanceReloadSource;
  } = {},
) {
  const budget = options.budget ?? unlimitedBudget();
  const wrap = options.wrap ?? ((provider: EvmProvider) => provider);
  const access = { kind: 'simulator', origin } as const;
  const provider = (use: 'head' | 'accounts' | 'index' | 'history') =>
    wrap(createEvmProvider(EVM_NETWORKS[network], access, use, budget));
  const metrics = new SyncMetrics();
  const log = new MemoryLogger();
  const state = {
    confirmed: true,
    changed: 0,
    histories: 0,
    looks: 0,
    read: 0,
    waited: [] as number[],
    held: [] as number[],
  };
  const blocks = new EvmBlocks(provider('accounts'));
  const deps = (use: 'accounts' | 'index' | 'history') => ({
    network: EVM_NETWORKS[network],
    store: stores.store,
    provider: provider(use),
    headProvider: provider('head'),
    blocks,
    isConfirmed: () => state.confirmed,
    metrics,
    log,
    now: options.now,
    wait: async (ms: number) => void state.waited.push(ms),
  });
  const onChanged = () => {
    state.changed += 1;
  };
  const onHistory = () => {
    state.histories += 1;
  };
  const onRead = () => {
    state.read += 1;
  };
  const onOpened = () => {
    state.looks += 1;
  };
  const index = new EvmIndexJob({ ...deps('index'), onOpened, onHistory });
  const onHeld = (ms: number) => void state.held.push(ms);
  const addresses = new EvmAddressesJob({
    ...deps('accounts'),
    index,
    onHistory,
    onHeld,
    balanceReloads: options.balanceReloads,
  });
  return {
    state,
    metrics,
    log,
    head: new EvmHeadJob({
      network: EVM_NETWORKS[network],
      chainId: EVM_NETWORKS[network].simulatedChainId,
      provider: provider('head'),
      store: stores.chainStore,
      confirmChain: async () => undefined,
      metrics,
      log,
    }),
    changes: new EvmChangesJob({ ...deps('accounts'), onChanged }),
    addresses,
    index,
    /** The comparison, then the looks at the index it opened. */
    async compare() {
      await addresses.run();
      await index.run();
    },
    history: new EvmHistoryJob({ ...deps('history'), gapProvider: provider('accounts'), onRead }),
  };
}

export const databaseStores = (db: SyncDatabase) => ({
  store: new EvmAccountStore(db),
  chainStore: new EvmStore(db),
});
