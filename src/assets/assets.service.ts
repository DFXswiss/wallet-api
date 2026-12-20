import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { bitcoinBlockchainsOf } from '../bitcoin/chain/chain-networks';
import { WALLET_FAMILIES, WalletFamilies } from '../config/wallet-families';
import { AssetRegistryStore } from './asset-registry.store';
import type { WalletAssetListDto } from './assets.dto';

/**
 * `GET /v1/wallet/assets`: the networks and assets of the central registry that the wallet offers, as the app shows
 * them. Left out: every entry of a family that is off, and every test network the Bitcoin routes do not answer in the
 * environment (`bitcoinBlockchainsOf`, the list the sync service syncs from as well): on `dev`, `stg`, and `prd` alike
 * the only test network is `BitcoinMutinynet`; `BitcoinTestnet4` and `BitcoinRegtest` only on `loc`. Anything that is
 * not in the registry does not exist for the wallet. Reads only the database.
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
    const testnets = bitcoinBlockchainsOf(this.config.get<string>('ENVIRONMENT'));
    const { networks, assets, changedAt } = await this.store.read({ families, testnets });
    return { networks, assets, updatedAt: changedAt.toISOString() };
  }
}
