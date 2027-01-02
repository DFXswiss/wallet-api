import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { BITCOIN_NETWORKS } from '../bitcoin/bitcoin-network';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { PRICE_CURRENCIES } from './price-periods';
import { BtcValueResponse, PriceValueService } from './price-value.service';

export class BtcValueDto {
  @ApiProperty({ description: 'The sats asked for, an integer as a decimal string.', example: '150000' })
  sats: string;

  @ApiProperty({ enum: PRICE_CURRENCIES })
  currency: string;

  @ApiProperty({ description: 'The value in `currency`, 2 decimals, rounded half-up.', example: '108.77' })
  value: string;

  @ApiProperty({ description: 'Source time of the price, ISO 8601.' })
  sourceTime: string;

  @ApiProperty({ description: 'True once the price is older than 120 seconds; it is still answered.' })
  stale: boolean;

  @ApiProperty({
    description:
      'True when `blockchain` names a test network (`BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`): its ' +
      'coins have no market value and are valued at the BTC mainnet price, as in `balance-history`. False for ' +
      '`Bitcoin` or without it.',
  })
  testValue: boolean;
}

// Feature `fiatValues`: 403 `WalletFeatureDisabled` while it is off, before anything else. Public, no session, like
// `GET /v1/wallet/prices`: the answer is the same for every caller and tells nothing about an account. It reads one
// table of this service's database (`price_quote`). A fresh answer carries `Cache-Control: public, max-age=<seconds>`
// (what is left of the 120 seconds), so the CDN may keep it that long; a stale one `no-cache`. Every error, the 403 of
// the switched-off feature included, carries `no-store` from the exception filter (WalletExceptionFilter; README.md,
// "Wallet families"), so no cache keeps a refusal.
@ApiTags('prices')
@RequireWalletFeature('fiatValues')
@UseGuards(WalletFeatureGuard)
@Controller('wallet/prices')
export class PriceValueController {
  constructor(private readonly values: PriceValueService) {}

  @Get('btc/value')
  @ApiQuery({ name: 'sats', description: 'Integer from 0 to 2100000000000000, without leading zeros.' })
  @ApiQuery({ name: 'currency', enum: PRICE_CURRENCIES })
  @ApiQuery({
    name: 'blockchain',
    required: false,
    enum: Object.keys(BITCOIN_NETWORKS),
    description:
      'The Bitcoin blockchain of the sats, as the `:blockchain` of the Bitcoin routes (`BitcoinTestnet4` and ' +
      '`BitcoinRegtest` only on loc; others answer 404 `EsploraNotConfigured`). A test network answers `testValue: true`.',
  })
  @ApiOkResponse({ type: BtcValueDto })
  async btcValue(
    @Query('sats') sats: unknown,
    @Query('currency') currency: unknown,
    @Query('blockchain') blockchain: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BtcValueResponse> {
    const { body, freshness } = await this.values.btcValue(sats, currency, blockchain);
    response.setHeader('Cache-Control', freshness.stale ? 'no-cache' : `public, max-age=${freshness.maxAgeSeconds}`);
    return body;
  }
}
