import { ApiProperty } from '@nestjs/swagger';
import { IsArray, IsObject, IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import { SEED_PROTECTIONS } from '../entities/wallet-account.entity';
import {
  ImportedSeedRequestDto,
  ImportedSeedResponseDto,
  ImportedSeedSlotDto,
  ImportedSeedSlotRequestDto,
} from './imported-seed.dto';

// The wallet seed has the format of an imported seed (README, section "Password wallet") with exactly one slot, of kind
// `passphrase`. The decorators check only JSON type and presence (400 `BadRequest`); WalletSeedService checks shape,
// sizes, and the key derivation, and PasskeyService the step-up assertion.

export class WalletSeedRequestDto extends ImportedSeedRequestDto {
  @ApiProperty({
    type: [ImportedSeedSlotRequestDto],
    minItems: 1,
    maxItems: 1,
    description:
      'Exactly one slot, of kind `passphrase` (with `kdf`, without `credentialId`); any other answers 400 ' +
      '`EncryptedSecretInvalid`.',
  })
  @IsArray()
  slots: ImportedSeedSlotRequestDto[];
}

export class PasswordChangeSlotDto {
  @ApiProperty({
    format: 'uuid',
    description: 'The wallet seed, an import, or a private-key wallet of the account with a passphrase slot.',
  })
  secretId: string;

  @ApiProperty({ type: ImportedSeedSlotRequestDto, description: 'Its new passphrase slot.' })
  slot: ImportedSeedSlotRequestDto;
}

export class WalletSeedPasswordRequestDto {
  @ApiProperty({
    type: [PasswordChangeSlotDto],
    minItems: 1,
    maxItems: 41,
    description:
      'One new passphrase slot for every secret of the account that has one (the wallet seed, the imported seeds, and ' +
      'the private-key wallets), and no other.',
  })
  @IsArray()
  slots: PasswordChangeSlotDto[];

  // Required for a change; a request without it answers 400 `ChallengeInvalid` (the decorators only check the type).
  @ApiProperty({ description: 'The challenge of `POST /v1/wallet/seed/password/begin`.' })
  @IsAbsentOr()
  @IsString()
  challengeId?: string;

  @ApiProperty({
    description:
      'The WebAuthn assertion (AuthenticationResponseJSON) of a passkey of the account, without PRF results.',
  })
  @IsAbsentOr()
  @IsObject()
  response?: Record<string, unknown>;
}

export class PasswordChangeResultSlotDto {
  @ApiProperty({ format: 'uuid' })
  secretId: string;

  @ApiProperty({ type: ImportedSeedSlotDto })
  slot: ImportedSeedSlotDto;
}

export class PasswordChangeResultDto {
  @ApiProperty({ type: [PasswordChangeResultSlotDto] })
  slots: PasswordChangeResultSlotDto[];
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
