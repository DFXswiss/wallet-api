import { Body, Controller, Header, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsArray, IsInt, IsOptional, IsString } from 'class-validator';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { REGTEST_ENVIRONMENTS } from '../bitcoin/chain/chain-networks';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { RequireWalletNetwork, WalletNetworkGuard } from '../config/wallet-network.guard';
import { P2MR_VERIFY_ERRORS, P2mrVerifyResult } from './p2mr-verify';
import { WaystoneBudget, WaystoneRegtestLimiter } from './waystone-regtest.limiter';
import { PrepareAnswer, VerifyRequest, WaystoneRegtestService } from './waystone-regtest.service';

// The decorators check only the JSON types (400 `BadRequest`); the values are checked by the service (400
// `WaystonePublicKeyInvalid`, `WaystoneRequestInvalid`).
export class WaystonePrepareRequestDto {
  @ApiProperty({
    description:
      'The whole Wayscript public key of a disposable key the device made for this run, lower-case hex: the key type ' +
      'byte (bits 0x01 secp256k1, 0x02 secp521r1, 0x40 SHRINCS) and the key of each component (32, 66, 48 bytes).',
  })
  @IsString()
  publicKey: string;
}

export class WaystoneVerifyRequestDto implements VerifyRequest {
  @ApiProperty({ description: 'The transaction without witness data, hex, at most 100000 bytes and 8 inputs.' })
  @IsString()
  unsignedTx: string;

  @ApiProperty({
    description: 'One previous output per input, in input order: `{ amountSats: integer, scriptPubKey: hex }`.',
    type: 'array',
    items: { type: 'object' },
  })
  @IsArray()
  prevouts: unknown[];

  @ApiProperty({ description: 'The input whose witness is checked.' })
  @IsInt()
  inputIndex: number;

  @ApiProperty({ description: 'The witness stack of that input, hex, at most 16 elements of at most 6000 bytes.' })
  @IsArray()
  @IsString({ each: true })
  witness: string[];

  @ApiPropertyOptional({
    description:
      'The annexes of the other inputs, one entry per input: hex, or null for an input without one (and for the ' +
      'checked input). Absent: no other input has one.',
    type: 'array',
    items: { type: 'string', nullable: true },
  })
  @IsOptional()
  @IsArray()
  annexes?: unknown[];
}

export class WaystoneVerifyAnswerDto implements P2mrVerifyResult {
  @ApiProperty()
  valid: boolean;

  @ApiPropertyOptional({ enum: P2MR_VERIFY_ERRORS })
  error?: P2mrVerifyResult['error'];

  @ApiPropertyOptional({ description: 'The leaf version of the control block.' })
  leafVersion?: number;

  @ApiPropertyOptional({ description: 'The Merkle root the script and the control block lead to, hex.' })
  merkleRoot?: string;
}

/**
 * The checks of every Waystone route after the guards and the JSON types: the per-account budget (429
 * `WaystoneRateLimited` with the limiter's whole seconds as `retryAfter` in the body and as `Retry-After`), then the
 * regtest check (403 `WaystoneRegtestUnavailable` outside the environments of the experiment, `REGTEST_ENVIRONMENTS`,
 * also without an `ENVIRONMENT`).
 */
export function admitWaystone(
  limiter: WaystoneRegtestLimiter,
  config: ConfigService,
  kind: WaystoneBudget,
  request: AuthenticatedRequest,
  response: Response,
): string {
  const walletAccountId = request.walletAccountId as string;
  const retryAfter = limiter.take(kind, walletAccountId);
  if (retryAfter !== undefined) {
    // The same seconds in the header and the body: clients that cannot read response headers use `retryAfter`.
    response.setHeader('Retry-After', String(retryAfter));
    throw walletError(429, 'WaystoneRateLimited', { retryAfter });
  }
  if (!REGTEST_ENVIRONMENTS.includes(config.get<string>('ENVIRONMENT') ?? '')) {
    throw walletError(403, 'WaystoneRegtestUnavailable');
  }
  return walletAccountId;
}

/**
 * `/v1/wallet/waystone/regtest` (feature `waystoneRegtest`, README.md "Waystone regtest experiment"): a regtest-only
 * P2MR experiment of the Waystone drafts, computed in the process. Order: WalletFeatureGuard (403 `WalletFeatureDisabled` while the
 * feature is off), WalletNetworkGuard (403 `WalletNetworkDisabled` while the network `Waystone` is switched off),
 * SessionGuard (401), the ValidationPipe (JSON types only), the per-account budget (429
 * `WaystoneRateLimited`), the regtest check (403 `WaystoneRegtestUnavailable` outside the environments of the
 * experiment, `REGTEST_ENVIRONMENTS`, so always on `prd`), then the service: no database, no outbound call, nothing stored or broadcast.
 * The answers are never cached.
 */
@ApiTags('waystone')
@ApiBearerAuth()
@RequireWalletFeature('waystoneRegtest')
@RequireWalletNetwork('Waystone')
@UseGuards(WalletFeatureGuard, WalletNetworkGuard, SessionGuard)
@Controller('wallet/waystone/regtest')
export class WaystoneRegtestController {
  constructor(
    private readonly waystone: WaystoneRegtestService,
    private readonly limiter: WaystoneRegtestLimiter,
    private readonly config: ConfigService,
  ) {}

  private admit(kind: WaystoneBudget, request: AuthenticatedRequest, response: Response): void {
    admitWaystone(this.limiter, this.config, kind, request, response);
  }

  @Post('prepare')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'The P2MR output of the key and a synthetic spend of it, never broadcast.' })
  prepare(
    @Req() request: AuthenticatedRequest,
    @Body() dto: WaystonePrepareRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): PrepareAnswer {
    this.admit('prepare', request, response);
    return this.waystone.prepare(dto.publicKey);
  }

  @Post('verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: WaystoneVerifyAnswerDto, description: 'Whether the witness of the input is valid.' })
  verify(
    @Req() request: AuthenticatedRequest,
    @Body() dto: WaystoneVerifyRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): P2mrVerifyResult {
    this.admit('verify', request, response);
    return this.waystone.verify(dto);
  }
}
