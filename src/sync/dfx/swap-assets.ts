import { SWAP_NETWORKS } from '../../swap/swap-networks';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { FetchLike, SYNC_USER_AGENT, discard, readLimited } from '../prices/http-json';
import type { TransactionalDb } from '../prices/price-writer';

export const SWAP_ASSETS_JOB = 'dfx.swap-assets';
export const SWAP_ASSETS_INTERVAL_MS = 5 * 60_000;
/** The public asset list of the DFX API, readable without a login. */
export const DFX_ASSETS_PATH = '/v1/asset';
/** Largest answer read; the assets of the few networks asked for stay well below it. */
export const DFX_ASSETS_MAX_BYTES = 4 * 1024 * 1024;

/** One asset of DFX's list, as stored in `dfx_swap_asset`. */
export type DfxSwapAsset = {
  dfxAssetId: number;
  blockchain: string;
  name: string;
  contractAddress: string | null;
  buyable: boolean;
  sellable: boolean;
};

const shortText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value !== '' && value.length <= max;

/** The largest value of the `integer` column of the id. */
const MAX_ID = 2_147_483_647;

/**
 * Reads DFX's asset list: the assets of the networks a swap can use, each once. Any malformed entry of these networks
 * refuses the whole answer, so nothing is stored of it; an entry of another network is left out.
 */
export function parseDfxAssets(body: unknown): DfxSwapAsset[] {
  if (!Array.isArray(body)) {
    throw new Error('DFX asset list malformed: no list');
  }
  const assets = new Map<number, DfxSwapAsset>();
  body.forEach((entry: unknown, index) => {
    const { id, blockchain, name, chainId, buyable, sellable } = (entry ?? {}) as Record<string, unknown>;
    if (typeof blockchain === 'string' && !SWAP_NETWORKS.has(blockchain)) {
      return;
    }
    if (
      !Number.isInteger(id) ||
      (id as number) < 1 ||
      (id as number) > MAX_ID ||
      typeof blockchain !== 'string' ||
      !shortText(name, 64) ||
      (chainId !== undefined && chainId !== null && !shortText(chainId, 128)) ||
      typeof buyable !== 'boolean' ||
      typeof sellable !== 'boolean'
    ) {
      throw new Error(`DFX asset list malformed: entry ${index}`);
    }
    assets.set(id as number, {
      dfxAssetId: id as number,
      blockchain,
      name,
      contractAddress: (chainId as string | null | undefined) ?? null,
      buyable,
      sellable,
    });
  });
  return [...assets.values()];
}

/** The client of DFX's public asset list: no credential, no redirect, a time and a size limit. */
export class DfxAssetClient {
  constructor(
    private readonly apiUrl: URL,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly timeoutMs = 15_000,
  ) {}

  async assets(): Promise<DfxSwapAsset[]> {
    const url = new URL(DFX_ASSETS_PATH, this.apiUrl);
    url.searchParams.set('blockchains', [...SWAP_NETWORKS.keys()].join(','));
    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': SYNC_USER_AGENT },
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (response.status !== 200) {
      await discard(response.body);
      throw new Error(`DFX asset list answered ${response.status}`);
    }
    const text = await readLimited(response, DFX_ASSETS_MAX_BYTES, this.apiUrl.hostname);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error('DFX asset list malformed: no JSON');
    }
    return parseDfxAssets(body);
  }
}

/** What a save changed of the stored list: the assets it removed, and those it added or changed. */
export type SwapAssetChange = { removed: number; written: number };

/**
 * The sync service's side of `dfx_swap_asset`: replaces the stored list and its time in one transaction. Only an asset
 * that is new or differs is written, so a read that changes nothing writes the time alone. The triggers of the migration
 * `1799512000000-DfxSwap` send the live event `swapAssets` in that transaction when the list changes, is read for the
 * first time, or is fresh again after it was too old to be offered (README.md, "Live events").
 */
export class SwapAssetWriter {
  constructor(private readonly db: TransactionalDb) {}

  save(assets: readonly DfxSwapAsset[]): Promise<SwapAssetChange> {
    return this.db.transaction(async (tx) => {
      const removed = await tx.query(
        `DELETE FROM "dfx_swap_asset" WHERE NOT ("dfx_asset_id" = ANY($1::int[])) RETURNING "dfx_asset_id"`,
        [assets.map((asset) => asset.dfxAssetId)],
      );
      const written = await tx.query(
        `INSERT INTO "dfx_swap_asset" AS a
           ("dfx_asset_id", "blockchain", "name", "contract_address", "buyable", "sellable")
         SELECT r."dfxAssetId", r."blockchain", r."name", r."contractAddress", r."buyable", r."sellable"
         FROM jsonb_to_recordset($1::jsonb) AS r("dfxAssetId" int, "blockchain" text, "name" text,
           "contractAddress" text, "buyable" boolean, "sellable" boolean)
         ON CONFLICT ("dfx_asset_id") DO UPDATE SET "blockchain" = EXCLUDED."blockchain", "name" = EXCLUDED."name",
           "contract_address" = EXCLUDED."contract_address", "buyable" = EXCLUDED."buyable",
           "sellable" = EXCLUDED."sellable"
         WHERE (a."blockchain", a."name", a."contract_address", a."buyable", a."sellable") IS DISTINCT FROM
           (EXCLUDED."blockchain", EXCLUDED."name", EXCLUDED."contract_address", EXCLUDED."buyable",
            EXCLUDED."sellable")
         RETURNING a."dfx_asset_id"`,
        [JSON.stringify(assets)],
      );
      await tx.query(
        `INSERT INTO "dfx_swap_asset_state" ("read_at") VALUES (now())
         ON CONFLICT ("id") DO UPDATE SET "read_at" = EXCLUDED."read_at"`,
      );
      return { removed: removed.length, written: written.length };
    });
  }
}

/**
 * The job of the swap assets: reads DFX's public asset list and replaces the stored one. A failure stores nothing: the
 * last list stays with its time, and `GET /v1/wallet/swap/assets` stops offering it once it is too old.
 *
 * The DFX API sends no event for a change of its asset list (docs/sync-service.md, "Swap assets"), so this read every
 * five minutes is the only way a change comes in. Each change it finds is logged, with how many assets it touched.
 */
export function swapAssetsJob(
  client: Pick<DfxAssetClient, 'assets'>,
  writer: Pick<SwapAssetWriter, 'save'>,
  log: Pick<SyncLogger, 'info'>,
): SyncJob {
  return {
    name: SWAP_ASSETS_JOB,
    intervalMs: SWAP_ASSETS_INTERVAL_MS,
    run: async () => {
      const change = await writer.save(await client.assets());
      if (change.removed + change.written > 0) {
        log.info('swap asset list changed, found by the periodic read: the DFX API sends no event for it', change);
      }
    },
  };
}
