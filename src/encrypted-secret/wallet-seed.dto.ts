import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsObject, IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import { SEED_PROTECTIONS } from '../entities/wallet-account.entity';
import { ImportedSeedRequestDto, ImportedSeedResponseDto, ImportedSeedSlotRequestDto } from './imported-seed.dto';

// The wallet seed has the format of an imported seed (README, section "Password wallet") with exactly one slot, of kind
// `passphrase`. The decorators check only JSON type and presence (400 `BadRequest`); WalletSeedService checks shape,
// sizes, and the key derivation, and PasskeyService the step-up assertion.

export class WalletSeedRequestDto extends ImportedSeedRequestDto {}

export class WalletSeedPasswordRequestDto {
  @ApiProperty({ type: ImportedSeedSlotRequestDto, description: 'The new passphrase slot.' })
  @IsObject()
  slot: ImportedSeedSlotRequestDto;

  @ApiPropertyOptional({ description: 'The challenge of `POST /v1/wallet/seed/password/begin`.' })
  @IsAbsentOr()
  @IsString()
  challengeId?: string;

  @ApiPropertyOptional({
    description:
      'The WebAuthn assertion (AuthenticationResponseJSON) of a passkey of the account, without PRF results.',
  })
  @IsAbsentOr()
  @IsObject()
  response?: Record<string, unknown>;
}

export class WalletSeedStateDto {
  @ApiProperty({
    enum: SEED_PROTECTIONS,
    description: '`prf`: the device derives the seed from the passkey; `password`: the device opens `walletSeed`.',
  })
  seedProtection: string;

  @ApiProperty({
    type: ImportedSeedResponseDto,
    nullable: true,
    description: 'The stored wallet seed of a `password` account; null for `prf` and before the device stored it.',
  })
  walletSeed: ImportedSeedResponseDto | null;
}
