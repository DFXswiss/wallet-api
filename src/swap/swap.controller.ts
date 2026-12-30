import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiForbiddenResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { SwapAssetListDto } from './swap.dto';
import { SwapService } from './swap.service';

// What the wallet can swap through DFX. Public (no session), the same answer for every account; 403
// `WalletFeatureDisabled` while the feature `dfxSwap` is off, before any other work.
@ApiTags('wallet')
@Controller('wallet/swap')
@RequireWalletFeature('dfxSwap')
@UseGuards(WalletFeatureGuard)
export class SwapController {
  constructor(private readonly swap: SwapService) {}

  @Get('assets')
  @ApiOkResponse({ type: SwapAssetListDto })
  @ApiForbiddenResponse({ description: '`WalletFeatureDisabled`: the swap through DFX is switched off here.' })
  assets(): Promise<SwapAssetListDto> {
    return this.swap.assets();
  }
}
