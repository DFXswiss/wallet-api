import { ApiProperty, PickType } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import { BitcoinPrepareRequestDto, BitcoinPrepareResponseDto } from '../bitcoin/bitcoin-prepare.dto';
import { BitcoinSubmitResponseDto } from '../bitcoin/bitcoin-submit.dto';
import { MAX_DESTINATION_INPUT_LENGTH } from '../destination/destination.dto';
import { EVM_FEE_CHOICES, EvmFeeChoice } from '../evm/evm-api.types';
import { EVM_NETWORK_IDS } from '../evm/evm-networks';
import { EvmPaymentDto } from '../evm/evm-payment.dto';
import { EVM_OUTGOING_STATES } from '../evm/evm-payment-states';
import { OPEN_CRYPTO_PAY_FAILURES } from './open-crypto-pay';
import { OPEN_CRYPTO_PAY_STATUSES } from './open-crypto-pay-view';

export class CreateOpenCryptoPayDto {
  @ApiProperty({
    description:
      'What was scanned or pasted: an OpenCryptoPay link of the DFX API, an LNURL or a payment page that carries one, or ' +
      'a BIP-21 URI with one in `lightning`.',
    minLength: 1,
    maxLength: MAX_DESTINATION_INPUT_LENGTH,
  })
  @IsString()
  @Length(1, MAX_DESTINATION_INPUT_LENGTH)
  @Matches(/\S/)
  input: string;
}

export class OpenCryptoPayQueryDto {
  /** Long poll: how long to wait while the sync service has something to answer (0 answers at once), 0 to 20. */
  @IsOptional()
  @Matches(/^(?:[0-9]|1[0-9]|20)$/)
  waitSeconds?: string;
}

export class SelectOpenCryptoPayMethodDto {
  @ApiProperty({ description: 'The `id` of one of the `methods` of the payment.', example: 'Bitcoin:BTC' })
  @IsString()
  @MaxLength(128)
  methodId: string;
}

export class OpenCryptoPayPrepareRequestDto extends PickType(BitcoinPrepareRequestDto, [
  'addresses',
  'changeAddress',
  'feeRate',
  'feeRateSatPerVb',
  'includeUnconfirmed',
  'bip32Derivation',
] as const) {}

export class OpenCryptoPayRecoverRequestDto extends PickType(BitcoinPrepareRequestDto, [
  'changeAddress',
  'feeRate',
  'feeRateSatPerVb',
] as const) {}

export class OpenCryptoPayPrepareResponseDto extends BitcoinPrepareResponseDto {
  @ApiProperty({ format: 'uuid', description: 'The OpenCryptoPay payment it pays or takes back.' })
  paymentId: string;
}

export class OpenCryptoPayRecoverPrepareResponseDto extends OpenCryptoPayPrepareResponseDto {
  @ApiProperty({ description: 'The fee of the payment whose coins it takes back, sats.', example: 282 })
  originalFee: number;

  @ApiProperty({
    description:
      'The signed transaction of that payment, hex: the device proves from it that the recovery spends the same coins.',
  })
  originalTransaction: string;
}

export class OpenCryptoPaySubmitResponseDto extends BitcoinSubmitResponseDto {
  @ApiProperty({ format: 'uuid', description: 'The OpenCryptoPay payment; follow it with `GET payments/:id`.' })
  paymentId: string;
}

export class OpenCryptoPayEvmPrepareRequestDto {
  @ApiProperty({
    enum: EVM_FEE_CHOICES,
    description:
      'The fee of the payment. Its highest price per gas is raised to the lowest one the provider takes (`evm.minGasPrice`).',
  })
  @IsIn(EVM_FEE_CHOICES)
  fee: EvmFeeChoice;
}

export class OpenCryptoPayEvmPaymentDto extends EvmPaymentDto {
  @ApiProperty({ format: 'uuid', description: 'The OpenCryptoPay payment it pays; follow it with `GET payments/:id`.' })
  paymentId: string;
}

export class OpenCryptoPayMerchantDto {
  @ApiProperty({ type: String, nullable: true })
  displayName: string | null;

  @ApiProperty({ type: String, nullable: true })
  recipientName: string | null;
}

export class OpenCryptoPayRequestedDto {
  @ApiProperty({ example: 'CHF' })
  currency: string;

  @ApiProperty({ description: 'A decimal string.', example: '12.5' })
  amount: string;
}

export class OpenCryptoPayQuoteDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ description: 'When the payment runs out, ISO 8601.' })
  expiresAt: string;
}

export class OpenCryptoPayMethodDto {
  @ApiProperty({ description: 'Opaque; pass to `select`.', example: 'Lightning:BTC' })
  id: string;

  @ApiProperty({ enum: ['spark', 'bitcoin', 'evm'], description: 'The wallet family that pays it.' })
  family: string;

  @ApiProperty({ description: 'The network id of `GET /v1/wallet/config`.', example: 'Lightning' })
  network: string;

  @ApiProperty({ description: 'The asset of the registry that pays.', example: 'Spark:BTC' })
  assetId: string;

  @ApiProperty({ example: 'BTC' })
  symbol: string;

  @ApiProperty({ example: 8 })
  decimals: number;

  @ApiProperty({
    description:
      'In base units of the asset (sats, or the smallest unit of an asset of an EVM network), a decimal string.',
    example: '15000',
  })
  amount: string;

  @ApiProperty()
  available: boolean;

  @ApiProperty({
    enum: ['networkOff', 'providerUnavailable'],
    nullable: true,
    description: 'Why it cannot be chosen now: its network is off in this wallet, or the provider does not take it.',
  })
  reason: string | null;
}

export class OpenCryptoPayLightningDto {
  @ApiProperty({
    format: 'uuid',
    description: 'The lookup that gets the invoice: `GET /v1/wallet/lnurl/lookups/:id`, then a Spark send with it.',
  })
  lookupId: string;
}

export class OpenCryptoPayBitcoinDto {
  @ApiProperty({ description: 'The address the provider named.' })
  address: string;

  @ApiProperty()
  amountSats: number;

  @ApiProperty({ description: 'The lowest fee rate the provider takes, sat/vB; 0 when it names none.' })
  minFeeRateSatPerVb: number;

  @ApiProperty({ type: String, nullable: true, description: 'The submitted transaction.' })
  txid: string | null;

  @ApiProperty({
    description: 'The transaction was handed to the provider and its answer never came: it may be paid or not.',
  })
  outcomeUnknown: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'From when on `recover/prepare` takes the coins back, ISO 8601; null while they cannot be taken back.',
  })
  recoverableAt: string | null;
}

export class OpenCryptoPayEvmDto {
  @ApiProperty({ enum: EVM_NETWORK_IDS })
  network: string;

  @ApiProperty({ description: 'The chain id the provider named: the one the payment is signed for.', example: 137 })
  chainId: number;

  @ApiProperty({ description: 'The asset of the registry that pays.', example: 'Polygon:USDT' })
  assetId: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The contract of a token, with the EIP-55 checksum; null for the coin of the network.',
  })
  contract: string | null;

  @ApiProperty({ description: 'The address the provider named, with the EIP-55 checksum.' })
  recipient: string;

  @ApiProperty({ description: 'A whole number in the smallest unit of the asset, decimal.' })
  amount: string;

  @ApiProperty({ description: 'The lowest price per gas the provider takes, wei, decimal; 0 when it names none.' })
  minGasPrice: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The prepared payment of `evm/prepare`: the one that was submitted, else the newest one that can still be signed. ' +
      'Read it with `GET /v1/wallet/evm/:network/payments/:prepareId`.',
  })
  prepareId: string | null;

  @ApiProperty({
    enum: EVM_OUTGOING_STATES,
    nullable: true,
    description: 'The state of the submitted transaction; null while none was submitted.',
  })
  state: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'The hash of the submitted transaction.' })
  hash: string | null;

  @ApiProperty({
    description: 'The transaction was handed to the provider and its answer never came: it may be paid or not.',
  })
  outcomeUnknown: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'From when on `POST /v1/wallet/evm/:network/payments/:prepareId/cancel` takes the nonce back, ISO 8601; null ' +
      'while it cannot be taken back.',
  })
  recoverableAt: string | null;
}

export class OpenCryptoPayPaymentDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: OPEN_CRYPTO_PAY_STATUSES })
  status: string;

  @ApiProperty({ enum: OPEN_CRYPTO_PAY_FAILURES, nullable: true })
  errorCode: string | null;

  @ApiProperty({ description: 'The link as it was scanned, as a URL.' })
  link: string;

  @ApiProperty({ type: OpenCryptoPayMerchantDto, nullable: true })
  merchant: OpenCryptoPayMerchantDto | null;

  @ApiProperty({ type: String, nullable: true })
  description: string | null;

  @ApiProperty({ type: OpenCryptoPayRequestedDto, nullable: true, description: 'What the merchant asks for.' })
  requested: OpenCryptoPayRequestedDto | null;

  @ApiProperty({ type: OpenCryptoPayQuoteDto, nullable: true })
  quote: OpenCryptoPayQuoteDto | null;

  @ApiProperty({
    type: [OpenCryptoPayMethodDto],
    description: 'The ways of paying the link offers and the wallet has.',
  })
  methods: OpenCryptoPayMethodDto[];

  @ApiProperty({ type: String, nullable: true })
  selectedMethodId: string | null;

  @ApiProperty({ description: 'After a renewal: the link asks for something else than the user saw before.' })
  amountChanged: boolean;

  @ApiProperty({
    type: OpenCryptoPayLightningDto,
    nullable: true,
    description:
      'While Lightning is chosen, and whichever way is chosen once its Spark send is signed and has not come back.',
  })
  lightning: OpenCryptoPayLightningDto | null;

  @ApiProperty({ type: OpenCryptoPayBitcoinDto, nullable: true })
  bitcoin: OpenCryptoPayBitcoinDto | null;

  @ApiProperty({
    type: OpenCryptoPayEvmDto,
    nullable: true,
    description: 'While a way of an EVM network is chosen and activated, and once a transaction was submitted for it.',
  })
  evm: OpenCryptoPayEvmDto | null;

  @ApiProperty()
  createdAt: string;

  @ApiProperty()
  updatedAt: string;
}
