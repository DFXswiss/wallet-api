import { ApiProperty } from '@nestjs/swagger';
import { SWAP_LOGINS, SWAP_PAYMENTS, SwapLogin, SwapPayment } from './swap-networks';

class SwapAssetDto {
  @ApiProperty({ description: 'The id of the asset in GET /v1/wallet/assets.', example: 'Bitcoin:BTC' })
  assetId: string;

  @ApiProperty({
    description: 'The wallet network the coins move on. `Lightning` moves the balance of the Spark wallet.',
    example: 'Bitcoin',
  })
  networkId: string;

  @ApiProperty({ description: 'The id of the asset at DFX: `sourceAsset.id` or `targetAsset.id` of the order.' })
  dfxAssetId: number;
}

export class SwapSourceDto extends SwapAssetDto {
  @ApiProperty({ enum: SWAP_PAYMENTS, description: 'How the wallet pays the deposit of the swap (README.md, "Swap").' })
  payment: SwapPayment;
}

export class SwapTargetDto extends SwapAssetDto {
  @ApiProperty({
    enum: SWAP_LOGINS,
    description: 'The wallet address the DFX session must be signed in with: DFX pays a swap out to that address.',
  })
  login: SwapLogin;
}

export class SwapAssetListDto {
  @ApiProperty({
    type: String,
    nullable: true,
    format: 'date-time',
    description: "When DFX's asset list was last read, or null before the first read.",
  })
  updated: string | null;

  @ApiProperty({
    type: [SwapSourceDto],
    description:
      'What can be swapped. A pair is every source with every target of another `assetId`. Empty, like `targets`, ' +
      "while DFX's list was never read or was last read more than 60 minutes ago.",
  })
  sources: SwapSourceDto[];

  @ApiProperty({ type: [SwapTargetDto], description: 'What can be received.' })
  targets: SwapTargetDto[];
}
