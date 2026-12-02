import { Controller, Get } from '@nestjs/common';
import { ApiForbiddenResponse, ApiTags } from '@nestjs/swagger';
import { LnurlService } from './lnurl.service';

// Switched off until the sync service resolves these lookups (docs/sync-migration-plan.md, step 7b).
@ApiTags('lnurl')
@ApiForbiddenResponse({ description: 'WalletFamilyDisabled while spark is off, else LookupDisabled.' })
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
