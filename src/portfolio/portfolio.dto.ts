import { ApiProperty } from '@nestjs/swagger';
import { MAX_PORTFOLIO_POINTS, PORTFOLIO_CURRENCIES, PORTFOLIO_PERIODS, PORTFOLIO_STATES } from './portfolio-model';

const STATE_DESCRIPTION =
  '`synced`; `syncing` while the initial synchronization of a wallet is not finished (its values are null, never 0); ' +
  '`stale` while the sync service is behind (the values are of the last synced state).';

export class PortfolioAssetDto {
  @ApiProperty({
    description:
      'Key of the asset registry, `<network id>:<symbol>`, for example `Bitcoin:BTC`; `fiat:EUR` or `fiat:CHF` for ' +
      'a fiat balance of the linked DFX account.',
  })
  assetId: string;

  @ApiProperty({
    description:
      'Where the balance comes from: `chain` (the wallets synced from the chain), `spark` (the Spark wallet, which ' +
      'Lightning is paid from), `waystone` (the live address on the Waystone test network) or `fiat` (the EUR and CHF ' +
      'balances of the linked DFX account, while the fiat balances are part of the portfolio).',
  })
  source: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Balance in the smallest unit of the asset (sats for BTC, cents for a fiat balance) as a decimal string; null ' +
      'while syncing.',
  })
  balance: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Value in `currency`, rounded to 2 decimals; null while the balance or the price is not known.',
  })
  value: number | null;

  @ApiProperty({ enum: PORTFOLIO_STATES, description: STATE_DESCRIPTION })
  state: string;

  @ApiProperty({ description: 'True on test networks: valued with the BTC mainnet price although it has no value.' })
  testValue: boolean;
}

export class PortfolioHoldingDto {
  @ApiProperty({
    description:
      'Opaque key of the holding: an asset of the registry, for example `BTC` or `test:BTC`; `fiat:EUR` or `fiat:CHF` ' +
      'for a fiat balance; where the registry states no asset, the `assetId` of its parts, for a test value ' +
      '`test:<assetId>`. It can differ from `asset` of `GET /v1/wallet/assets` of a part: `Spark:BTC` (there `BTC`) is ' +
      'in `test:BTC` while Spark runs on a test network. Never match a holding by that `asset`; only `parts` names its ' +
      'entries.',
  })
  asset: string;

  @ApiProperty({ description: 'Symbol of the asset, for example `BTC`; `EUR` or `CHF` for a fiat balance.' })
  symbol: string;

  @ApiProperty({ description: 'Display name of the asset, for example `Bitcoin`.' })
  name: string;

  @ApiProperty({
    description: 'The unit of `balance`: the most decimals the asset has on any of its networks (2 for fiat).',
  })
  decimals: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Sum of the balances of `parts` in the unit of `decimals`, as a decimal string; null while any part syncs, never ' +
      'a partial sum.',
  })
  balance: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Sum of the values of `parts` in `currency`, rounded to 2 decimals; null while any part syncs or its value ' +
      'is not known.',
  })
  value: number | null;

  @ApiProperty({
    enum: PORTFOLIO_STATES,
    description: '`syncing` while any part syncs, else `stale` while any part is stale, else `synced`.',
  })
  state: string;

  @ApiProperty({ description: 'True for an asset of test networks. Real money and test coins are never one asset.' })
  testValue: boolean;

  @ApiProperty({
    type: [PortfolioAssetDto],
    description:
      'The entries of `assets` that are summed here, one per network and source; each balance is in the unit of its own ' +
      'entry of the asset registry.',
  })
  parts: PortfolioAssetDto[];
}

class PortfolioHeaderDto {
  @ApiProperty({ enum: PORTFOLIO_CURRENCIES })
  currency: string;

  @ApiProperty({ enum: PORTFOLIO_STATES, description: STATE_DESCRIPTION })
  state: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'When the sync service last found the stored portfolio current (ISO): its last look at the account, or, while ' +
      'a stored asset is stale, the computation of the stored values (or, when a chain tip was behind then, its last ' +
      'confirmation, and when a fiat balance was stale then, its last sync, whichever is earlier); null before it ' +
      'first computed the account.',
  })
  syncedAt: string | null;

  @ApiProperty({ description: 'When the sync service last wrote the prices of `currency` (ISO).' })
  pricesSyncedAt: string;

  @ApiProperty({ description: 'True once the prices are older than their limit; the values are still answered.' })
  pricesStale: boolean;

  @ApiProperty({
    description:
      'True when the total (and the history points) are values of test networks: the account holds assets of test ' +
      'networks only. Real money and test coins are never added up.',
  })
  testValue: boolean;
}

export class PortfolioResponseDto extends PortfolioHeaderDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Total value of the counted assets: mainnet and the fiat balances, the assets of test networks only when the ' +
      'account holds nothing else (never real money and test coins together); null while a wallet syncs or a ' +
      'counted value is not known.',
  })
  total: number | null;

  @ApiProperty({
    type: [PortfolioAssetDto],
    description: 'One entry per asset and network. A list of balances shows `holdings` instead.',
  })
  assets: PortfolioAssetDto[];

  @ApiProperty({
    type: [PortfolioHoldingDto],
    description:
      'One entry per asset, summed over all of its networks, in display order. Every entry of `assets` is a part of ' +
      'exactly one of them.',
  })
  holdings: PortfolioHoldingDto[];
}

export class PortfolioPointDto {
  @ApiProperty({ description: 'Unix seconds.' })
  time: number;

  @ApiProperty({ type: Number, nullable: true, description: 'Total value at `time`; null while not known.' })
  value: number | null;
}

export class PortfolioHistoryResponseDto extends PortfolioHeaderDto {
  @ApiProperty({ enum: PORTFOLIO_PERIODS })
  period: string;

  @ApiProperty({
    type: [PortfolioPointDto],
    description: `At most ${MAX_PORTFOLIO_POINTS} points, oldest first; the last one is the time of the last computation.`,
  })
  points: PortfolioPointDto[];
}
