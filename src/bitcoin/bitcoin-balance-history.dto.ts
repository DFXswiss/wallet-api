import { ApiProperty } from '@nestjs/swagger';
import { IsArray, IsString } from 'class-validator';
import { MAX_HISTORY_POINTS, PRICE_HISTORY_CURRENCIES, PRICE_HISTORY_PERIODS } from '../prices/price-history';
import { MAX_WALLET_ADDRESSES } from './bitcoin-limits';

// The decorators check only JSON type and presence (400 `BadRequest`). Count, format, and allowed values are checked
// by BitcoinBalanceHistoryService, which answers `AddressInvalid`, `CurrencyInvalid`, and `PeriodInvalid`.
export class BitcoinBalanceHistoryRequestDto {
  @ApiProperty({
    description: 'BIP-84 receive and change addresses derived by the device (P2WPKH on the route network).',
    type: [String],
    minItems: 1,
    maxItems: MAX_WALLET_ADDRESSES,
  })
  @IsArray()
  @IsString({ each: true })
  addresses: string[];

  @ApiProperty({ enum: PRICE_HISTORY_CURRENCIES })
  @IsString()
  currency: string;

  @ApiProperty({ enum: PRICE_HISTORY_PERIODS })
  @IsString()
  period: string;
}

export class BitcoinBalancePointDto {
  @ApiProperty({ description: 'Unix seconds.' })
  time: number;

  @ApiProperty({ description: 'Balance in sats as a decimal string.' })
  btc: string;

  @ApiProperty({ description: 'Balance valued at the BTC price at `time`, rounded to 2 decimals.' })
  fiat: number;
}

export class BitcoinBalanceHistoryResponseDto {
  @ApiProperty()
  blockchain: string;

  @ApiProperty({ enum: PRICE_HISTORY_CURRENCIES })
  currency: string;

  @ApiProperty({ enum: PRICE_HISTORY_PERIODS })
  period: string;

  @ApiProperty({
    description: 'True on test networks: `fiat` uses the BTC mainnet price although the coins have no market value.',
  })
  testValue: boolean;

  @ApiProperty({ description: 'False when the history was capped and `points` start later than the period.' })
  complete: boolean;

  @ApiProperty({ type: [BitcoinBalancePointDto], description: `At most ${MAX_HISTORY_POINTS} points, oldest first.` })
  points: BitcoinBalancePointDto[];
}
