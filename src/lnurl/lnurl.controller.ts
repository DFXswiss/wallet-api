import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiForbiddenResponse, ApiTags } from '@nestjs/swagger';
import { RequireWalletNetwork, WalletNetworkGuard } from '../config/wallet-network.guard';
import { LnurlService } from './lnurl.service';

// Switched off until the sync service resolves these lookups (docs/sync-migration-plan.md, step 7b). The network
// Lightning is checked first (WalletNetworkGuard: 403 WalletFamilyDisabled while spark is off, 403
// WalletNetworkDisabled while its switch is off), before anything is validated.
@ApiTags('lnurl')
@ApiForbiddenResponse({
  description:
    'WalletFamilyDisabled while spark is off, WalletNetworkDisabled while Lightning is off, else LookupDisabled.',
})
@RequireWalletNetwork('Lightning')
@UseGuards(WalletNetworkGuard)
@Controller('wallet')
export class LnurlController {
  constructor(private readonly lnurl: LnurlService) {}

  @Get('lnurl')
  resolve() {
    return this.lnurl.lookup();
  }

  @Get('lightning-address/:address')
  lightning() {
    return this.lnurl.lookup();
  }
}
