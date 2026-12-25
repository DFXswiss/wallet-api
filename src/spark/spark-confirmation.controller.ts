import { Controller, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiParam, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { ConfirmationBeginLimiter } from '../bitcoin/confirmation-begin-limiter';
import { ClientKeyService } from '../common/client-key.service';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { retryWhenBusy } from '../passkey/passkey.controller';
import { WalletNetworks } from '../config/wallet-networks';
import { SparkFamilyGuard } from './spark-family.guard';
import { storedSendNetwork } from './spark-networks';
import { SparkService } from './spark.service';

// The begin of the passkey confirmation of a Spark send (feature `transactionPasskeyConfirmation`, README.md
// "Transaction confirmation", "Spark sends"). Guard order: SparkFamilyGuard (403 WalletFamilyDisabled),
// WalletFeatureGuard (403 WalletFeatureDisabled while the feature is off, before the session check and any database
// access), SessionGuard, the network of the send (403 WalletNetworkDisabled while it is switched off), then the begin
// budget (the one of the confirmation begins) and the service.
@ApiTags('spark')
@ApiBearerAuth()
@RequireWalletFeature('transactionPasskeyConfirmation')
@UseGuards(SparkFamilyGuard, WalletFeatureGuard, SessionGuard)
@Controller('wallet/spark/send')
export class SparkConfirmationController {
  constructor(
    private readonly spark: SparkService,
    private readonly clients: ClientKeyService,
    private readonly begins: ConfirmationBeginLimiter,
    private readonly networks: WalletNetworks,
  ) {}

  @Post(':id/confirm/begin')
  @HttpCode(200)
  @ApiParam({ name: 'id', description: 'A prepared, unexpired send of this account with its amount and fee.' })
  @ApiOkResponse({
    description:
      '`kind` `passkey`: WebAuthn request options for the active passkeys of the account; `kind` `password` (an ' +
      'e-mail account): the challenge of the e-mail login and its `keyParameters`. Both carry `challenge`, ' +
      '`challengeId` and `sendId`; the challenge is 32 random bytes and the digest of the send (its id, request id, ' +
      'destination, amount, fee and leaf swap), bound to this session, short-lived, single use. 404 ' +
      '`SparkRequestNotFound`, `PasskeyCredentialNotFound`; 409 `SparkRequestClosed`, `ConfirmationKeyMissing`; 410 ' +
      '`SparkRequestExpired`; 429 `PrepareRateLimited` (10 begins per minute), `ChallengeRateLimited`; 503 ' +
      '`ChallengeLockBusy`.',
  })
  async begin(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const walletAccountId = request.walletAccountId as string;
    // A send of a network that is switched off is not confirmed (README.md, "Wallet networks"); 404 as the send route.
    const network = storedSendNetwork((await this.spark.send(walletAccountId, id)).destination);
    if (network) {
      this.networks.assertSwitchedOn(network);
    }
    this.begins.take(walletAccountId);
    const result = await retryWhenBusy(response, () =>
      this.spark.beginConfirmation(
        walletAccountId,
        request.walletSessionKey as string,
        this.clients.keysOf(request),
        id,
        request.headers.origin,
      ),
    );
    if (result.kind === 'password') {
      const { kind, challenge, challengeId, keyParameters, sendId } = result;
      return { kind, challenge, challengeId, sendId, ...(keyParameters !== undefined ? { keyParameters } : {}) };
    }
    return { kind: 'passkey', ...result.options, challengeId: result.challengeId, sendId: result.sendId };
  }
}
