import { Injectable } from '@nestjs/common';
import { WalletNetworks } from '../config/wallet-networks';
import { SwapAssetRow, SwapAssetStore } from './swap-asset.store';
import type { SwapTargets } from './payment-swap';
import { SWAP_NETWORKS, SwapLogin, SwapNetwork } from './swap-networks';
import type { SwapAssetListDto } from './swap.dto';

/** Both lists are empty once DFX's list was last read longer ago than this: an offer that old may be gone. */
export const SWAP_ASSETS_FRESH_MS = 60 * 60_000;

/**
 * `GET /v1/wallet/swap/assets` (README.md, "Swap"): what the wallet can swap through DFX and what it can receive, from
 * what the sync service stored of DFX's public asset list. Only networks that are effective in this service
 * (`WalletNetworks`) are answered. A source needs DFX's `sellable`, a target its `buyable`. Reads only the database.
 */
@Injectable()
export class SwapService implements SwapTargets {
  constructor(
    private readonly store: SwapAssetStore,
    private readonly networks: WalletNetworks,
  ) {}

  async assets(): Promise<SwapAssetListDto> {
    const { updated, rows } = await this.offers();
    const answer: SwapAssetListDto = { updated, sources: [], targets: [] };
    for (const row of rows) {
      const network = SWAP_NETWORKS.get(row.networkId) as SwapNetwork;
      const asset = { assetId: row.assetId, networkId: row.networkId, dfxAssetId: row.dfxAssetId };
      if (row.sellable && this.allowed(network, row.send)) {
        answer.sources.push({ ...asset, payment: network.payment });
      }
      if (this.isTarget(network, row)) {
        answer.targets.push({ ...asset, login: network.login });
      }
    }
    return answer;
  }

  /**
   * The decimals of an asset {@link assets} lists as a target at this moment, or undefined for any other: a payment
   * names only such a target (`assertSwapOffered`).
   */
  async targetDecimals(assetId: string): Promise<number | undefined> {
    const { rows } = await this.offers();
    return rows.find(
      (row) => row.assetId === assetId && this.isTarget(SWAP_NETWORKS.get(row.networkId) as SwapNetwork, row),
    )?.decimals;
  }

  /** DFX's stored assets on the effective networks, none once the list is stale, and when it was read. */
  private async offers(): Promise<{ updated: string | null; rows: SwapAssetRow[] }> {
    const read = await this.store.lastRead();
    const updated = read?.readAt.toISOString() ?? null;
    if (!read || read.ageMs > SWAP_ASSETS_FRESH_MS) {
      return { updated, rows: [] };
    }
    const effective = this.networks
      .effectiveIds()
      .filter((network) => SWAP_NETWORKS.has(network))
      .map((network) => ({ network, assetNetwork: (SWAP_NETWORKS.get(network) as SwapNetwork).assetNetwork }));
    return { updated, rows: await this.store.assets(effective) };
  }

  private isTarget(network: SwapNetwork, row: SwapAssetRow): network is SwapNetwork & { login: SwapLogin } {
    return row.buyable && network.login !== null && this.allowed(network, row.receive);
  }

  private allowed(network: SwapNetwork, flag: SwapAssetRow['send']): boolean {
    return flag || !network.registryFlags;
  }
}
