import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsNumber, IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import { FeeRateLimitsDto } from './bitcoin-fees.dto';
import { MAX_PAYMENT_VERSIONS, MAX_WALLET_ADDRESSES } from './bitcoin-limits';
import {
  BitcoinPackageFeeDto,
  BitcoinPrepareFiatDto,
  BitcoinPreparedInputDto,
  BitcoinPreparedOutputDto,
} from './bitcoin-prepare.dto';
import { FEE_RATE_STEP_SAT_PER_VB, MAX_FEE_RATE_SAT_PER_VB, MIN_RELAY_FEE_RATE_SAT_PER_VB } from './fee-estimates';

// Feature `bitcoinSpeedUp` (README.md, "Speed up a transaction"). The decorators check only JSON type and presence
// (400 `BadRequest`); format and range are checked by BitcoinSendService, which answers the documented codes.

const FEE_RATE_PROPERTY = {
  minimum: MIN_RELAY_FEE_RATE_SAT_PER_VB,
  maximum: MAX_FEE_RATE_SAT_PER_VB,
  multipleOf: FEE_RATE_STEP_SAT_PER_VB,
  type: 'number',
  description:
    'sat/vB in steps of 0.1, within `custom` of `GET fees` (422 `FeeRateOutOfRange` with `min` and `max` otherwise). ' +
    'A replacement needs at least the package rate of the version it replaces plus 0.1 (`currentFeeRate` of the ' +
    'answer), and a replacement a higher own rate than that version (in whole sat/kvB). While the node refuses a ' +
    'cancellation of the payment only for its fee and no mempool or block has it, the replacement must outbid that one ' +
    'too: a higher own rate, and at least its fee plus 0.1 sat/vB for the new size. A rate refused for any of these ' +
    'answers 422 `FeeRateTooLow` with `min`, the lowest 0.1 step from the requested rate up to `max` of the bounds ' +
    'that none of them refuses: a prepare at `min` answers the speed-up, or at that rate 422 `InsufficientFunds`, ' +
    '`SpeedUpSendsEverything`, `PsbtTooLarge` or `TooManyUnconfirmedAncestors`. The accepted rates need not be one ' +
    'range: when they refuse every rate from the requested one up to that `max` but pass a lower step from ' +
    '`currentFeeRate` plus 0.1 up, 422 `FeeRateOutOfRange` with `min` and `max` the lowest and the highest such step ' +
    'below the requested rate; only when they refuse every step from `currentFeeRate` plus 0.1 up to that `max`, 409 ' +
    '`SpeedUpNotPossible`. A child (incoming) needs at least `currentFeeRate` plus 0.1 (422 ' +
    '`ParentFeeSufficient` otherwise). Unconfirmed ancestors beyond the limits of prepare answer 422 ' +
    '`TooManyUnconfirmedAncestors` on both routes before any rate is checked against them.',
} as const;

const BIP32_PROPERTY = {
  default: false,
  description:
    'Hardware wallet (feature `hardwareWallets`, 403 `WalletFeatureDisabled` while it is off): every input and the ' +
    'output to the wallet carry the BIP-32 derivation of the registered descriptor (422 `DerivationUnknown` otherwise).',
};

/** The body of `POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/speed-up`. */
export class BitcoinSpeedUpRequestDto {
  @ApiProperty(FEE_RATE_PROPERTY)
  @IsNumber()
  feeRateSatPerVb: number;

  @ApiPropertyOptional({
    description:
      'Wallet addresses (P2WPKH, of the wallet that sent the payment) whose confirmed coins may be added when the ' +
      'change does not cover the higher fee. Without them only the change pays.',
    type: [String],
    minItems: 1,
    maxItems: MAX_WALLET_ADDRESSES,
  })
  @IsAbsentOr()
  @IsArray()
  @IsString({ each: true })
  addresses?: string[];

  @ApiPropertyOptional(BIP32_PROPERTY)
  @IsAbsentOr()
  @IsBoolean()
  bip32Derivation?: boolean;
}

/** The body of `POST /v1/wallet/bitcoin/:blockchain/incoming/:txid/speed-up`. */
export class BitcoinChildPaysForParentRequestDto {
  @ApiProperty({
    description:
      'The wallet addresses (P2WPKH) whose outputs of the transaction the child spends; as `addresses` of prepare.',
    type: [String],
    minItems: 1,
    maxItems: MAX_WALLET_ADDRESSES,
  })
  @IsArray()
  @IsString({ each: true })
  addresses: string[];

  @ApiProperty(FEE_RATE_PROPERTY)
  @IsNumber()
  feeRateSatPerVb: number;

  @ApiPropertyOptional(BIP32_PROPERTY)
  @IsAbsentOr()
  @IsBoolean()
  bip32Derivation?: boolean;
}

/** What both speed-up routes answer. */
export class BitcoinSpeedUpPrepareBaseDto {
  @ApiProperty({ description: 'Pass to `submit` with the signed transaction.' })
  prepareId: string;

  @ApiProperty({
    deprecated: true,
    description: 'Always `9999-12-31T23:59:59.999Z`, as on `prepare`: a prepared payment has no time limit.',
  })
  expiresAt: string;

  @ApiProperty()
  blockchain: string;

  @ApiProperty({ enum: ['speedUp', 'childPaysForParent'] })
  kind: 'speedUp' | 'childPaysForParent';

  @ApiProperty({ description: 'Unsigned BIP-174 PSBT, base64, every input with witnessUtxo and nonWitnessUtxo.' })
  psbt: string;

  @ApiProperty({ description: 'Txid the signed transaction will have.' })
  txid: string;

  @ApiProperty({ description: 'The address of the output to the destination (outgoing) or to the wallet (incoming).' })
  destination: string;

  @ApiProperty({
    description:
      'Sats; what is paid now: the fee of the version that is replaced (outgoing), or the fees of the parent and its ' +
      'unconfirmed ancestors (incoming; while one of them is not stored the route answers 422 `AncestryUnknown`).',
  })
  currentFee: number;

  @ApiProperty({
    description:
      'sat/vB rounded UP to 0.1 (so up to 0.1 above what is paid now): the score at which a miner takes the version ' +
      'that is replaced, the lower of its own ' +
      'rate and its rate with its unconfirmed ancestors not taken before it (outgoing; never above its own rate, and ' +
      'its own rate without such ancestors or with ancestors that pay at least its own rate), from which a speed-up ' +
      'counts (a replacement needs at least this plus 0.1); incoming, the same score of the parent with its ' +
      'unconfirmed ancestors (a child needs at least this plus 0.1, else 422 `ParentFeeSufficient`), not the sum of ' +
      'their fees over the sum of their sizes. The model is Bitcoin Core v29.0’s block assembly by ancestor score; ' +
      'ancestors whose scores tie are ordered by their txids as Core orders them. A tie of the version itself with an ' +
      'ancestor set counts for the version (Core breaks it by txid): the higher score, so a rate above this outscores ' +
      'the version whichever way that tie is broken. Shown next to ' +
      '`packageFeeRate` (outgoing) or `feeRate` (incoming).',
  })
  currentFeeRate: number;

  @ApiProperty({ description: 'Sats; the fee of the new transaction.' })
  fee: number;

  @ApiProperty({
    description:
      'sat/vB, at least the chosen rate: outgoing, the own rate of the replacement (its fee, which also pays for ' +
      'unconfirmed ancestors, over its vsize) rounded UP to 0.1, which the device checks against the PSBT; incoming, ' +
      'the score at which a miner takes the child with the parent and its unconfirmed ancestors (as `currentFeeRate`, ' +
      'but a tie of the child itself with an ancestor set counted against it, the lower score) rounded DOWN to 0.1, a ' +
      'rate the child reaches whichever way that tie is broken (its txid depends on the inputs, fee and outputs the ' +
      'planner chooses and is known only once the unsigned transaction is built), above ' +
      '`currentFeeRate`. The rate to show next to ' +
      '`currentFeeRate` is `packageFeeRate` outgoing, this one incoming.',
  })
  feeRate: number;

  @ApiProperty({ description: 'Sats the speed-up costs on top of what is paid now.' })
  additionalFee: number;

  @ApiProperty({ description: 'Sats that stay in the wallet: the change (outgoing) or the child’s output (incoming).' })
  remaining: number;

  @ApiProperty({ description: 'Upper bound of the virtual size of the signed transaction.' })
  vsize: number;

  @ApiProperty({ description: 'Sats; the sum of the inputs.' })
  totalInput: number;

  @ApiProperty({ type: [BitcoinPreparedInputDto] })
  inputs: BitcoinPreparedInputDto[];

  @ApiProperty({ type: [BitcoinPreparedOutputDto] })
  outputs: BitcoinPreparedOutputDto[];

  @ApiProperty({
    type: FeeRateLimitsDto,
    description:
      'The bounds of a custom fee rate the rate was checked against (`custom` of `GET fees`). A replacement ' +
      '(outgoing) also needs at least `currentFeeRate` plus 0.1 and a higher own rate than the version it replaces, and ' +
      'must outbid a cancellation the node refuses only for its fee; a ' +
      'rate refused for any of these answers 422 `FeeRateTooLow` with `min`, the lowest step from the requested one up to ' +
      'this `max` that none of them refuses, else 422 `FeeRateOutOfRange` with the lowest and highest such step below the ' +
      'requested rate, or 409 `SpeedUpNotPossible` when no step from `currentFeeRate` plus 0.1 up to this `max` passes ' +
      '(see `feeRateSatPerVb` of the request).',
  })
  feeRateLimits: FeeRateLimitsDto;

  @ApiProperty({
    description:
      'Hex: the signed transaction that is replaced (outgoing), or the parent as stored, without witness (incoming), ' +
      'so the device can check recipient, amount and the current fee itself.',
  })
  originalTransactionHex: string;

  @ApiPropertyOptional({
    type: BitcoinPackageFeeDto,
    description:
      'Sats of `fee` for unconfirmed ancestors, as on prepare; always present for incoming. Exact in the model of ' +
      'Bitcoin Core v29.0: the least fee at which Core takes the transaction at the chosen rate or more (its block ' +
      'assembly with that rate as its minimum; ties among the ancestors ordered by their txids as Core orders them, ' +
      'a tie of the transaction itself with an ancestor set counted against it, as its txid is not available to the ' +
      'fee planner, which chooses the inputs, fee and outputs it depends on; it is known once the unsigned ' +
      'transaction is built), less the rate for its own size, never below 0. `ancestorVsize` is the size ' +
      'of the ancestors a miner takes together with it at that fee while `fee` is above 0; it is 0 when `fee` is 0 ' +
      '(the rate for its own size already makes a miner take it), also where a miner takes ancestors with it then. ' +
      '`ancestorCount` is the number of all its unconfirmed ancestors, not only those taken with it. A child carries 1 ' +
      'sat when it alone would be taken, as the device needs some fee for the parent, with `ancestorVsize` the ' +
      'ancestors a miner takes with it at the fee it pays (that 1 sat may let it be taken earlier, with more of ' +
      'them); outgoing, the live fee plus 0.1 sat/vB for the new size may be the higher fee (BIP ' +
      '125). The device checks only bounds on these fields: whole numbers, at most 24 ancestors and 101,000 vB, ' +
      'nothing without an ancestor, `fee` at most the chosen rate times `ancestorVsize` rounded up, and above 0 for a ' +
      'child.',
  })
  packageFee?: BitcoinPackageFeeDto;

  @ApiPropertyOptional({
    type: BitcoinPrepareFiatDto,
    description: 'Feature `fiatValues`: `amount` and `fee` at the stored BTC prices, as on prepare.',
  })
  fiat?: BitcoinPrepareFiatDto;
}

/** `POST .../outgoing/:txid/speed-up`: the prepared replacement. */
export class BitcoinSpeedUpPrepareResponseDto extends BitcoinSpeedUpPrepareBaseDto {
  @ApiProperty({ description: 'The payment it speeds up (the outgoing row with `replacesTxid: null`).' })
  replacesTxid: string;

  @ApiProperty({ description: 'The version it replaces: the payment or its live speed-up.' })
  currentTxid: string;

  @ApiProperty({
    description:
      'sat/vB rounded DOWN to 0.1, a rate the replacement reaches whichever way its own tie is broken: the score at ' +
      'which a miner takes the replacement with its unconfirmed ancestors, defined as `currentFeeRate` is for the ' +
      'version it replaces but with a tie of the replacement itself with an ancestor set counted against it (the ' +
      'lower score; at least the ' +
      'chosen rate); without such ancestors its own rate. `currentFeeRate` and `packageFeeRate` are the pair to compare (what ' +
      'is paid now, what the speed-up pays); `feeRate` is the transaction’s own rate rounded up, which the device ' +
      'verifies. Only in this answer.',
  })
  packageFeeRate: number;

  @ApiProperty({
    type: [String],
    minItems: 1,
    maxItems: MAX_PAYMENT_VERSIONS,
    description:
      'Hex: the signed transactions of every version of the payment, in order, from the payment itself (txid ' +
      '`replacesTxid`) to the version that is replaced (txid `currentTxid`), both included: one element for a first ' +
      'speed-up, and the last element always equals `originalTransactionHex`. Read from the outbox of this service ' +
      '(the payment and its speed-ups of this account that are queued, broadcast, confirmed or replaced, never a ' +
      'refused one), so the device can follow the chain from the payment the customer named to the version it ' +
      `replaces. At most ${MAX_PAYMENT_VERSIONS}; a payment with more versions, or whose versions cannot be read ` +
      'as such a chain, answers 409 `SpeedUpNotPossible`.',
  })
  versionTransactionsHex: string[];

  @ApiProperty({ description: 'Sats to the destination; the payment’s amount, never changed.' })
  amount: number;

  @ApiProperty({ description: 'Sats; the new change, 0 without change output.' })
  change: number;

  @ApiProperty({ type: String, nullable: true })
  changeAddress: string | null;

  @ApiProperty({ description: 'Sats of a remainder below 294 that went to the fee.' })
  changeAddedToFee: number;

  @ApiProperty({ description: 'Confirmed coins of `addresses` added to the inputs.' })
  addedInputs: number;
}

/** `POST .../incoming/:txid/speed-up`: the prepared child. */
export class BitcoinChildPaysForParentResponseDto extends BitcoinSpeedUpPrepareBaseDto {
  @ApiProperty({ description: 'The incoming transaction the child pays for.' })
  parentTxid: string;

  @ApiProperty({ description: 'Sats of the child’s output, equal to `remaining`.' })
  amount: number;
}

/** `speedUp` of an outgoing or history row (feature `bitcoinSpeedUp`). */
export class BitcoinSpeedUpStateDto {
  @ApiProperty({
    description:
      'True when the route would prepare a speed-up now, as far as it is known without a fee rate: the rate and the ' +
      'funds aside; on an outgoing row also the unconfirmed ancestors of its inputs, which the row does not read (the ' +
      'route answers `AncestryUnknown` or `TooManyUnconfirmedAncestors` for them); on an incoming row the ancestor ' +
      'limits are checked for the smallest child, so a child of more inputs may still exceed them.',
  })
  possible: boolean;

  @ApiPropertyOptional({ description: 'The code the route answers instead, while `possible` is false.' })
  reason?: string;
}
