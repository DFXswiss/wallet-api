import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** An asset of DFX's list that is an asset of the registry, with the network its coins move on. */
export type SwapAssetRow = {
  assetId: string;
  networkId: string;
  dfxAssetId: number;
  /** The decimals of the registry asset. */
  decimals: number;
  buyable: boolean;
  sellable: boolean;
  send: boolean;
  receive: boolean;
};

/** When DFX's list was last read, with its age by the database clock. */
export type SwapAssetsRead = { readAt: Date; ageMs: number };

/**
 * Reads what the sync service stored of DFX's public asset list (`dfx_swap_asset`, `dfx_swap_asset_state`, migration
 * 1799512000000-DfxSwap), joined with the registry (`wallet_asset`). The role `wallet_api` may only read these tables.
 */
@Injectable()
export class SwapAssetStore {
  constructor(@Inject(DataSource) private readonly dataSource: DataSource) {}

  async lastRead(): Promise<SwapAssetsRead | undefined> {
    const [row]: { read_at: Date; age_ms: string }[] = await this.dataSource.query(
      `SELECT "read_at", (extract(epoch FROM now() - "read_at") * 1000)::text AS "age_ms" FROM "dfx_swap_asset_state"`,
    );
    return row ? { readAt: new Date(row.read_at), ageMs: Number(row.age_ms) } : undefined;
  }

  /**
   * DFX's assets on the networks of `networks` (`network`: where the coins move, `assetNetwork`: the network of the
   * registry asset that moves) that are assets of the registry: the coin of the network by its symbol, a token by its
   * contract address (compared without case). In the display order of the registry.
   */
  async assets(networks: readonly { network: string; assetNetwork: string }[]): Promise<SwapAssetRow[]> {
    const rows: {
      asset_id: string;
      blockchain: string;
      dfx_asset_id: number;
      decimals: number;
      buyable: boolean;
      sellable: boolean;
      send: boolean;
      receive: boolean;
    }[] = await this.dataSource.query(
      `SELECT a."id" AS "asset_id", d."blockchain", d."dfx_asset_id", a."decimals", d."buyable", d."sellable",
         a."send", a."receive"
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS n("network", "asset_network", "rank")
       JOIN "dfx_swap_asset" d ON d."blockchain" = n."network"
       JOIN "wallet_asset" a ON a."network_id" = n."asset_network" AND (
         (a."type" = 'native' AND d."contract_address" IS NULL AND d."name" = a."symbol")
         OR (a."type" = 'token' AND lower(d."contract_address") = lower(a."contract_address")))
       ORDER BY a."sort_order", a."id", n."rank", d."dfx_asset_id"`,
      [networks.map(({ network }) => network), networks.map(({ assetNetwork }) => assetNetwork)],
    );
    return rows.map((row) => ({
      assetId: row.asset_id,
      networkId: row.blockchain,
      dfxAssetId: row.dfx_asset_id,
      decimals: row.decimals,
      buyable: row.buyable,
      sellable: row.sellable,
      send: row.send,
      receive: row.receive,
    }));
  }
}
