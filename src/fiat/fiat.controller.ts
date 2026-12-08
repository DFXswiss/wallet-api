import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { FiatDto } from './fiat.dto';
import { FiatAnswer, FiatService } from './fiat.service';

/**
 * `GET /v1/wallet/fiat`: the EUR and CHF balances of the linked DFX account, from this service's database only. The
 * feature switch comes first (403 `WalletFeatureDisabled` while `fiatBalances` is off, WalletFeatureGuard), then the
 * session (401 `SessionRequired` without one, 401 `SessionInvalid` for one that is not live).
 */
@ApiTags('fiat')
@ApiBearerAuth()
@RequireWalletFeature('fiatBalances')
@UseGuards(WalletFeatureGuard, SessionGuard)
@Controller('wallet/fiat')
export class FiatController {
  constructor(private readonly fiat: FiatService) {}

  @Get()
  @ApiOkResponse({ type: FiatDto })
  get(@Req() request: AuthenticatedRequest): Promise<FiatAnswer> {
    return this.fiat.balances(request.walletAccountId as string);
  }
}
