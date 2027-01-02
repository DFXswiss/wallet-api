import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Allow, IsArray, IsBoolean, IsNumber, IsString, ValidateIf } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import { FeeRateLimitsDto } from './bitcoin-fees.dto';
import {
  FEE_RATE_CHOICES,
  FEE_RATE_STEP_SAT_PER_VB,
  FeeRateChoice,
  MAX_FEE_RATE_SAT_PER_VB,
  MIN_RELAY_FEE_RATE_SAT_PER_VB,
} from './fee-estimates';
import { MAX_WALLET_ADDRESSES } from './bitcoin-limits';

export const AMOUNT_PATTERN = /^(max|[1-9][0-9]{0,15})$/;

// Declared before BitcoinPrepareRequestDto: the decorator metadata of its `sale` reads this class when the module loads.
export class BitcoinSaleDto {
  @ApiProperty({ description: 'The fiat currency DFX pays out, three capital letters.', example: 'EUR' })
  currency: string;

  @ApiProperty({
    description:
      'The proceeds DFX quoted: a decimal string above zero, at most 2 decimals. A quote, not the final amount.',
    example: '10.53',
  })
  amount: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'The payout account masked to its country code and last four characters (`CH…2957`), or null.',
    example: 'CH…2957',
  })
  payoutAccount?: string | null;
}

// Declared before BitcoinPrepareRequestDto, as BitcoinSaleDto.
export class PaymentSwapDto {
  @ApiProperty({ description: 'The `uid` of the order as the DFX API answered it.', example: 'Q3F2A9C41D5B7E60' })
  orderUid: string;

  @ApiProperty({
    description:
      'The asset the customer receives: an `assetId` that `targets` of `GET /v1/wallet/swap/assets` lists at that moment.',
    example: 'Spark:BTC',
  })
  targetAssetId: string;

  @ApiProperty({
    description:
      'The amount DFX estimated, a decimal string above zero in units of the target asset, with at most as many ' +
      'decimals as that asset has. An estimate, not the final amount.',
    example: '0.00099',
  })
  targetAmount: string;
}

/** `addresses` and `changeAddress` stay required for a prepare that names no wallet (400 `BadRequest`). */
const withoutImportId = (dto: { importId?: unknown }) => dto.importId === undefined;

// The decorators check only JSON type and presence (400 `BadRequest`). Count, format, and range are checked by
// BitcoinService, which answers the documented codes (`AddressInvalid`, `DestinationInvalid`, `AmountInvalid`,
// `FeeRateChoiceInvalid`, ...).
export class BitcoinPrepareRequestDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'A bound `xpub` wallet of the account (README.md "Hardware wallets"), in place of `addresses` and ' +
      '`changeAddress` and with `bip32Derivation: true`: the payment spends the coins of that wallet only, and the ' +
      "service chooses the change address. It replaces the account's earlier unsubmitted prepared payments of the wallet.",
  })
  // Only kept through the whitelist: the service checks its form (400 `ImportIdInvalid`).
  @Allow()
  importId?: string;

  @ApiPropertyOptional({
    description:
      'The wallet addresses whose UTXOs may be spent (BIP-84 P2WPKH on the route network). Required without `importId`. ' +
      'The prepare replaces the ' +
      "account's earlier unsubmitted prepared payments with an input at one of them; their submit then answers 410.",
    type: [String],
    minItems: 1,
    maxItems: MAX_WALLET_ADDRESSES,
  })
  @ValidateIf(withoutImportId)
  @IsArray()
  @IsString({ each: true })
  addresses?: string[];

  @ApiPropertyOptional({
    description: 'P2WPKH change address on the route network, derived by the device. Required without `importId`.',
  })
  @ValidateIf(withoutImportId)
  @IsString()
  changeAddress?: string;

  @ApiProperty({ description: 'P2PKH, P2SH, P2WPKH, P2WSH, or P2TR address on the route network.' })
  @IsString()
  destination: string;

  @ApiProperty({
    description: 'Integer sats as a decimal string, or `max`.',
    example: '150000',
    pattern: '^(max|[1-9][0-9]{0,15})$',
  })
  @IsString()
  amount: string;

  @ApiPropertyOptional({ enum: [...FEE_RATE_CHOICES], description: 'Exactly one of `feeRate` and `feeRateSatPerVb`.' })
  @IsAbsentOr()
  @IsString()
  feeRate?: FeeRateChoice;

  @ApiPropertyOptional({
    minimum: MIN_RELAY_FEE_RATE_SAT_PER_VB,
    maximum: MAX_FEE_RATE_SAT_PER_VB,
    multipleOf: FEE_RATE_STEP_SAT_PER_VB,
    type: 'number',
    description:
      'sat/vB in steps of 0.1 (0.1 is the relay minimum). While the feature `customFeeRate` is on, also within ' +
      '`custom` of `GET fees` (422 ' +
      '`FeeRateOutOfRange` with `min` and `max` otherwise).',
  })
  @IsAbsentOr()
  @IsNumber()
  feeRateSatPerVb?: number;

  @ApiPropertyOptional({ default: true, description: 'Signal BIP-125 replace-by-fee (sequence 0xfffffffd).' })
  @IsAbsentOr()
  @IsBoolean()
  rbf?: boolean;

  @ApiPropertyOptional({
    default: false,
    description:
      'Also spend unconfirmed UTXOs: confirmed ones are spent first, unconfirmed ones only when those do not pay. The ' +
      'fee then also pays what the unconfirmed ancestors lack for the fee rate (`packageFee`); more than 25 transactions ' +
      'or 101 kvB with them answers 422 `TooManyUnconfirmedAncestors`.',
  })
  @IsAbsentOr()
  @IsBoolean()
  includeUnconfirmed?: boolean;

  @ApiPropertyOptional({
    default: false,
    description: 'Allow a destination that is one of `addresses` or `changeAddress`.',
  })
  @IsAbsentOr()
  @IsBoolean()
  allowOwnDestination?: boolean;

  @ApiPropertyOptional({
    default: false,
    description:
      'For a hardware wallet: add the BIP-32 derivation (master fingerprint and full path) of every input and of the ' +
      'change output to the PSBT, from the registered descriptor or the bound wallet that derives the addresses. Feature `hardwareWallets`; ' +
      'while it is off, `true` answers 403 `WalletFeatureDisabled`.',
  })
  @IsAbsentOr()
  @IsBoolean()
  bip32Derivation?: boolean;

  @ApiPropertyOptional({
    type: BitcoinSaleDto,
    description:
      'The DFX sale this payment pays (README.md "Sales"): the app names it when it pays a sale, so the history and the ' +
      'account answer show the payment as a sale from the first second. Checked by the service: 400 `SaleInvalid` ' +
      'for anything else than such an object (also `null`, a string or a list).',
  })
  // Only kept through the whitelist: the service checks every shape (parseSale) and answers 400 `SaleInvalid`.
  @Allow()
  sale?: BitcoinSaleDto;

  @ApiPropertyOptional({
    type: PaymentSwapDto,
    description:
      'The swap through DFX whose deposit this payment pays (README.md "Swap"), so the history and the account answer ' +
      'show the payment as a swap from the first second. Feature `dfxSwap`; while it is off, a present `swap` answers ' +
      '403 `WalletFeatureDisabled`. 400 `SwapInvalid` for anything else than such an object, for a target that is not ' +
      'offered at that moment or the paid asset itself, for more decimals than the target has, together with `sale`, ' +
      'and on a test network.',
  })
  // Only kept through the whitelist: the service checks every shape (parsePaymentSwap) and answers 400 `SwapInvalid`.
  @Allow()
  swap?: PaymentSwapDto;
}

export class BitcoinPreparedInputDto {
  @ApiProperty()
  txid: string;

  @ApiProperty()
  vout: number;

  @ApiProperty({ description: 'Sats.' })
  value: number;

  @ApiProperty({ description: 'The wallet address that owns the UTXO; the device signs with its key.' })
  address: string;
}

export class BitcoinPreparedOutputDto {
  @ApiProperty()
  address: string;

  @ApiProperty({ description: 'Sats.' })
  value: number;

  @ApiProperty({ enum: ['destination', 'change'] })
  kind: 'destination' | 'change';
}

export class BitcoinPrepareFiatValueDto {
  @ApiProperty({
    description: 'Value of `amount`, a decimal string with 2 decimals, rounded half-up.',
    example: '29.01',
  })
  amount: string;

  @ApiProperty({ description: 'Value of `fee`, a decimal string with 2 decimals, rounded half-up.', example: '0.20' })
  fee: string;
}

export class BitcoinPrepareFiatDto {
  @ApiPropertyOptional({ type: BitcoinPrepareFiatValueDto, description: 'Absent while CHF has no stored price.' })
  chf?: BitcoinPrepareFiatValueDto;

  @ApiPropertyOptional({ type: BitcoinPrepareFiatValueDto, description: 'Absent while EUR has no stored price.' })
  eur?: BitcoinPrepareFiatValueDto;

  @ApiPropertyOptional({ type: BitcoinPrepareFiatValueDto, description: 'Absent while USD has no stored price.' })
  usd?: BitcoinPrepareFiatValueDto;

  @ApiProperty({ description: 'The oldest source time of these prices, ISO 8601.' })
  sourceTime: string;

  @ApiProperty({ description: 'True once the oldest of these prices is older than 120 seconds.' })
  stale: boolean;

  @ApiProperty({
    description:
      'True on a test network (`BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`): its coins have no market ' +
      'value and are valued at the BTC mainnet price, as in `balance-history`. False on `Bitcoin`.',
  })
  testValue: boolean;
}

export class BitcoinPackageFeeDto {
  @ApiProperty({
    description:
      'Sats included in `fee` for the unconfirmed transactions the payment depends on, so that the payment and its ' +
      'unconfirmed ancestors together pay `feeRate` (child pays for parent). 0 when they pay it already. At most ' +
      '`feeRate` times `ancestorVsize`.',
  })
  fee: number;

  @ApiProperty({ description: 'Unconfirmed transactions the payment depends on (itself not counted), at most 24.' })
  ancestorCount: number;

  @ApiProperty({ description: 'vB of the unconfirmed ancestors `fee` pays for; 0 when `fee` is 0.' })
  ancestorVsize: number;
}

export class BitcoinPrepareResponseDto {
  @ApiProperty({ description: 'Pass to submit.' })
  prepareId: string;

  @ApiProperty({
    deprecated: true,
    description:
      'Always `9999-12-31T23:59:59.999Z`: a prepared payment has no time limit. Kept for released clients, which ' +
      'compare it with the clock of the device; without another meaning.',
  })
  expiresAt: string;

  @ApiProperty()
  blockchain: string;

  @ApiProperty({
    description:
      'Unsigned BIP-174 PSBT, base64. Each input carries witnessUtxo and nonWitnessUtxo; BIP-32 derivation of the ' +
      'inputs and the change output only with `bip32Derivation: true`.',
  })
  psbt: string;

  @ApiProperty({ description: 'Txid the signed transaction will have.' })
  txid: string;

  @ApiProperty()
  destination: string;

  @ApiProperty({ description: 'Sats reaching the destination.' })
  amount: number;

  @ApiProperty({ description: 'Sats.' })
  fee: number;

  @ApiProperty({ description: 'sat/vB used, in steps of 0.1; `fee` is at least this rate times `vsize`, rounded up.' })
  feeRate: number;

  @ApiProperty({ description: 'Sats; 0 when there is no change output.' })
  change: number;

  @ApiProperty({ type: String, nullable: true })
  changeAddress: string | null;

  @ApiProperty({ description: 'Change below the dust threshold added to the fee, in sats.' })
  changeAddedToFee: number;

  @ApiProperty({ description: 'Estimated virtual size of the signed transaction.' })
  vsize: number;

  @ApiProperty()
  rbf: boolean;

  @ApiProperty({ description: 'Sats.' })
  totalInput: number;

  @ApiProperty({ description: 'UTXOs not spent because they cost more to spend than they are worth.' })
  uneconomicalUtxos: number;

  @ApiProperty({
    description:
      'UTXOs left out because their previous transactions did not fit the 600,000 bytes the PSBT may carry: for a ' +
      'fixed amount the largest previous transaction of the selection first, or, when that cannot pay, those that did ' +
      'not fit after the lightest ones (counted before the last input); for "max" those that did not fit after the ' +
      'lightest ones. 0 when every selected UTXO fits.',
  })
  oversizedUtxos: number;

  @ApiProperty({ type: [BitcoinPreparedInputDto] })
  inputs: BitcoinPreparedInputDto[];

  @ApiProperty({ type: [BitcoinPreparedOutputDto], description: 'In transaction order.' })
  outputs: BitcoinPreparedOutputDto[];

  @ApiPropertyOptional({
    type: FeeRateLimitsDto,
    description:
      'Feature `customFeeRate`: the bounds the custom rate (`feeRateSatPerVb`) was checked against. Only for ' +
      '`feeRateSatPerVb` while the feature is on.',
  })
  feeRateLimits?: FeeRateLimitsDto;

  @ApiPropertyOptional({
    type: BitcoinPackageFeeDto,
    description:
      'Only when the payment spends an unconfirmed output (`includeUnconfirmed`) with at least one unconfirmed ancestor ' +
      'stored: what `fee` adds for its unconfirmed ancestors. `fee` is then `feeRate` times `vsize`, plus ' +
      '`changeAddedToFee`, plus `packageFee.fee`.',
  })
  packageFee?: BitcoinPackageFeeDto;

  @ApiPropertyOptional({
    type: BitcoinPrepareFiatDto,
    description:
      'Feature `fiatValues`: `amount` and `fee` at the stored BTC prices. Only while the feature is on and a price is ' +
      'stored; never a reason for a payment to fail.',
  })
  fiat?: BitcoinPrepareFiatDto;
}
