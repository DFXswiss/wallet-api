import { IsDefined, IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';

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

  @IsOptional()
  @IsString()
  @MaxLength(MAX_DESCRIPTION_LENGTH)
  description?: string;
}

export class CreateSparkSendDto {
  /**
   * What the user pasted or scanned: a mainnet Spark address or a mainnet BOLT11 invoice (an optional `lightning:`
   * prefix is dropped). A Lightning address, an LNURL or anything else is refused with 400 `SparkDestinationUnsupported`.
   */
  @IsString()
  @Length(1, 2048)
  @Matches(/\S/)
  destination: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_SATS)
  amountSats?: number;
}

export class SignSparkSendDto {
  /** The device's signature of the prepared package (the SDK's `TransferSignature`). */
  @IsDefined()
  signature: unknown;
}
