import { ApiProperty } from '@nestjs/swagger';
import { WALLET_FAMILIES, WalletFamily } from '../config/wallet-families';

export class WalletNetworkDto {
  @ApiProperty({ description: 'Network id, as in the Bitcoin routes, for example `Bitcoin` or `BitcoinMutinynet`.' })
  id: string;

  @ApiProperty({ description: 'Display name.' })
  name: string;

  @ApiProperty({ enum: WALLET_FAMILIES, description: 'The wallet family of the network (GET /v1/wallet/config).' })
  family: WalletFamily;

  @ApiProperty({ description: 'True for a test network (never returned on prd).' })
  testnet: boolean;
}

export class WalletAssetDto {
  @ApiProperty({ description: 'Stable key `<network id>:<symbol>`, for example `Bitcoin:BTC`.' })
  id: string;

  @ApiProperty({
    description:
      'Key of the asset this entry is a form of, for example `BTC` for `Bitcoin:BTC` and `Spark:BTC`: entries with the ' +
      'same key are the same asset. Opaque: compare it, do not take it apart. It does not say which holding of ' +
      '`GET /v1/wallet/portfolio` an entry is in; only `parts` of the holding does.',
  })
  asset: string;

  @ApiProperty({ description: 'The id of its network.' })
  network: string;

  @ApiProperty({ enum: WALLET_FAMILIES })
  family: WalletFamily;

  @ApiProperty()
  symbol: string;

  @ApiProperty({ description: 'Display name.' })
  name: string;

  @ApiProperty({ description: 'Decimal places of the smallest unit (8 for BTC).' })
  decimals: number;

  @ApiProperty({ enum: ['native', 'token'] })
  type: 'native' | 'token';

  @ApiProperty({ type: String, nullable: true, description: 'Contract address of a token; null for a native coin.' })
  contractAddress: string | null;

  @ApiProperty({ description: 'The wallet can send this asset.' })
  send: boolean;

  @ApiProperty({ description: 'The wallet can receive this asset.' })
  receive: boolean;

  @ApiProperty({ description: 'Display order, ascending; the list is already sorted by it.' })
  sortOrder: number;
}

export class WalletAssetListDto {
  @ApiProperty({ type: [WalletNetworkDto] })
  networks: WalletNetworkDto[];

  @ApiProperty({ type: [WalletAssetDto] })
  assets: WalletAssetDto[];

  @ApiProperty({
    description:
      'When the registry last changed (ISO): an entry added, changed, or removed. A family switched on or off by a ' +
      'deploy changes the lists without moving it.',
  })
  updatedAt: string;
}
