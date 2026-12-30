import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { readSnapshot } from '../database/read-snapshot';
import type { WalletFamily } from '../config/wallet-families';

export type RegistryNetwork = {
  id: string;
  name: string;
  family: WalletFamily;
  testnet: boolean;
};

export type RegistryAsset = {
  id: string;
  /** The asset this entry is a form of on its network (`wallet_asset_identity`). */
  asset: string;
  network: string;
  family: WalletFamily;
  symbol: string;
  name: string;
  decimals: number;
  type: 'native' | 'token';
  contractAddress: string | null;
  send: boolean;
  receive: boolean;
  sortOrder: number;
};

export type RegistryFilter = {
  /** Only networks (and their assets) of these families. */
  families: readonly WalletFamily[];
  /** The only test networks (and their assets) returned, by id; every other test network is left out. */
  testnets: readonly string[];
  /** The only networks (and their assets) returned, by id: the effective ones (`WalletNetworks`). */
  networks: readonly string[];
};

export type RegistryContent = {
  networks: RegistryNetwork[];
  assets: RegistryAsset[];
  /** The last insert, update, delete, or truncate of the registry (`wallet_registry_state`). */
  changedAt: Date;
};

/**
 * Reads the central registry of networks and assets, `wallet_network` and `wallet_asset`, and the time it last changed,
 * `wallet_registry_state` (migration 1798741200000-AssetRegistry). Only reviewed migrations write these tables; the
 * database role `wallet_api` may only read them. The filter is applied in the query, so a row that is not returned
 * never leaves the database. All reads run in one snapshot, so a migration that runs meanwhile is in all of them or in
 * none.
 */
@Injectable()
export class AssetRegistryStore {
  constructor(@Inject(DataSource) private readonly dataSource: DataSource) {}

  read(filter: RegistryFilter): Promise<RegistryContent> {
    const parameters = [[...filter.families], [...filter.testnets], [...filter.networks]];
    return readSnapshot(this.dataSource, async (db) => {
      const networks: RegistryNetwork[] = await db.query(
        `SELECT "id", "name", "family", "testnet" FROM "wallet_network"
         WHERE "family" = ANY($1::text[]) AND (NOT "testnet" OR "id" = ANY($2::text[])) AND "id" = ANY($3::text[])
         ORDER BY "sort_order", "id"`,
        parameters,
      );
      const assets: {
        id: string;
        asset: string;
        network_id: string;
        family: WalletFamily;
        symbol: string;
        name: string;
        decimals: number;
        type: 'native' | 'token';
        contract_address: string | null;
        send: boolean;
        receive: boolean;
        sort_order: number;
      }[] = await db.query(
        `SELECT a."id", a."asset", a."network_id", n."family", a."symbol", a."name", a."decimals", a."type",
                a."contract_address", a."send", a."receive", a."sort_order"
         FROM "wallet_asset" a JOIN "wallet_network" n ON n."id" = a."network_id"
         WHERE n."family" = ANY($1::text[]) AND (NOT n."testnet" OR n."id" = ANY($2::text[]))
           AND n."id" = ANY($3::text[])
         ORDER BY a."sort_order", a."id"`,
        parameters,
      );
      const [state]: { changed_at: Date }[] = await db.query(`SELECT "changed_at" FROM "wallet_registry_state"`);
      return {
        networks: networks.map(({ id, name, family, testnet }) => ({ id, name, family, testnet })),
        assets: assets.map((row) => ({
          id: row.id,
          asset: row.asset,
          network: row.network_id,
          family: row.family,
          symbol: row.symbol,
          name: row.name,
          decimals: Number(row.decimals),
          type: row.type,
          contractAddress: row.contract_address,
          send: row.send,
          receive: row.receive,
          sortOrder: Number(row.sort_order),
        })),
        changedAt: new Date(state.changed_at),
      };
    });
  }
}
