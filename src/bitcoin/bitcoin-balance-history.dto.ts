import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import { MAX_HISTORY_POINTS, PRICE_HISTORY_CURRENCIES, PRICE_HISTORY_PERIODS } from '../prices/price-history';
import { MAX_WALLET_ADDRESSES } from './bitcoin-limits';

// The decorators check only JSON type and presence (400 `BadRequest`). Count, format, and allowed values are checked
// by ChainBalanceHistoryService, which answers `AddressInvalid`, `CurrencyInvalid`, and `PeriodInvalid`.
export class BitcoinBalanceHistoryRequestDto {
  @ApiPropertyOptional({
    description:
      'BIP-84 receive and change addresses derived by the device (P2WPKH on the route network). Without addresses the ' +
      'history is of the addresses of the registered descriptors (`POST descriptor`); 404 `DescriptorNotRegistered` ' +
      'when there is none.',
    type: [String],
    minItems: 1,
    maxItems: MAX_WALLET_ADDRESSES,
  })
  @IsAbsentOr()
  @IsArray()
  @IsString({ each: true })
  addresses?: string[];

  @ApiProperty({ enum: PRICE_HISTORY_CURRENCIES })
  @IsString()
  currency: string;

  @ApiProperty({ enum: PRICE_HISTORY_PERIODS })
  @IsString()
  period: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'An imported seed of the account (M-03 part B) or a wallet of `GET /v1/wallet/wallets`: the history of its ' +
      "descriptors or addresses only. Without it the history is of the DFX Web Wallet's own wallet. Not together " +
      'with `addresses` (400 `WalletSelectorInvalid`).',
  })
  @IsAbsentOr()
  @IsString()
  importId?: string;

  @ApiPropertyOptional({
    enum: ['wpkh', 'tr', 'sh-wpkh', 'pkh'],
    description:
      'With `importId`: only the descriptor of this script type, or for a wallet of `GET /v1/wallet/wallets` the ' +
      'fixed addresses of this script type.',
  })
  @IsAbsentOr()
  @IsString()
  scriptType?: string;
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

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Once every address is synced, the time the sync service last confirmed the chain tip (ISO); null before.',
  })
  syncedAt: string | null;

  @ApiProperty({
    description:
      'True when every address is synced at the current tip and the chain index is at most 2 blocks behind its node. ' +
      'False while addresses sync or the index catches up; the points are then of the last synced state.',
  })
  complete: boolean;

  @ApiProperty({
    description:
      'Write time of the newest point of the price series of `currency` and `period` (ISO); a point filled from the source counts at its own time.',
  })
  pricesSyncedAt: string;

  @ApiProperty({
    description:
      'True once the price series is older than its limit for the period (as `freshness.stale` of ' +
      '`prices/btc/history`); `fiat` is then valued with the last synced series.',
  })
  pricesStale: boolean;

  @ApiProperty({ type: [BitcoinBalancePointDto], description: `At most ${MAX_HISTORY_POINTS} points, oldest first.` })
  points: BitcoinBalancePointDto[];
}
