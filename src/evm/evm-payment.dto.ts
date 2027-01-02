import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Allow, IsBoolean, IsIn, IsString, Matches, MaxLength } from 'class-validator';
import { TransactionConfirmationDto } from '../bitcoin/bitcoin-submit.dto';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import { EVM_FEE_CHOICES, EVM_PAYMENT_STATES, EvmFeeChoice } from './evm-api.types';
import { EVM_NETWORK_IDS } from './evm-networks';
import { EVM_PAYMENT_KINDS } from './evm-payment-states';

const WEI = 'a whole number of wei, decimal';
const AMOUNT = 'a whole number in the smallest unit of the asset, decimal';
const CHECKSUM = 'With the EIP-55 checksum.';

export class EvmPrepareRequestDto {
  @ApiProperty({ description: 'An asset of the network whose `send` is true.', example: 'Base:USDC' })
  @IsString()
  @MaxLength(81)
  assetId: string;

  @ApiProperty({ description: 'The address that is paid; an address of mixed case needs the right EIP-55 checksum.' })
  @IsString()
  @MaxLength(64)
  recipient: string;

  @ApiPropertyOptional({ description: `Either this, ${AMOUNT}, or \`max\`.` })
  @IsAbsentOr()
  @IsString()
  @MaxLength(78)
  amount?: string;

  @ApiPropertyOptional({ description: '`true`: everything there is, for the native coin less the fee ceiling.' })
  @IsAbsentOr()
  @IsBoolean()
  max?: boolean;

  @ApiProperty({ enum: EVM_FEE_CHOICES })
  @IsIn(EVM_FEE_CHOICES)
  fee: EvmFeeChoice;

  @ApiPropertyOptional({ description: '`true`: the recipient may be the own address.' })
  @IsAbsentOr()
  @IsBoolean()
  allowOwnDestination?: boolean;
}

export class EvmSpeedUpRequestDto {
  @ApiProperty({
    enum: EVM_FEE_CHOICES,
    description: 'The new fee is never below `fast`, nor 12.5 % above the old one.',
  })
  @IsIn(EVM_FEE_CHOICES)
  fee: EvmFeeChoice;
}

export class EvmSubmitRequestDto {
  @ApiProperty({ format: 'uuid' })
  @IsString()
  @MaxLength(64)
  prepareId: string;

  @ApiPropertyOptional({
    description: 'The signed transaction, hex with `0x`; without it the answer is the outcome of an earlier submit.',
  })
  @IsAbsentOr()
  @Matches(/^0x(?:[0-9a-fA-F]{2}){1,65536}$/)
  transaction?: string;

  // Kept by the whitelist but not validated here, as in the submit of Bitcoin: `TransactionConfirmations` checks it.
  @ApiPropertyOptional({
    type: TransactionConfirmationDto,
    description: 'Required while the feature `transactionPasskeyConfirmation` is on, as for Bitcoin.',
  })
  @Allow()
  confirmation?: TransactionConfirmationDto;
}

export class EvmActionDto {
  @ApiProperty({ enum: ['transfer'], description: 'A client refuses to sign a type it does not know.' })
  type: string;

  @ApiProperty({ description: 'The id of `GET /v1/wallet/assets`.' })
  assetId: string;

  @ApiProperty({ description: CHECKSUM })
  recipient: string;

  @ApiProperty({ type: String, nullable: true, description: `${AMOUNT}; null while a \`max\` payment has none yet.` })
  amount: string | null;
}

export class EvmUnsignedTransactionDto {
  @ApiProperty({ enum: ['eip1559', 'legacy'] })
  type: string;

  @ApiPropertyOptional({ description: `For \`eip1559\`: the highest price per gas, ${WEI}.` })
  maxFeePerGas?: string;

  @ApiPropertyOptional({ description: `For \`eip1559\`: the priority fee per gas, ${WEI}.` })
  maxPriorityFeePerGas?: string;

  @ApiPropertyOptional({ description: `For \`legacy\`: the price per gas, ${WEI}.` })
  gasPrice?: string;

  @ApiProperty({ description: 'Outside Production that of a simulation.' })
  chainId: number;

  @ApiProperty()
  nonce: number;

  @ApiProperty({ description: CHECKSUM })
  to: string;

  @ApiProperty({ description: WEI })
  value: string;

  @ApiProperty({ description: 'Hex with `0x`.' })
  data: string;

  @ApiProperty()
  gasLimit: string;
}

export class EvmSigningDto {
  @ApiProperty({ type: EvmUnsignedTransactionDto, description: 'The access list is always empty.' })
  transaction: EvmUnsignedTransactionDto;

  @ApiProperty({ description: 'Keccak-256 of the unsigned transaction; the device computes it itself and compares.' })
  signingHash: string;
}

export class EvmPaymentFeeDto {
  @ApiProperty({ description: 'The native coin of the network.' })
  assetId: string;

  @ApiProperty({
    description:
      `The most the payment can cost, ${WEI}: the gas limit at the highest price, and on Optimism and Base the L1 data ` +
      'fee with 25 % on top, which is an estimate the signature does not bound.',
  })
  ceiling: string;

  @ApiProperty({ description: `The estimate of the L1 data fee within the ceiling, ${WEI}; 0 elsewhere.` })
  l1DataFee: string;
}

export class EvmPossibleDto {
  @ApiProperty()
  possible: boolean;

  @ApiPropertyOptional({ description: 'The code the route would answer; there exactly when `possible` is false.' })
  reason?: string;
}

export class EvmPaymentRefusalDto {
  @ApiProperty({ enum: ['WouldRevert', 'InsufficientFunds', 'InsufficientFundsForFee'] })
  code: string;

  @ApiPropertyOptional({ description: 'For missing funds: the asset that is missing.' })
  assetId?: string;

  @ApiPropertyOptional({ description: `${AMOUNT}; for the native coin with the amount of the payment.` })
  required?: string;

  @ApiPropertyOptional({ description: 'The balance without what open payments take.' })
  available?: string;

  @ApiPropertyOptional({ description: '`required` less `available`.' })
  missing?: string;
}

export class EvmPaymentDto {
  @ApiProperty({ format: 'uuid' })
  prepareId: string;

  @ApiProperty({ enum: EVM_NETWORK_IDS })
  network: string;

  @ApiProperty({ description: `The address that has to sign. ${CHECKSUM}` })
  from: string;

  @ApiProperty({ enum: EVM_PAYMENT_STATES })
  state: string;

  @ApiProperty({ enum: EVM_PAYMENT_KINDS })
  kind: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'For a `speedUp` and a `cancel`: the `prepareId` of the first version of the payment.',
  })
  replaces: string | null;

  @ApiProperty({
    type: [String],
    description:
      'For a `speedUp` and a `cancel` while `signing` is there: the signed transactions of all versions so far, oldest ' +
      'first. The device signs only a nonce it finds there under its own signature.',
  })
  versionTransactions: string[];

  @ApiProperty({
    type: EvmActionDto,
    description:
      'For a `speedUp` and a `cancel`, that of the payment they replace. A `speedUp` of `max` of the native coin has an ' +
      'amount of its own, which pays the higher fee and is never higher than before.',
  })
  action: EvmActionDto;

  @ApiProperty({ type: EvmSigningDto, nullable: true, description: 'There exactly while the state is `prepared`.' })
  signing: EvmSigningDto | null;

  @ApiProperty({ type: EvmPaymentFeeDto, nullable: true, description: 'Null while it is not known.' })
  fee: EvmPaymentFeeDto | null;

  @ApiProperty({ type: EvmPossibleDto })
  speedUp: EvmPossibleDto;

  @ApiProperty({ type: EvmPossibleDto })
  cancel: EvmPossibleDto;

  @ApiProperty({ type: EvmPaymentRefusalDto, nullable: true, description: 'Only while `refused`.' })
  refusal: EvmPaymentRefusalDto | null;

  @ApiProperty({ description: 'Until when it can be submitted, ISO 8601.' })
  expiresAt: string;

  @ApiProperty({ type: String, nullable: true })
  hash: string | null;

  @ApiProperty()
  confirmations: number;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Only on a payment that pays an OpenCryptoPay payment or takes it back with a cancellation (feature ' +
      '`openCryptoPay`): that payment, `GET /v1/wallet/open-crypto-pay/payments/:id`. Its outcome and its recovery are ' +
      'there. Absent for every other payment.',
  })
  openCryptoPayId?: string;
}
