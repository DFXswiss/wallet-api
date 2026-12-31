import {
  Body,
  CanActivate,
  Controller,
  Get,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';
import type { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';
import { WalletFamilies } from '../config/wallet-families';
import { WalletFeatures } from '../config/wallet-features';
import { WalletLookups } from '../config/wallet-lookups';
import { WalletNetworks } from '../config/wallet-networks';
import { MAX_DESTINATION_INPUT_LENGTH } from '../destination/destination.dto';
import { MAX_SATS } from '../spark/spark.dto';
import { LnurlLookupService } from './lnurl-lookup.service';

export class CreateLnurlLookupDto {
  /**
   * What was scanned or pasted: an LNURL, an `lnurlp://` URI, a DFX payment link or a BIP-21 URI with one of them; only a
   * pay request of a listed DFX host is looked up (a Lightning address is refused, `LnurlLookupService.create`).
   */
  @IsString()
  @Length(1, MAX_DESTINATION_INPUT_LENGTH)
  @Matches(/\S/)
  input: string;

  /** For a pay request without a fixed amount: the amount the user chose, in whole sats. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_SATS)
  amountSats?: number;

  /** For a renewal: the amount the user saw before, in sats; a fixed amount that differs ends `amountChanged`. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_SATS)
  seenAmountSats?: number;
}

export class LnurlLookupQueryDto {
  /** Long poll: how long to wait while the lookup is pending (0 answers at once), 0 to 20. */
  @IsOptional()
  @Matches(/^(?:[0-9]|1[0-9]|20)$/)
  waitSeconds?: string;
}

/** Lookups written per wallet account and minute, in each running instance: a scan, an amount, a renewal. */
export const LNURL_LOOKUPS_PER_WINDOW = 20;
export const LNURL_LOOKUP_WINDOW_MS = 60 * 1000;
export const LNURL_LOOKUP_LIMITER_MAX_ACCOUNTS = 100_000;

/** The per-account budget of `POST /v1/wallet/lnurl/lookups` in this instance. */
@Injectable()
export class LnurlLookupLimiter {
  readonly limiter = new SlidingWindowLimiter(
    LNURL_LOOKUPS_PER_WINDOW,
    LNURL_LOOKUP_WINDOW_MS,
    LNURL_LOOKUP_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `LnurlLookupRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'LnurlLookupRateLimited');
    }
  }
}

/**
 * Refuses the lookup routes before the session is checked: 403 `WalletFamilyDisabled` while the spark family is off
 * (Lightning is paid only through Spark), 403 `WalletNetworkDisabled` while the network Lightning is switched off (a
 * lookup pays an invoice; README.md, "Wallet networks"), else 403 `LookupDisabled` while both the lookup `lnurl` and the
 * feature `openCryptoPay` are off. While one of them is on, the service refuses the targets of the other
 * (`LnurlLookupService.assertTargetEnabled`), which only the request or the stored lookup names.
 */
@Injectable()
export class LnurlLookupGuard implements CanActivate {
  constructor(
    private readonly families: WalletFamilies,
    private readonly lookups: WalletLookups,
    private readonly networks: WalletNetworks,
    private readonly features: WalletFeatures,
  ) {}

  canActivate(): true {
    this.families.assertEnabled('spark');
    this.networks.assertSwitchedOn('Lightning');
    if (!this.features.isEnabled('openCryptoPay')) {
      this.lookups.assertEnabled('lnurl');
    }
    return true;
  }
}

/**
 * The LNURL lookups of scan to pay (README.md, "Lookups"; docs/spark-scan-to-pay.md). Guard order: the spark family and
 * the switches (403), the session (401), the body (400), the budget (429 `LnurlLookupRateLimited`, POST only), the switch
 * of the target (403).
 */
@ApiTags('lnurl')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description:
    'WalletFamilyDisabled while spark is off, WalletNetworkDisabled while Lightning is off, else LookupDisabled while ' +
    'lnurl and openCryptoPay are off; WalletFeatureDisabled for an OpenCryptoPay link while openCryptoPay is off, ' +
    'LookupDisabled for every other target while lnurl is off.',
})
@UseGuards(LnurlLookupGuard, SessionGuard)
@Controller('wallet/lnurl/lookups')
export class LnurlLookupController {
  constructor(
    private readonly lookups: LnurlLookupService,
    private readonly limiter: LnurlLookupLimiter,
  ) {}

  @Post()
  create(@Req() request: AuthenticatedRequest, @Body() dto: CreateLnurlLookupDto) {
    this.limiter.take(request.walletAccountId as string);
    return this.lookups.create(request.walletAccountId as string, dto);
  }

  /** No body: looks the lookup up again with the amount the user saw (renewal of a send whose invoice ran out). */
  @Post(':id/renew')
  renew(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    this.limiter.take(request.walletAccountId as string);
    return this.lookups.renew(request.walletAccountId as string, id);
  }

  @Get(':id')
  lookup(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: LnurlLookupQueryDto,
  ) {
    const signal = { aborted: false };
    // `close` also follows a normal answer; only a close before the answer was written means the client has gone.
    response.on('close', () => {
      if (!response.writableFinished) {
        signal.aborted = true;
      }
    });
    const waitSeconds = query.waitSeconds === undefined ? 0 : Number(query.waitSeconds);
    return this.lookups.lookup(request.walletAccountId as string, id, waitSeconds, signal);
  }
}
