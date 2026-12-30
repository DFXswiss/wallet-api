import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiForbiddenResponse, ApiTags } from '@nestjs/swagger';
import { RequireWalletNetwork, WalletNetworkGuard } from '../config/wallet-network.guard';
import { EnsService } from './ens.service';

// Switched off until the sync service resolves these lookups (docs/sync-migration-plan.md, step 7b). The network
// Ethereum is checked first (WalletNetworkGuard: 403 WalletFamilyDisabled while evm is off, 403 WalletNetworkDisabled
// while its switch is off), before anything is validated.
@ApiTags('ens')
@ApiForbiddenResponse({
  description:
    'WalletFamilyDisabled while evm is off, WalletNetworkDisabled while Ethereum is off, else LookupDisabled.',
})
@RequireWalletNetwork('Ethereum')
@UseGuards(WalletNetworkGuard)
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
