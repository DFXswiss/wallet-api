import { Controller, HttpCode, HttpException, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiExtraModels, ApiOkResponse, ApiParam, ApiTags, getSchemaPath } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { ClientKeyService } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletFeatures } from '../config/wallet-features';
import { retryWhenBusy } from '../passkey/passkey.controller';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BlockchainParam, retryLater } from './bitcoin-send.controller';
import { BitcoinSendService } from './bitcoin-send.service';
import { PasswordConfirmationBeginResponseDto, TransactionConfirmationBeginResponseDto } from './bitcoin-submit.dto';
import { ConfirmationBeginLimiter } from './confirmation-begin-limiter';
import { TransactionConfirmations } from './transaction-confirmations';
import {
  WAYSTONE_CONFIRMATION_BLOCKCHAIN,
  WaystoneConfirmationTargets,
  sharedLiveMode,
} from '../waystone/live/live-confirmation';

/** The code of a 404 of the Bitcoin prepared payments, else undefined. */
function notFoundCode(error: unknown): unknown {
  return error instanceof HttpException && error.getStatus() === 404
    ? (error.getResponse() as { code?: unknown }).code
    : undefined;
}

/**
 * 404 `PrepareNotFound` of the Bitcoin prepared payments, or 404 `EsploraNotConfigured` of a blockchain the Bitcoin
 * routes do not answer here (`BitcoinRegtest` outside `loc`, src/bitcoin/chain/chain-networks.ts): either way no
 * Bitcoin prepared payment can have this id, so the Waystone target may answer (it answers only for `BitcoinRegtest` in
 * its shared mode, else the Bitcoin refusal stays).
 */
function isPrepareNotFound(error: unknown): boolean {
  const code = notFoundCode(error);
  return code === 'PrepareNotFound' || code === 'EsploraNotConfigured';
}

// The begin of a transaction confirmation (feature `transactionPasskeyConfirmation`, README.md "Transaction
// confirmation"). Guard order: BitcoinFamilyGuard (403 WalletFamilyDisabled), WalletFeatureGuard (403
// WalletFeatureDisabled while the feature is off, before the session check and any database access), SessionGuard, then
// the begin budget (its own, not the prepare budget) and the service.
@ApiTags('bitcoin')
@ApiBearerAuth()
@RequireWalletFeature('transactionPasskeyConfirmation')
@UseGuards(BitcoinFamilyGuard, WalletFeatureGuard, SessionGuard)
@Controller('wallet/bitcoin/:blockchain/prepare')
export class TransactionConfirmationController {
  /**
   * Whether the shared mode of the Waystone live path runs here: then `BitcoinRegtest` is the label of
   * its payments, and a miss of both lookups is 404 `PrepareNotFound`, also where the Bitcoin routes do not answer
   * `BitcoinRegtest`.
   */
  private readonly waystoneShared: boolean;

  constructor(
    private readonly send: BitcoinSendService,
    private readonly confirmations: TransactionConfirmations,
    private readonly clients: ClientKeyService,
    private readonly begins: ConfirmationBeginLimiter,
    private readonly waystone: WaystoneConfirmationTargets,
    config: ConfigService,
    features: WalletFeatures,
  ) {
    this.waystoneShared = sharedLiveMode(config, features);
  }

  /**
   * The refusal of a begin that found no target: the Bitcoin one, except 404 `PrepareNotFound` instead of 404
   * `EsploraNotConfigured` for `BitcoinRegtest` in the shared Waystone mode, where that label names Waystone payments.
   */
  private missing(blockchain: string, error: unknown): unknown {
    return this.waystoneShared &&
      blockchain === WAYSTONE_CONFIRMATION_BLOCKCHAIN &&
      notFoundCode(error) === 'EsploraNotConfigured'
      ? walletError(404, 'PrepareNotFound')
      : error;
  }

  @Post(':prepareId/confirm/begin')
  @HttpCode(200)
  @BlockchainParam()
  @ApiParam({
    name: 'prepareId',
    description:
      'A live, unsubmitted prepared payment of this account: a payment, a cancellation, a speed-up, a child or a DFX ' +
      'Ultra one.',
  })
  @ApiExtraModels(TransactionConfirmationBeginResponseDto, PasswordConfirmationBeginResponseDto)
  @ApiOkResponse({
    schema: {
      oneOf: [
        { $ref: getSchemaPath(TransactionConfirmationBeginResponseDto) },
        { $ref: getSchemaPath(PasswordConfirmationBeginResponseDto) },
      ],
      discriminator: {
        propertyName: 'kind',
        mapping: {
          passkey: getSchemaPath(TransactionConfirmationBeginResponseDto),
          password: getSchemaPath(PasswordConfirmationBeginResponseDto),
        },
      },
    },
    description:
      '`kind` `passkey`: WebAuthn request options for the active passkeys of the account. `kind` `password` (an ' +
      'e-mail account, feature `emailPasswordLogin`): the challenge of the e-mail login and its `keyParameters`, ' +
      'if any, passed through as its provider answered them (README.md, "Transaction confirmation"). Both carry ' +
      '`challenge`, `challengeId`, `prepareId` and `txid`; the challenge is bound to this prepared payment and this ' +
      'session, short-lived (`expiresAt` of `passkey`), single use. 404 `PrepareNotFound`, ' +
      '`PasskeyCredentialNotFound`; 409 ' +
      '`PrepareAlreadySubmitted`, `PaymentUnresolved`, `ConfirmationKeyMissing` (an e-mail account without a stored ' +
      'confirmation key signs in again); 410 `PrepareExpired` with `reason`, and every other refusal of ' +
      '`prepare/:prepareId/check`: the payment is checked before a challenge is made; 429 `PrepareRateLimited` (10 ' +
      'begins per minute, a budget of its own), `ChallengeRateLimited`; 503 `ChallengeLockBusy`, ' +
      '`ChainSyncStale`, `SpendLockBusy`.',
  })
  async begin(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Param('prepareId') prepareId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TransactionConfirmationBeginResponseDto | PasswordConfirmationBeginResponseDto> {
    const walletAccountId = request.walletAccountId as string;
    // A budget of its own, after the guards and before any service check: a confirmation (and its retry after a
    // dismissed passkey dialog) never takes the budget of `prepare`.
    this.begins.take(walletAccountId);
    let target;
    try {
      target = await this.send.confirmationTarget(walletAccountId, blockchain, prepareId);
    } catch (error) {
      // Only when no Bitcoin prepared payment of the account has this id: a payment of a stable Waystone live address
      // of the account (shared mode, `BitcoinRegtest` only; README.md "Welcome grant"). It never replaces a Bitcoin
      // target, and anything else keeps the Bitcoin refusal.
      target = isPrepareNotFound(error) ? await this.waystone.find(walletAccountId, blockchain, prepareId) : null;
      if (!target) {
        retryLater(response, this.missing(blockchain, error));
      }
    }
    const result = await retryWhenBusy(response, () =>
      this.confirmations.begin(
        walletAccountId,
        request.walletSessionKey as string,
        this.clients.keysOf(request),
        target,
        request.headers.origin,
      ),
    );
    if (result.kind === 'password') {
      // An e-mail account (README.md, "Transaction confirmation", "E-mail accounts"): the provider's challenge for this
      // payment, no WebAuthn options, and what the provider hands the device with it, if anything.
      const answer: PasswordConfirmationBeginResponseDto = {
        kind: 'password',
        challenge: result.challenge,
        challengeId: result.challengeId,
        prepareId: target.prepareId,
        txid: target.txid,
      };
      if (result.keyParameters !== undefined) {
        answer.keyParameters = result.keyParameters;
      }
      return answer;
    }
    const answer: TransactionConfirmationBeginResponseDto = {
      kind: 'passkey',
      ...result.options,
      challengeId: result.challengeId,
      prepareId: target.prepareId,
      txid: target.txid,
      expiresAt: result.expiresAt.toISOString(),
    };
    return answer;
  }
}
