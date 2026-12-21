import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { bitcoinBlockchainsOf } from '../bitcoin/chain/chain-networks';
import { WALLET_FAMILIES, WalletFamilies } from '../config/wallet-families';
import { WalletNetworks } from '../config/wallet-networks';
import { AssetRegistryStore } from './asset-registry.store';
import type { WalletAssetListDto } from './assets.dto';

/**
 * `GET /v1/wallet/assets`: the networks and assets of the central registry that the wallet offers, as the app shows
 * them. Only the networks that are effective (`WalletNetworks`, the policy of `networks` in `GET /v1/wallet/config`)
 * with their assets are returned: a network whose switch is off, whose family is off, or that the Bitcoin routes do not
 * answer in the environment (`bitcoinBlockchainsOf`) is left out, and so is a registry entry that is no known network.
 * The family and test-network filters of the query stay as a second line. Anything that is not in the registry does
 * not exist for the wallet. Reads only the database.
 */
@Injectable()
export class AssetsService {
  constructor(
    private readonly store: AssetRegistryStore,
    private readonly families: WalletFamilies,
    private readonly config: ConfigService,
    private readonly networks: WalletNetworks,
  ) {}

  async list(): Promise<WalletAssetListDto> {
    const families = WALLET_FAMILIES.filter((family) => this.families.isEnabled(family));
    const testnets = bitcoinBlockchainsOf(this.config.get<string>('ENVIRONMENT'));
    const networks = this.networks.effectiveIds();
    const { networks: rows, assets, changedAt } = await this.store.read({ families, testnets, networks });
    return { networks: rows, assets, updatedAt: changedAt.toISOString() };
  }
}
