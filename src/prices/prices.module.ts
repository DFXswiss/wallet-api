import { Module } from '@nestjs/common';
import { OutboundModule } from '../outbound/outbound.module';
import { PriceHistoryController } from './price-history.controller';
import { PriceHistoryService } from './price-history.service';
import { PricesController } from './prices.controller';
import { PricesService } from './prices.service';

@Module({
  imports: [OutboundModule],
  controllers: [PricesController, PriceHistoryController],
  providers: [PricesService, PriceHistoryService],
  exports: [PriceHistoryService],
})
export class PricesModule {}
