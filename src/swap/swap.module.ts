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
  // The Bitcoin prepare and the Spark send take only a swap into a target that is offered now.
  exports: [SwapService],
})
export class SwapModule {}
