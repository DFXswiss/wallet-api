import { Body, Controller, Get, Header, HttpCode, Logger, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Allow, IsBoolean, IsInt, IsOptional, IsString } from 'class-validator';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../../auth/session.guard';
import { walletError } from '../../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../../config/wallet-feature.guard';
import { RequireWalletNetwork, WalletNetworkGuard } from '../../config/wallet-network.guard';
import { WalletFeatures } from '../../config/wallet-features';
import { WAYSTONE_RULES_VERSION } from '../drafts';
import { admitWaystone } from '../waystone-regtest.controller';
import { WaystoneRegtestLimiter } from '../waystone-regtest.limiter';
import {
  SHARED_EXPLORER_URL,
  WaystoneLiveConfig,
  WaystoneMode,
  liveAvailable,
  readWaystoneLiveConfig,
} from './live-config';
import { TRIPLE_KEY_TYPE } from './live-keys';
import {
  LiveAccountAnswer,
  LiveAddressAnswer,
  LiveFaucetAnswer,
  LiveGate,
  LivePrepareAnswer,
  LiveSubmitAnswer,
  WaystoneLiveService,
} from './live.service';

const RULES_VERSION_PROPERTY = {
  type: Number,
  enum: [WAYSTONE_RULES_VERSION],
  description:
    'The rules generation the client signs for (docs/waystone-rules.md). Without it, or with any other value, the ' +
    'answer is 503 WaystoneNodeUnavailable and nothing changes.',
};

// The decorators check only the JSON types (400 `BadRequest`); the values are checked by the service.
export class LiveAddressRequestDto {
  @ApiProperty(RULES_VERSION_PROPERTY)
  // Kept by the whitelist but not validated here: a client of an earlier generation sends none and gets 503, no 400.
  @Allow()
  rulesVersion?: unknown;

  @ApiProperty({ enum: [TRIPLE_KEY_TYPE] })
  @IsString()
  keyType: string;

  @ApiProperty({
    description:
      'The whole public key of the wallet profile of the standard (https://waystone.info/standard/), its key type byte ' +
      'included, in lower-case hex.',
  })
  @IsString()
  publicKey: string;

  @ApiProperty({ description: 'The `bcrt1z` address the device computed; it must be the one of the key.' })
  @IsString()
  address: string;

  @ApiProperty({
    required: false,
    description:
      'True when the key is the stable live key of the wallet (the same on every unlock), not a disposable one: the ' +
      'opt-in of the once-only welcome grant of the shared test network (feature waystoneWelcomeGrant). Absent or ' +
      'false: no grant. Required in the shared mode (400 WaystoneStableAddressRequired).',
  })
  @IsOptional()
  @IsBoolean()
  stableAddress?: boolean;
}

export class LivePrepareRequestDto {
  @ApiProperty(RULES_VERSION_PROPERTY)
  @Allow()
  rulesVersion?: unknown;

  @ApiProperty({ description: 'A Waystone address of the test network (https://waystone.info/standard/).' })
  @IsString()
  destination: string;

  @ApiProperty({ description: 'Sats to send, at least 1000.' })
  @IsInt()
  amountSats: number;
}

export class LiveSubmitRequestDto {
  @ApiProperty()
  @IsString()
  prepareId: string;

  @ApiProperty({
    description: 'The prepared transaction with a witness [signature, leaf script, control block] per input.',
  })
  @IsString()
  signedTx: string;

  @ApiProperty({
    required: false,
    description:
      'Feature `transactionPasskeyConfirmation`, for a payment of a stable address (README.md, "Welcome grant"): the ' +
      'answer to the challenge of POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/:prepareId/confirm/begin, in the ' +
      'form of the Bitcoin submit (a passkey assertion, or `{ challengeId, signature }` of an e-mail account). 403 ' +
      '`TransactionConfirmationRequired` without it, 400 `TransactionConfirmationInvalid` for one that is not valid for ' +
      'exactly this payment, account and session, or is used or expired. Ignored for a disposable address and while ' +
      'the feature is off.',
  })
  // Kept by the whitelist but not validated here, as `confirmation` of the Bitcoin submit: the service answers every
  // malformed value with 400 `TransactionConfirmationInvalid` while it is needed, and ignores it otherwise.
  @Allow()
  confirmation?: unknown;
}

/**
 * `/v1/wallet/waystone/regtest/live` (feature `waystoneRegtest`, README.md "Live regtest path"): the live regtest path
 * of the Waystone experiment, answered from the database of this service only; the sync service alone talks to the
 * patched regtest node. Order: WalletFeatureGuard (403 `WalletFeatureDisabled`), WalletNetworkGuard (403
 * `WalletNetworkDisabled` while the network `Waystone` is switched off), SessionGuard (401), the JSON types
 * (400 `BadRequest`), the budget (429 `WaystoneRateLimited`), the regtest check (403 `WaystoneRegtestUnavailable`),
 * the node (503 `WaystoneNodeUnavailable` while the path is off - the isolated mode without its node variables or
 * on `stg` or `prd`, an unset or unknown `WAYSTONE_REGTEST_MODE` - and on every route but `account` while the sync
 * service has not seen the node usable within the last minute; the same answer for an `address` or `prepare` request
 * that does not name the rules generation of this service, docs/waystone-rules.md), then the service. In the shared
 * mode the faucet answers 403 `WaystoneFaucetUnavailable` after the regtest check, without looking at the node
 * (live-config.ts). The answers are never cached.
 */
@ApiTags('waystone')
@ApiBearerAuth()
@RequireWalletFeature('waystoneRegtest')
@RequireWalletNetwork('Waystone')
@UseGuards(WalletFeatureGuard, WalletNetworkGuard, SessionGuard)
@Controller('wallet/waystone/regtest/live')
export class WaystoneLiveController {
  private readonly live: WaystoneLiveConfig;
  private readonly available: boolean;
  /**
   * The stable address and the welcome grant act only in the shared mode on an environment of the shared mode
   * (`available` says so in the shared mode), the grant only with its switch besides (README.md, "Welcome grant").
   */
  private readonly gate: LiveGate;

  constructor(
    private readonly service: WaystoneLiveService,
    private readonly limiter: WaystoneRegtestLimiter,
    private readonly config: ConfigService,
    features: WalletFeatures,
  ) {
    this.live = readWaystoneLiveConfig((name) => config.get<string>(name));
    this.available = liveAvailable(this.live, config.get<string>('ENVIRONMENT'));
    const stable = this.live.mode === 'shared' && this.available;
    this.gate = { stable, grant: stable && features.isEnabled('waystoneWelcomeGrant') };
    const logger = new Logger(WaystoneLiveController.name);
    if (this.live.mode === null) {
      logger.warn(
        this.live.modeUnset
          ? 'WAYSTONE_REGTEST_MODE is not set: outside loc it must be isolated or shared; the live path is off'
          : 'WAYSTONE_REGTEST_MODE ignored: only isolated or shared is accepted; the live path is off',
      );
    } else if (this.live.node !== null && !this.available) {
      // A configured mode this environment does not run: the isolated one on `stg` or `prd`.
      logger.warn(`the ${this.live.mode} Waystone mode does not run in this environment; the live path is off`);
    }
    if (this.live.explorerIgnored) {
      logger.warn(
        this.live.mode === 'shared'
          ? `WAYSTONE_REGTEST_EXPLORER_URL ignored: only ${SHARED_EXPLORER_URL} is accepted in the shared mode`
          : 'WAYSTONE_REGTEST_EXPLORER_URL ignored: only http://127.0.0.1:<port>/ is accepted',
      );
    }
  }

  /** The common checks; with `needsNode`, also a node the sync service saw usable within the last minute. */
  private async admit(
    kind: 'liveRead' | 'liveWrite',
    request: AuthenticatedRequest,
    response: Response,
    needsNode: boolean,
  ): Promise<string> {
    const walletAccountId = admitWaystone(this.limiter, this.config, kind, request, response);
    if (!this.available || (needsNode && (await this.service.nodeState()).status !== 'ok')) {
      throw walletError(503, 'WaystoneNodeUnavailable');
    }
    return walletAccountId;
  }

  /**
   * The checks of a request that leads to a signature (`address`, `prepare`): also the rules generation it names. A
   * client of an earlier generation is told what it already shows as not available, and nothing changes.
   */
  private async admitSigner(
    dto: { rulesVersion?: unknown },
    request: AuthenticatedRequest,
    response: Response,
  ): Promise<string> {
    const walletAccountId = await this.admit('liveWrite', request, response, true);
    if (dto.rulesVersion !== WAYSTONE_RULES_VERSION) {
      throw walletError(503, 'WaystoneNodeUnavailable');
    }
    return walletAccountId;
  }

  @Post('address')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'The stored live address of the account and its scriptPubKey.' })
  async address(
    @Req() request: AuthenticatedRequest,
    @Body() dto: LiveAddressRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LiveAddressAnswer> {
    return this.service.registerAddress(await this.admitSigner(dto, request, response), dto, this.gate);
  }

  @Post('faucet')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'The queued faucet request; the sync service pays it on the regtest node.' })
  async faucet(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LiveFaucetAnswer> {
    if (this.live.mode === 'shared') {
      // The shared network has no faucet: the operator funds test addresses privately.
      admitWaystone(this.limiter, this.config, 'liveWrite', request, response);
      if (!this.available) {
        throw walletError(503, 'WaystoneNodeUnavailable');
      }
      throw walletError(403, 'WaystoneFaucetUnavailable');
    }
    return this.service.requestFaucet(await this.admit('liveWrite', request, response, true));
  }

  @Get('account')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'The live account from the database, with the state of the node.' })
  async account(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LiveAccountAnswer> {
    return this.service.account(
      await this.admit('liveRead', request, response, false),
      this.live.explorerUrl,
      this.live.mode as WaystoneMode,
      this.gate,
    );
  }

  @Post('prepare')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'An unsigned payment of the live address; its UTXOs are locked for ten minutes.' })
  async prepare(
    @Req() request: AuthenticatedRequest,
    @Body() dto: LivePrepareRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LivePrepareAnswer> {
    return this.service.prepare(await this.admitSigner(dto, request, response), dto);
  }

  @Post('submit')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'The queued payment; the sync service mines it on the regtest node.' })
  async submit(
    @Req() request: AuthenticatedRequest,
    @Body() dto: LiveSubmitRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LiveSubmitAnswer> {
    // The session key binds the transaction confirmation of a stable address's payment to this session.
    return this.service.submit(
      await this.admit('liveWrite', request, response, true),
      dto,
      request.walletSessionKey as string,
      this.gate,
    );
  }
}
