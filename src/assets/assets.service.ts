import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WALLET_FAMILIES, WalletFamilies } from '../config/wallet-families';
import { AssetRegistryStore } from './asset-registry.store';
import type { WalletAssetListDto } from './assets.dto';

/**
 * Test networks are returned only where the sync service may sync them: on stg, dev, and loc. On prd the sync service
 * syncs Bitcoin mainnet only (src/sync/bitcoin/bitcoin-config.ts), so a test network there would be offered without
 * data. Code outside src/sync/ must not import that list; test/assets/asset-registry.db-spec.ts keeps the two equal.
 */
export const TESTNET_ENVIRONMENTS: readonly string[] = ['stg', 'dev', 'loc'];

/**
 * `GET /v1/wallet/assets`: the networks and assets of the central registry that the wallet offers, as the app shows
 * them. Left out: every entry of a family that is off, and test networks on prd. Anything that is not in the registry
 * does not exist for the wallet. Reads only the database.
 */
@Injectable()
export class AssetsService {
  constructor(
    private readonly store: AssetRegistryStore,
    private readonly families: WalletFamilies,
    private readonly config: ConfigService,
  ) {}

  async list(): Promise<WalletAssetListDto> {
    const families = WALLET_FAMILIES.filter((family) => this.families.isEnabled(family));
    const testnets = TESTNET_ENVIRONMENTS.includes(this.config.get<string>('ENVIRONMENT') ?? '');
    const { networks, assets } = await this.store.read({ families, testnets });
    const updated = [...networks, ...assets].reduce((latest, row) => Math.max(latest, row.updatedAt.getTime()), 0);
    return {
      networks: networks.map(({ id, name, family, testnet }) => ({ id, name, family, testnet })),
      assets: assets.map(
        ({ id, network, family, symbol, name, decimals, type, contractAddress, send, receive, sortOrder }) => ({
          id,
          network,
          family,
          symbol,
          name,
          decimals,
          type,
          contractAddress,
          send,
          receive,
          sortOrder,
        }),
      ),
      updatedAt: updated > 0 ? new Date(updated).toISOString() : null,
    };
  }
}
