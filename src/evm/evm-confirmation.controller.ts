import { Controller, Header, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiParam, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { ConfirmationBeginLimiter } from '../bitcoin/confirmation-begin-limiter';
import { TransactionConfirmations } from '../bitcoin/transaction-confirmations';
import { ClientKeyService } from '../common/client-key.service';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { retryWhenBusy } from '../passkey/passkey.controller';
import type { EvmConfirmationBegin } from './evm-api.types';
import { EvmNetworkGuard } from './evm-network.guard';
import { EVM_NETWORK_IDS, EvmNetworkId } from './evm-networks';
import { EvmPayments } from './evm-payments';

// The begin of the confirmation of an EVM payment (feature `transactionPasskeyConfirmation`, README.md "Transaction
// confirmation"). Guard order: EvmNetworkGuard, WalletFeatureGuard (403 WalletFeatureDisabled, before the session check
// and any database access), SessionGuard, then the one budget of all confirmation begins of the account.
@ApiTags('evm')
@ApiBearerAuth()
@RequireWalletFeature('transactionPasskeyConfirmation')
@UseGuards(EvmNetworkGuard, WalletFeatureGuard, SessionGuard)
@Controller('wallet/evm/:network/prepare')
export class EvmConfirmationController {
  constructor(
    private readonly payments: EvmPayments,
    private readonly confirmations: TransactionConfirmations,
    private readonly clients: ClientKeyService,
    private readonly begins: ConfirmationBeginLimiter,
  ) {}

  @Post(':prepareId/confirm/begin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiParam({ name: 'network', enum: EVM_NETWORK_IDS })
  @ApiParam({ name: 'prepareId', description: 'A payment of this account that is `prepared`.' })
  @ApiOkResponse({
    description:
      '`kind` `passkey`: WebAuthn request options for the active passkeys of the account; `kind` `password` (an ' +
      'e-mail account): the challenge of the e-mail login and its `keyParameters`. Both carry `challenge`, ' +
      '`challengeId` and `prepareId`; the challenge is 32 random bytes and the digest of the payment (network, ' +
      '`prepareId`, signing hash), bound to this session, short-lived, single use. 404 `PrepareNotFound` (also while ' +
      'it is not `prepared`), `PasskeyCredentialNotFound`; 409 `PrepareAlreadySubmitted`, `ConfirmationKeyMissing`; ' +
      '410 `PrepareExpired`; 429 `PrepareRateLimited`, `ChallengeRateLimited`; 503 `ChallengeLockBusy`.',
  })
  async begin(
    @Req() request: AuthenticatedRequest,
    @Param('network') network: EvmNetworkId,
    @Param('prepareId') prepareId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EvmConfirmationBegin> {
    const accountId = request.walletAccountId as string;
    this.begins.take(accountId);
    const target = await this.payments.confirmationTarget(accountId, network, prepareId);
    const begun = await retryWhenBusy(response, () =>
      this.confirmations.begin(
        accountId,
        request.walletSessionKey as string,
        this.clients.keysOf(request),
        target,
        request.headers.origin,
      ),
    );
    if (begun.kind === 'password') {
      const { challenge, challengeId, keyParameters } = begun;
      const keys = keyParameters === undefined ? {} : { keyParameters };
      return { kind: 'password', challenge, challengeId, prepareId: target.prepareId, ...keys };
    }
    const { options, challengeId } = begun;
    return { kind: 'passkey', ...options, challengeId, prepareId: target.prepareId };
  }
}
