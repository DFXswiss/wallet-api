import { Module } from '@nestjs/common';
import { WalletConfigModule } from '../config/config.module';
import { EnsController } from './ens.controller';
import { EnsService } from './ens.service';

@Module({
  imports: [WalletConfigModule],
  controllers: [EnsController],
  providers: [EnsService],
})
export class EnsModule {}
