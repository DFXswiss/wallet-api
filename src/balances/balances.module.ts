import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BalanceReloadController } from './balance-reload.controller';
import { BalanceReloadStore } from './balance-reload.store';

@Module({
  imports: [AuthModule],
  controllers: [BalanceReloadController],
  providers: [BalanceReloadStore],
})
export class BalancesModule {}
