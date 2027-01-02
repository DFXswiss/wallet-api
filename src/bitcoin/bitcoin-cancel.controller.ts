import { Body, Controller, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiConflictResponse, ApiCreatedResponse, ApiParam, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { WalletErrorResponseDto } from '../common/wallet-error.dto';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BlockchainParam, retryLater } from './bitcoin-send.controller';
import { BitcoinSendService } from './bitcoin-send.service';
import { BitcoinCancelPrepareResponseDto, BitcoinCancelRequestDto } from './bitcoin-submit.dto';
import { PrepareLimiter } from './prepare-limiter';

// Cancelling a sent payment (feature `bitcoinCancel`, README.md "Cancel a payment"). Guard order: BitcoinFamilyGuard
// (403 WalletFamilyDisabled), WalletFeatureGuard (403 WalletFeatureDisabled while the feature is off, before the
// session check and any database access), SessionGuard, then the prepare budget and the service.
@ApiTags('bitcoin')
@ApiBearerAuth()
@RequireWalletFeature('bitcoinCancel')
@UseGuards(BitcoinFamilyGuard, WalletFeatureGuard, SessionGuard)
@Controller('wallet/bitcoin/:blockchain/outgoing')
export class BitcoinCancelController {
  constructor(
    private readonly send: BitcoinSendService,
    private readonly prepares: PrepareLimiter,
  ) {}

  @Post(':txid/cancel')
  @HttpCode(201)
  @BlockchainParam()
  @ApiParam({
    name: 'txid',
    description:
      'The txid of an unconfirmed payment of this account (`outgoing`); after a speed-up the txid of its live version: ' +
      '`currentTxid` of the outgoing row while the feature `bitcoinSpeedUp` is on, else `replacedBy` of the 409 ' +
      '`PaymentSpedUp` this route answers for the payment’s own txid.',
  })
  @ApiCreatedResponse({
    type: BitcoinCancelPrepareResponseDto,
    description:
      'The prepared replacement; sign it and pass it to `submit` with its `prepareId`. 400 `AddressesOfSeveralWallets`; ' +
      '404 `PaymentNotFound`; 409 `PaymentSpedUp` (with `replacedBy`, the txid of the live version to cancel instead), ' +
      '`PaymentConfirmed`, `PaymentNotBroadcast`, `PaymentNotCancellable`, `CancelPending` (not for a cancellation the node ' +
      'refuses only for its fee and no mempool or block has: the new one outbids it), `PaymentHasDescendants`, ' +
      '`PaymentUnresolved`; 422 `CancelNotAffordable`; 429 `PrepareRateLimited`; 503 `ChainSyncStale`, ' +
      '`FeeEstimatesStale`, `FeeEstimatesUnavailable`, `SpendLockBusy`.',
  })
  @ApiConflictResponse({
    type: WalletErrorResponseDto,
    description:
      'The refusals with 409 (above). `PaymentSpedUp` carries `replacedBy`, the txid of the live version to cancel ' +
      'instead, in both positions of the feature `bitcoinSpeedUp`.',
  })
  async cancel(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Param('txid') txid: string,
    @Body() dto: BitcoinCancelRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BitcoinCancelPrepareResponseDto> {
    // A cancellation is a prepare: it uses the same budget, after the guards and before any service check.
    this.prepares.take(request.walletAccountId as string);
    try {
      return await this.send.prepareCancel(request.walletAccountId, blockchain, txid, dto);
    } catch (error) {
      retryLater(response, error);
    }
  }
}
