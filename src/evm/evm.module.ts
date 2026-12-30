import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { EvmNetworkGuard } from './evm-network.guard';
import { EvmReadStore } from './evm-read.store';
import { EvmController } from './evm.controller';

/** The routes of the family `evm` (docs/evm-foundation.md, section 10). */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [EvmController],
  providers: [EvmNetworkGuard, EvmReadStore],
  exports: [EvmReadStore],
})
export class EvmModule {}
