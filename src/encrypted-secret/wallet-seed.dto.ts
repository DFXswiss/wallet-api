import { ApiProperty } from '@nestjs/swagger';
import { SEED_PROTECTIONS } from '../entities/wallet-account.entity';
import { ImportedSeedRequestDto, ImportedSeedResponseDto, ImportedSeedSlotRequestDto } from './imported-seed.dto';

// The wallet seed has the format of an imported seed (README, section "Password wallet") with exactly one slot, of kind
// `passphrase`. The decorators of the imported-seed DTOs check only JSON type and presence (400 `BadRequest`);
// WalletSeedService checks shape, sizes, and the key derivation.

export class WalletSeedRequestDto extends ImportedSeedRequestDto {}

export class WalletSeedPasswordRequestDto extends ImportedSeedSlotRequestDto {}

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
