import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { DestinationAnswer } from './destination';
import { DestinationLimiter } from './destination-limiter';
import { DestinationDto, DestinationRequestDto } from './destination.dto';
import { DestinationService } from './destination.service';
import { EvmDestinationAnswer } from './evm-destination';

/**
 * `POST /v1/wallet/destination`: what the text of a QR code, a paste or a manual entry is, and which family pays it.
 * Guard order: the feature switch first (403 `WalletFeatureDisabled` while `destinationCheck` is off,
 * WalletFeatureGuard), then the session (401 `SessionRequired` without one, 401 `SessionInvalid` for one that is not
 * live), then the body check (400), then the budget of the account (429 `DestinationRateLimited`), then the service.
 */
@ApiTags('destination')
@ApiBearerAuth()
@RequireWalletFeature('destinationCheck')
@UseGuards(WalletFeatureGuard, SessionGuard)
@Controller('wallet/destination')
export class DestinationController {
  constructor(
    private readonly destinations: DestinationService,
    private readonly limiter: DestinationLimiter,
  ) {}

  // 200, not 201: the route stores nothing.
  @Post()
  @HttpCode(200)
  @ApiOkResponse({ type: DestinationDto })
  @ApiForbiddenResponse({ description: '`WalletFeatureDisabled`: the destination check is switched off here.' })
  async classify(
    @Req() request: AuthenticatedRequest,
    @Body() dto: DestinationRequestDto,
  ): Promise<DestinationAnswer | EvmDestinationAnswer> {
    this.limiter.take(request.walletAccountId as string);
    return this.destinations.check(dto.input, dto.blockchain);
  }
}
