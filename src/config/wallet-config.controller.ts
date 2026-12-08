import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import { WalletConfigResponse, WalletFamilies } from './wallet-families';
import { WalletFeature, WalletFeatures } from './wallet-features';

class WalletFamiliesDto {
  @ApiProperty({ description: 'Bitcoin on-chain', example: true })
  bitcoin: boolean;

  @ApiProperty({ description: 'Spark and Lightning', example: false })
  spark: boolean;

  @ApiProperty({ description: 'EVM chains', example: false })
  evm: boolean;
}

class WalletFeaturesDto {
  @ApiProperty({ description: 'Central registry of networks and assets (GET /v1/wallet/assets)', example: false })
  assetList: boolean;

  @ApiProperty({
    description: 'PDF receipt of a chain transaction (GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt)',
    example: false,
  })
  chainReceipts: boolean;

  @ApiProperty({ description: 'EUR and CHF balances of the linked DFX account (GET /v1/wallet/fiat)', example: false })
  fiatBalances: boolean;
}

export type WalletConfigAnswer = WalletConfigResponse & { features: Record<WalletFeature, boolean> };

class WalletConfigDto implements WalletConfigAnswer {
  @ApiProperty({ type: WalletFamiliesDto })
  families: WalletFamiliesDto;

  @ApiProperty({ type: WalletFeaturesDto })
  features: WalletFeaturesDto;
}

@ApiTags('config')
@Controller('wallet/config')
export class WalletConfigController {
  constructor(
    private readonly families: WalletFamilies,
    private readonly features: WalletFeatures,
  ) {}

  // Public: the app shows exactly the families and features that are true here.
  @Get()
  @ApiOkResponse({ type: WalletConfigDto })
  get(): WalletConfigAnswer {
    return { ...this.families.toResponse(), features: this.features.toResponse() };
  }
}
