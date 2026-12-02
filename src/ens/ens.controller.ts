import { Controller, Get } from '@nestjs/common';
import { ApiForbiddenResponse, ApiTags } from '@nestjs/swagger';
import { EnsService } from './ens.service';

// Switched off until the sync service resolves these lookups (docs/sync-migration-plan.md, step 7b).
@ApiTags('ens')
@ApiForbiddenResponse({ description: 'WalletFamilyDisabled while evm is off, else LookupDisabled.' })
@Controller('wallet/ens')
export class EnsController {
  constructor(private readonly ens: EnsService) {}

  @Get('address')
  address() {
    return this.ens.lookup();
  }

  @Get('name')
  name() {
    return this.ens.lookup();
  }
}
