import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Allow, IsArray, IsBoolean, IsNumber, IsString } from 'class-validator';
import { IsAbsentOr } from '../../common/is-absent-or.decorator';
import { TransactionConfirmationDto } from '../bitcoin-submit.dto';
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from '../account-view';
import {
  BitcoinAddressViewDto,
  BitcoinBalanceDto,
  BitcoinHistoryEntryDto,
  BitcoinUtxoDto,
} from '../bitcoin-account.dto';
import { BitcoinPreparedInputDto, BitcoinPreparedOutputDto } from '../bitcoin-prepare.dto';
import { BitcoinOutgoingDto } from '../bitcoin-submit.dto';
import { FEE_RATE_CHOICES, MAX_FEE_RATE_SAT_PER_VB } from '../fee-estimates';

// The decorators check only JSON type and presence (400 `BadRequest`). Format, count, and range are checked by
// UltraService, which answers the documented codes.

export class UltraDescriptorRequestDto {
  @ApiProperty({
    description:
      'The public descriptor of the 2-of-3 account: `wsh(sortedmulti(2,K1,K2,K3))`, each key ' +
      '`[fingerprint/48h/coin h/account h/2h]xpub/<0;1>/*` (coin type 0 on Bitcoin, 1 on the test networks), with an ' +
      'optional `#checksum`. Public keys only.',
  })
  @IsString()
  descriptor: string;
}

export class UltraDescriptorResponseDto {
  @ApiProperty({ format: 'uuid', description: 'The id of the Ultra account; `account`, `prepare` take it.' })
  id: string;

  @ApiProperty({ description: 'The stored descriptor: hardened steps as `h`, fingerprints in lower case, checksum.' })
  descriptor: string;

  @ApiProperty({ description: 'The first receive address (`/0/0`), derived from the descriptor.' })
  firstAddress: string;
}

export class UltraAccountRequestDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'One Ultra account; without it, every one of the wallet account.',
  })
  @IsAbsentOr()
  @IsString()
  id?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_HISTORY_LIMIT, default: DEFAULT_HISTORY_LIMIT, type: 'integer' })
  @IsAbsentOr()
  @IsNumber()
  historyLimit?: number;
}

export class UltraWalletViewDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  descriptor: string;

  @ApiProperty({ type: String, nullable: true, description: 'When the sync service first scanned the gap limit.' })
  scannedAt: string | null;

  @ApiProperty()
  blockchain: string;

  @ApiProperty()
  tipHeight: number;

  @ApiProperty({ type: BitcoinBalanceDto })
  balance: BitcoinBalanceDto;

  @ApiProperty({ type: [BitcoinAddressViewDto], description: 'Receive addresses first, then change, by index.' })
  addresses: BitcoinAddressViewDto[];

  @ApiProperty({ type: [BitcoinUtxoDto] })
  utxos: BitcoinUtxoDto[];

  @ApiProperty({ type: [BitcoinHistoryEntryDto] })
  history: BitcoinHistoryEntryDto[];

  @ApiProperty()
  historyLimit: number;

  @ApiProperty()
  historyComplete: boolean;

  @ApiProperty({ type: String, nullable: true })
  syncedAt: string | null;

  @ApiProperty()
  complete: boolean;

  @ApiProperty({ type: [BitcoinOutgoingDto], description: 'Submitted transactions of this Ultra account.' })
  outgoing: BitcoinOutgoingDto[];
}

export class UltraAccountResponseDto {
  @ApiProperty({ type: [UltraWalletViewDto], description: 'In the order of registration.' })
  wallets: UltraWalletViewDto[];

  @ApiProperty({
    type: BitcoinOutgoingDto,
    nullable: true,
    description:
      'The wallet account’s unresolved payment of this blockchain, of any of its wallets: its oldest `queued` ' +
      'transaction, or null; the same as `unresolvedPayment` of `POST /v1/wallet/bitcoin/:blockchain/account`. While ' +
      'there is one, `prepare` and the `submit` of another payment answer 409 `PaymentUnresolved`.',
  })
  unresolvedPayment: BitcoinOutgoingDto | null;
}

export class UltraPrepareRequestDto {
  @ApiProperty({ format: 'uuid', description: 'The Ultra account (`POST descriptor`).' })
  @IsString()
  id: string;

  @ApiProperty({ description: 'P2PKH, P2SH, P2WPKH, P2WSH, or P2TR address on the route network.' })
  @IsString()
  destination: string;

  @ApiPropertyOptional({
    description: 'Integer sats as a decimal string. Exactly one of `amount` and `sendAll: true`.',
    example: '150000',
  })
  @IsAbsentOr()
  @IsString()
  amount?: string;

  @ApiPropertyOptional({ description: 'Send every spendable output minus the fee; no change.' })
  @IsAbsentOr()
  @IsBoolean()
  sendAll?: boolean;

  @ApiPropertyOptional({
    description: `\`${FEE_RATE_CHOICES.join('`, `')}\` (from the synced estimates), or sat/vB in steps of 0.1 from 0.1 to ${MAX_FEE_RATE_SAT_PER_VB}. Default \`normal\`.`,
    oneOf: [
      { type: 'string', enum: [...FEE_RATE_CHOICES] },
      { type: 'number', multipleOf: 0.1 },
    ],
  })
  @IsAbsentOr()
  feeRate?: string | number;
}

export class UltraPrepareResponseDto {
  @ApiProperty({ format: 'uuid', description: 'Pass to combine and submit.' })
  preparedId: string;

  @ApiProperty({
    description:
      'Unsigned BIP-174 PSBT, base64: every input with witnessUtxo, nonWitnessUtxo, witnessScript and the BIP-32 ' +
      'derivations of all three keys; the change output with its witness script and derivations.',
  })
  psbt: string;

  @ApiProperty({ description: 'Txid the signed transaction will have.' })
  txid: string;

  @ApiProperty({
    deprecated: true,
    description:
      'Always `9999-12-31T23:59:59.999Z`, as on the Bitcoin `prepare`: a prepared payment has no time limit.',
  })
  expiresAt: string;

  @ApiProperty()
  destination: string;

  @ApiProperty({ description: 'Sats reaching the destination.' })
  amount: number;

  @ApiProperty({ description: 'Sats.' })
  fee: number;

  @ApiProperty({ description: 'sat/vB used.' })
  feeRate: number;

  @ApiProperty({ description: 'Sats; 0 when there is no change output.' })
  change: number;

  @ApiProperty({ type: String, nullable: true, description: 'The change address (change chain 1).' })
  changeAddress: string | null;

  @ApiProperty({ description: 'Estimated virtual size of the signed transaction.' })
  vsize: number;

  @ApiProperty({ type: [BitcoinPreparedInputDto] })
  inputs: BitcoinPreparedInputDto[];

  @ApiProperty({ type: [BitcoinPreparedOutputDto], description: 'In transaction order.' })
  outputs: BitcoinPreparedOutputDto[];
}

export class UltraCombineRequestDto {
  @ApiProperty({ format: 'uuid' })
  @IsString()
  preparedId: string;

  @ApiProperty({ type: [String], description: 'Partially signed PSBTs of the prepared payment, base64 (1 to 3).' })
  @IsArray()
  @IsString({ each: true })
  psbts: string[];
}

export class UltraCombineResponseDto {
  @ApiProperty({ description: 'The prepared PSBT with every valid signature (`partialSig`), base64.' })
  psbt: string;

  @ApiProperty({ type: [Number], description: 'Valid signatures per input, in input order.' })
  signatures: number[];

  @ApiProperty({ description: 'True when every input has two valid signatures; submit takes it.' })
  complete: boolean;
}

export class UltraSubmitRequestDto {
  @ApiProperty({ format: 'uuid' })
  @IsString()
  preparedId: string;

  @ApiProperty({ description: 'A PSBT of the prepared payment with two valid signatures on every input, base64.' })
  @IsString()
  psbt: string;

  @ApiPropertyOptional({
    type: TransactionConfirmationDto,
    description:
      'Feature `transactionPasskeyConfirmation`: the passkey assertion of ' +
      '`POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/confirm/begin` for this prepared payment, as on ' +
      '`POST /v1/wallet/bitcoin/:blockchain/submit`, with its refusals (403 `TransactionConfirmationRequired`, 400 ' +
      '`TransactionConfirmationInvalid`, 429 `EmailLoginRateLimited` for an e-mail account). Ignored while the feature ' +
      'is off.',
  })
  @Allow()
  confirmation?: TransactionConfirmationDto;
}
