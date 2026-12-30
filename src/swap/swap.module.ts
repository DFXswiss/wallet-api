import { Module } from '@nestjs/common';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { SwapAssetStore } from './swap-asset.store';
import { SwapController } from './swap.controller';
import { SwapService } from './swap.service';

@Module({
  imports: [WalletConfigModule],
  controllers: [SwapController],
  providers: [WalletFeatureGuard, SwapAssetStore, SwapService],
})
export class SwapModule {}
