import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { RequireWalletNetwork, WalletNetworkGuard } from '../config/wallet-network.guard';
import { SparkFamilyGuard } from './spark-family.guard';
import { LightningAddressView, SparkLightningAddressService } from './spark-lightning-address';

/**
 * The wallet's own Lightning address (docs/lightning-address.md, section 7), read from the database of wallet-api only.
 * A controller of its own, because its guard order differs from SparkController's: the spark family first (403
 * `WalletFamilyDisabled`), then the network Lightning (403 `WalletNetworkDisabled` while its switch is off), then the
 * wallet feature `lightningAddress` (403 `WalletFeatureDisabled`), all before the session token is checked or looked up.
 */
@ApiTags('spark')
@ApiBearerAuth()
@RequireWalletFeature('lightningAddress')
@RequireWalletNetwork('Lightning')
@UseGuards(SparkFamilyGuard, WalletNetworkGuard, WalletFeatureGuard, SessionGuard)
@Controller('wallet/spark/lightning-address')
export class SparkLightningAddressController {
  constructor(private readonly addresses: SparkLightningAddressService) {}

  @Get()
  lightningAddress(@Req() request: AuthenticatedRequest): Promise<LightningAddressView> {
    return this.addresses.read(request.walletAccountId as string);
  }
}
