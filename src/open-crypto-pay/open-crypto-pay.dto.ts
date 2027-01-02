import { ApiProperty, PickType } from '@nestjs/swagger';
import { IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import { BitcoinPrepareRequestDto, BitcoinPrepareResponseDto } from '../bitcoin/bitcoin-prepare.dto';
import { BitcoinSubmitResponseDto } from '../bitcoin/bitcoin-submit.dto';
import { MAX_DESTINATION_INPUT_LENGTH } from '../destination/destination.dto';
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

  @ApiProperty({
    description:
      'Until when the payment can be submitted: 15 seconds before the quote of the provider ends. Always ' +
      '`9999-12-31T23:59:59.999Z` on `recover/prepare`: the transaction that takes the coins back has no time limit.',
  })
  expiresAt: string;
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

  @ApiProperty({ enum: ['spark', 'bitcoin'], description: 'The wallet family that pays it.' })
  family: string;

  @ApiProperty({ description: 'The network id of `GET /v1/wallet/config`.', example: 'Lightning' })
  network: string;

  @ApiProperty({ description: 'The asset of the registry that pays.', example: 'Spark:BTC' })
  assetId: string;

  @ApiProperty({ example: 'BTC' })
  symbol: string;

  @ApiProperty({ example: 8 })
  decimals: number;

  @ApiProperty({ description: 'In base units of the asset (sats), a decimal string.', example: '15000' })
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
    description:
      'From when on `recover/prepare` takes the coins back, ISO 8601; null while they cannot be taken back. Set again ' +
      'while the node refuses a transaction that takes them back only for its fee: another one can then outbid it.',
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

  @ApiProperty()
  createdAt: string;

  @ApiProperty()
  updatedAt: string;
}
