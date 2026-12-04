import { IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';
import { WalletChainId } from '../entities/passkey-address.entity';
import { SPARK_CHALLENGE_PATTERN, SPARK_SIGNATURE_PATTERN } from '../spark/spark.dto';

export class UpsertAddressDto {
  @IsIn(['bitcoin', 'ethereum', 'spark'])
  chain: WalletChainId;

  @IsString()
  @Length(1, 512)
  address: string;

  /**
   * Required for `spark`, not used for other chains: a challenge of `POST /v1/wallet/spark/identity-challenge` with
   * purpose `address` for the address's identity (docs/spark-spike.md, section 9). When given, it must be 32 bytes in
   * hex on every chain, else 400 `BadRequest`; the same holds for `signature`.
   */
  @IsOptional()
  @Matches(SPARK_CHALLENGE_PATTERN)
  challenge?: string;

  /** Required for `spark`: the identity key's signature of the challenge's message (64 bytes r || s, hex). */
  @IsOptional()
  @Matches(SPARK_SIGNATURE_PATTERN)
  signature?: string;
}
