import { ApiProperty } from '@nestjs/swagger';
import { FIAT_CURRENCIES, FIAT_STATES } from './fiat-model';
import type { FiatAnswer, FiatBalanceAnswer } from './fiat.service';

export class FiatBalanceDto implements FiatBalanceAnswer {
  @ApiProperty({ enum: FIAT_CURRENCIES, example: 'EUR' })
  currency: string;

  @ApiProperty({ description: 'Freely usable, decimal string with 2 places', example: '120.50' })
  available: string;

  @ApiProperty({ description: 'Reserved for a buy or payout that is not settled yet', example: '30.00' })
  reserved: string;

  @ApiProperty({ description: 'Sale proceeds not credited yet; shown, not part of total', example: '0.00' })
  pending: string;

  @ApiProperty({ description: 'available + reserved, the value of the balance', example: '150.50' })
  total: string;

  @ApiProperty({ enum: ['ok', 'stale'] })
  state: 'ok' | 'stale';

  @ApiProperty({ description: 'When the sync service last read this balance (ISO 8601)' })
  syncedAt: string;
}

export class FiatDto implements FiatAnswer {
  @ApiProperty({ nullable: true, type: String, description: 'Last sync of the linked DFX account (ISO 8601)' })
  syncedAt: string | null;

  @ApiProperty({ enum: FIAT_STATES })
  state: FiatAnswer['state'];

  @ApiProperty({ type: [FiatBalanceDto], description: 'EUR, then CHF; empty while notLinked or notSynced' })
  balances: FiatBalanceDto[];
}
