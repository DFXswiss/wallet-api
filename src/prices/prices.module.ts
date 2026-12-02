import { Module } from '@nestjs/common';
import { PriceHistoryController } from './price-history.controller';
import { PriceHistoryService } from './price-history.service';
import { PriceStore } from './price.store';
import { PricesController } from './prices.controller';
import { PricesService } from './prices.service';

@Module({
  controllers: [PricesController, PriceHistoryController],
  providers: [PriceStore, PricesService, PriceHistoryService],
  exports: [PriceHistoryService],
})
export class PricesModule {}
