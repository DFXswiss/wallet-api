import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiForbiddenResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletAssetListDto } from './assets.dto';
import { AssetsService } from './assets.service';

// The central list of supported networks and assets. Public (no session); 403 `WalletFeatureDisabled` while the
// feature `assetList` is off, before any other work. There is no route that adds or changes an entry.
@ApiTags('wallet')
@Controller('wallet/assets')
@RequireWalletFeature('assetList')
@UseGuards(WalletFeatureGuard)
export class AssetsController {
  constructor(private readonly assets: AssetsService) {}

  @Get()
  @ApiOkResponse({ type: WalletAssetListDto })
  @ApiForbiddenResponse({ description: '`WalletFeatureDisabled`: the asset list is switched off here.' })
  list(): Promise<WalletAssetListDto> {
    return this.assets.list();
  }
}
