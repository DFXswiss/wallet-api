import {
  Allow,
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { SPARK_SEND_STATUSES } from '../migrations/1798200000000-SparkWallet';

/** 21 million BTC in sats: no amount can be larger. */
export const MAX_SATS = 2_100_000_000_000_000;

/** BOLT11 descriptions are at most 639 bytes; longer text never fits an invoice. */
export const MAX_DESCRIPTION_LENGTH = 639;

/** A challenge of `POST /v1/wallet/spark/identity-challenge`: 32 bytes, hex. */
export const SPARK_CHALLENGE_PATTERN = /^[0-9a-fA-F]{64}$/;
/** An ECDSA signature as 64 bytes r || s, hex (what the SDK's Spark signer returns for `signMessage`). */
export const SPARK_SIGNATURE_PATTERN = /^[0-9a-fA-F]{128}$/;
const IDENTITY_PATTERN = /^0[23][0-9a-fA-F]{64}$/;

export class StartSparkSessionDto {
  /** The compressed identity public key of the device's Spark signer (hex); must match the stored Spark address. */
  @Matches(IDENTITY_PATTERN)
  identityPublicKey: string;

  /**
   * Required: a challenge with purpose `session` for this identity (docs/spark-spike.md, section 9). Optional here, as
   * in `UpsertAddressDto`, so a start without it answers 400 `SparkIdentityProofRequired` rather than a validation error.
   */
  @IsOptional()
  @Matches(SPARK_CHALLENGE_PATTERN)
  challenge?: string;

  /** Required: the identity key's signature of the challenge's message (64 bytes r || s, hex); optional here as above. */
  @IsOptional()
  @Matches(SPARK_SIGNATURE_PATTERN)
  signature?: string;
}

export class SparkIdentityChallengeDto {
  /** The compressed identity public key the device will prove (hex). */
  @Matches(IDENTITY_PATTERN)
  identityPublicKey: string;

  /** What the proof is for: storing the Spark address (`address`) or starting a device session (`session`). */
  @IsIn(['address', 'session'])
  purpose: 'address' | 'session';
}

/**
 * Query values arrive as strings. They are checked as decimal strings of an exact range here and turned into numbers by
 * the controller, so no transformation package is needed (the architecture rule allows only listed packages).
 */
export class SignRequestsQueryDto {
  /** Long poll: how long to wait for a pending request when none is there yet (0 answers at once), 0 to 25. */
  @IsOptional()
  @Matches(/^(?:[0-9]|1[0-9]|2[0-5])$/)
  waitSeconds?: string;
}

/**
 * `GET /v1/wallet/spark/send/:id`: with both values the route waits for a change of the send; with none or only one of
 * them it answers at once. Each is checked whenever it is given.
 */
export class SparkSendQueryDto {
  /** Long poll: how long to wait for a change of the send (0 answers at once), 0 to 20. */
  @IsOptional()
  @Matches(/^(?:[0-9]|1[0-9]|20)$/)
  waitSeconds?: string;

  /** Long poll: the status of the send as the client knows it, one of the statuses the route answers. */
  @IsOptional()
  @IsIn([...SPARK_SEND_STATUSES])
  knownStatus?: string;
}

export class AnswerSignRequestDto {
  /** The signer's result, as the device's signer returned it (an object or a list). */
  @IsDefined()
  answer: unknown;
}

export class RefuseSignRequestDto {
  /** Why the device refused, for example `policy` or `user-declined`; never free text. */
  @Matches(/^[a-z][a-z-]{0,39}$/)
  code: string;
}

export class SparkSendsQueryDto {
  /** `true`: only the sends that are not final; `false` or absent: also those that became final in the last 24 hours. */
  @IsOptional()
  @IsIn(['true', 'false'])
  open?: string;
}

export class SparkPaymentsQueryDto {
  /** 0 to 10000. */
  @IsOptional()
  @Matches(/^(?:[0-9]{1,4}|10000)$/)
  offset?: string;

  /** 1 to 100. */
  @IsOptional()
  @Matches(/^(?:[1-9][0-9]?|100)$/)
  limit?: string;
}

/** A query value checked by the DTOs above, as a number; undefined stays undefined. */
export function queryNumber(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number(value);
}

export class CreateSparkReceiveDto {
  @IsIn(['bolt11', 'sparkAddress'])
  method: 'bolt11' | 'sparkAddress';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_SATS)
  amountSats?: number;

  /**
   * For `bolt11` only, the amount in fiat instead of `amountSats`: `{ amount, currency }` as for a send. Only the JSON
   * type is checked here; the service converts it to sats with the current price and answers 400 `SparkAmountInvalid`
   * for a malformed one or one with `sparkAddress`, and 400 `SparkAmountConflict` when `amountSats` is given as well.
   */
  @IsOptional()
  @IsObject()
  amountFiat?: unknown;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_DESCRIPTION_LENGTH)
  description?: string;
}

export class CreateSparkSendDto {
  /**
   * What the user pasted or scanned: a mainnet Spark address or a mainnet BOLT11 invoice (an optional `lightning:`
   * prefix is dropped). A Lightning address, an LNURL or anything else is refused with 400 `SparkDestinationUnsupported`.
   * Required unless `lookupId` is given.
   */
  @ValidateIf((dto: CreateSparkSendDto) => dto.lookupId === undefined || dto.destination !== undefined)
  @IsString()
  @Length(1, 2048)
  @Matches(/\S/)
  destination?: string;

  /**
   * Instead of `destination`: the id of a resolved LNURL lookup of the account (`/v1/wallet/lnurl/lookups`), whose
   * invoice the send pays (docs/spark-scan-to-pay.md).
   */
  @IsOptional()
  @IsUUID()
  lookupId?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_SATS)
  amountSats?: number;

  /**
   * The amount in fiat instead of `amountSats`: `{ amount, currency }`, `amount` a decimal string with at most nine
   * digits before the point and at most two after it, above zero, `currency` one of `chf`, `eur`, `usd`. Only the JSON
   * type is checked here; the service checks the rest and answers 400 `SparkAmountInvalid`, and 400
   * `SparkAmountConflict` when `amountSats` is given as well.
   */
  @IsOptional()
  @IsObject()
  amountFiat?: unknown;

  /**
   * A UUID the device makes once per payment intent and sends with every repetition of the request: the same id
   * answers the same send instead of storing another one.
   */
  @IsOptional()
  @IsUUID()
  clientRequestId?: string;

  /**
   * The swap through DFX whose deposit this send pays (README.md, "Swap"): `{ orderUid, targetAssetId, targetAmount }`.
   * Feature `dfxSwap`; while it is off, a present `swap` answers 403 `WalletFeatureDisabled`. The service checks every
   * shape, and that the target is offered at that moment (`GET /v1/wallet/swap/assets`) and has the decimals of the
   * amount, and answers 400 `SwapInvalid`. The answers name it `dfxSwap`: their `swap` is the leaf swap of the send.
   */
  @Allow()
  swap?: unknown;
}

/**
 * `POST /v1/wallet/spark/send/:id/confirm`: the user confirmed the prepared send. `confirmation` is the transaction
 * confirmation of feature `transactionPasskeyConfirmation` (the `challengeId` of `POST send/:id/confirm/begin` and the
 * passkey assertion as `response`, or an e-mail account's `signature`); while the feature is off it is ignored, and
 * while it is on the service answers every malformed value with 400 `TransactionConfirmationInvalid`.
 */
export class ConfirmSparkSendDto {
  @Allow()
  confirmation?: unknown;
}

export class SignSparkSendDto {
  /** The device's signature of the prepared package (the SDK's `TransferSignature`). */
  @IsDefined()
  signature: unknown;
}
