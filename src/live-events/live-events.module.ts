import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { EvmAddressRequests } from '../evm/evm-address-requests';
import { PricesModule } from '../prices/prices.module';
import { LiveAddressRequests } from './live-address-requests';
import { LiveEventAccounts } from './live-event-accounts';
import { LiveEventsController } from './live-events.controller';
import { LiveEventsHub } from './live-events.hub';
import { LiveConnectionSource, poolConnectionSource } from './live-events.listener';

/**
 * Live account events (README.md, "Live events"; feature `liveUpdates`): one `LISTEN` connection of the process taken
 * from its own database pool, and the open streams of `GET /v1/wallet/events`. Only this service's database is read
 * (docs/architecture-rule.md); the triggers of the migrations `1799210000000-LiveAccountEvents` and
 * `1799535000000-AssetPrice` send the notifications. What time alone changes in the prices, `AssetStateWatch` tells.
 */
@Module({
  imports: [AuthModule, WalletConfigModule, PricesModule],
  controllers: [LiveEventsController],
  providers: [
    { provide: LiveConnectionSource, useFactory: poolConnectionSource, inject: [DataSource] },
    LiveEventAccounts,
    LiveEventsHub,
    EvmAddressRequests,
    LiveAddressRequests,
    WalletFeatureGuard,
  ],
})
export class LiveEventsModule {}
