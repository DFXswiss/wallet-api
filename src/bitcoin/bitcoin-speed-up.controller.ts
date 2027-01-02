import { Body, Controller, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiParam, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BlockchainParam, retryLater } from './bitcoin-send.controller';
import { BitcoinSendService } from './bitcoin-send.service';
import {
  BitcoinChildPaysForParentRequestDto,
  BitcoinChildPaysForParentResponseDto,
  BitcoinSpeedUpPrepareResponseDto,
  BitcoinSpeedUpRequestDto,
} from './bitcoin-speed-up.dto';
import { PrepareLimiter } from './prepare-limiter';

const COMMON_ERRORS =
  '403 `WalletFeatureDisabled` (`bip32Derivation` while `hardwareWallets` is off); 400 `BadRequest`, ' +
  '`FeeRateChoiceInvalid`, `AddressInvalid`, `AddressesOfSeveralWallets`; 409 `AccountSyncPending`, ' +
  '`TooManyAddresses`, `PaymentUnresolved`; 422 `FeeRateOutOfRange`, `TooManyUnconfirmedAncestors`, ' +
  '`DerivationUnknown`; 429 `PrepareRateLimited`; 503 `ChainSyncStale`, `FeeEstimatesStale`, ' +
  '`FeeEstimatesUnavailable`, `SpendLockBusy`.';

// Speeding up an unconfirmed transaction (feature `bitcoinSpeedUp`, README.md "Speed up a transaction"). Guard order:
// BitcoinFamilyGuard (403 WalletFamilyDisabled), WalletFeatureGuard (403 WalletFeatureDisabled while the feature is
// off, before the session check, validation and any database access), SessionGuard, then the prepare budget and the
// service. Both routes are prepares: sign the answer and pass it to `POST submit` with its `prepareId`.
@ApiTags('bitcoin')
@ApiBearerAuth()
@RequireWalletFeature('bitcoinSpeedUp')
@UseGuards(BitcoinFamilyGuard, WalletFeatureGuard, SessionGuard)
@Controller('wallet/bitcoin/:blockchain')
export class BitcoinSpeedUpController {
  constructor(
    private readonly send: BitcoinSendService,
    private readonly prepares: PrepareLimiter,
  ) {}

  @Post('outgoing/:txid/speed-up')
  @HttpCode(201)
  @BlockchainParam()
  @ApiParam({ name: 'txid', description: 'The txid of an unconfirmed payment of this account (`outgoing`).' })
  @ApiCreatedResponse({
    type: BitcoinSpeedUpPrepareResponseDto,
    description:
      'The prepared replacement (replace-by-fee): the same amount to the same destination with a higher fee. 404 ' +
      '`PaymentNotFound`; 409 `SpeedUpNotPossible` (also when no rate from `currentFeeRate` plus 0.1 up to `max` of ' +
      'the bounds of a custom fee rate passes the rate guards), `PaymentNotBroadcast`, `PaymentAlreadyConfirmed`, ' +
      '`PaymentCancelled`, `CancelPending` (not for a cancellation the node refuses only for its fee and no mempool or ' +
      'block has: the speed-up must outbid it), `PaymentSpentOnward` (also while a stored mempool transaction spends an ' +
      'output of its live version), `PaymentNotReplaceable`; 422 `FeeRateTooLow` (with `min`, also for a rate that does ' +
      'not outbid such a cancellation), `FeeRateOutOfRange` ' +
      '(also with `min` and `max` the lowest and highest step below the requested rate that the rate guards pass, when ' +
      'they refuse every rate from the requested one up to the maximum), ' +
      '`SpeedUpSendsEverything`, `InsufficientFunds`, `PsbtTooLarge`, `AncestryUnknown` (an unconfirmed ancestor of ' +
      'its inputs whose fee or chain is not stored yet; retryable); ' +
      COMMON_ERRORS,
  })
  async speedUpOutgoing(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Param('txid') txid: string,
    @Body() dto: BitcoinSpeedUpRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BitcoinSpeedUpPrepareResponseDto> {
    // A speed-up is a prepare: it uses the same budget, after the guards and before any service check.
    this.prepares.take(request.walletAccountId as string);
    try {
      return await this.send.prepareSpeedUp(request.walletAccountId, blockchain, txid, dto);
    } catch (error) {
      retryLater(response, error);
    }
  }

  @Post('incoming/:txid/speed-up')
  @HttpCode(201)
  @BlockchainParam()
  @ApiParam({ name: 'txid', description: 'The txid of an unconfirmed transaction that pays this wallet.' })
  @ApiCreatedResponse({
    type: BitcoinChildPaysForParentResponseDto,
    description:
      'The prepared child (child pays for parent) that spends the wallet’s outputs of the transaction to the wallet. ' +
      'A child of the same transaction prepared before and not submitted is ended. 404 `ParentNotFound` (also for ' +
      'a stored transaction that pays none of `addresses`); 409 `ParentConfirmed`, `ParentReplaced` (it left the ' +
      'mempool, or it is an out-of-date version of a payment its sender sped up or cancelled), ' +
      '`ParentIsOutgoingPayment`, `OutputNotSpendable`, `OutputAlreadySpent`; 422 `OutputBelowCost`, ' +
      '`AncestryUnknown` (the fee or chain of the transaction or of an unconfirmed ancestor is not stored yet; ' +
      'retryable), `ParentFeeSufficient` (the requested rate is not above `currentFeeRate`, the rate at which a ' +
      'miner takes the transaction with its unconfirmed ancestors now, rounded up to 0.1; the transaction may pay up ' +
      'to 0.1 less), `PsbtTooLarge`; ' +
      COMMON_ERRORS,
  })
  async speedUpIncoming(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Param('txid') txid: string,
    @Body() dto: BitcoinChildPaysForParentRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BitcoinChildPaysForParentResponseDto> {
    this.prepares.take(request.walletAccountId as string);
    try {
      return await this.send.prepareChildPaysForParent(request.walletAccountId, blockchain, txid, dto);
    } catch (error) {
      retryLater(response, error);
    }
  }
}
