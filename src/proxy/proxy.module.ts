import { Module } from '@nestjs/common';
import { ChainModule } from '../bitcoin/chain/chain.module';
import { WalletConfigModule } from '../config/config.module';
import { ProxyController } from './proxy.controller';

/** The public Esplora paths, answered from the database (docs/sync-migration-plan.md, step 3); nothing is forwarded. */
@Module({
  imports: [ChainModule, WalletConfigModule],
  controllers: [ProxyController],
})
export class ProxyModule {}
