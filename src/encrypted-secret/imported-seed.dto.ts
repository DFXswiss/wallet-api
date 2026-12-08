import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsNumber, IsObject, IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import {
  MAX_CIPHERTEXT_BYTES,
  MAX_CREDENTIAL_ID_LENGTH,
  MAX_SLOTS_PER_SECRET,
  MIN_CIPHERTEXT_BYTES,
} from './encrypted-secret.format';

// The decorators check only JSON type and presence (400 `BadRequest`). Shape, version, and sizes are checked by
// ImportedSeedService (400 `EncryptedSecretInvalid`, 400 `SlotKindNotSupported`). Binary fields are base64url
// without padding.

export class EncryptedPayloadDto {
  @ApiProperty({ enum: [1] })
  v: number;

  @ApiProperty({ enum: ['A256GCM'] })
  alg: string;

  @ApiProperty({ description: 'AES-GCM nonce, 12 bytes.' })
  nonce: string;

  @ApiProperty({
    description: `AES-256-GCM ciphertext with tag, ${MIN_CIPHERTEXT_BYTES} to ${MAX_CIPHERTEXT_BYTES} bytes.`,
  })
  ciphertext: string;
}

export class ImportedSeedSlotRequestDto {
  @ApiProperty({ enum: [1] })
  @IsNumber()
  v: number;

  @ApiProperty({ format: 'uuid', description: 'Chosen by the device (lower case); bound into the associated data.' })
  @IsString()
  id: string;

  @ApiProperty({
    enum: ['passkey-prf', 'passphrase'],
    description: '`passphrase` is reserved for the project for passkeys without PRF: 400 `SlotKindNotSupported`.',
  })
  @IsString()
  kind: string;

  @ApiProperty({
    maxLength: MAX_CREDENTIAL_ID_LENGTH,
    description: 'The WebAuthn credential id of an active passkey of this account (base64url).',
  })
  @IsString()
  credentialId: string;

  @ApiPropertyOptional({ description: 'Key derivation of a `passphrase` slot; not allowed on `passkey-prf`.' })
  @IsAbsentOr()
  @IsObject()
  kdf?: Record<string, unknown>;

  @ApiProperty({ description: 'AES-GCM nonce, 12 bytes.' })
  @IsString()
  nonce: string;

  @ApiProperty({ description: 'The data key wrapped with AES-256-GCM, 48 bytes.' })
  @IsString()
  wrappedKey: string;
}

export class ImportedSeedRequestDto {
  @ApiProperty({ format: 'uuid', description: 'Chosen by the device (lower case); bound into the associated data.' })
  @IsString()
  id: string;

  @ApiProperty({ type: EncryptedPayloadDto })
  @IsObject()
  payload: EncryptedPayloadDto;

  @ApiProperty({ type: [ImportedSeedSlotRequestDto], minItems: 1, maxItems: MAX_SLOTS_PER_SECRET })
  @IsArray()
  slots: ImportedSeedSlotRequestDto[];
}

export class ImportedSeedSlotDto {
  @ApiProperty({ enum: [1] })
  v: number;

  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: ['passkey-prf', 'passphrase'] })
  kind: string;

  @ApiProperty({ type: String, nullable: true })
  credentialId: string | null;

  @ApiProperty({ type: Object, nullable: true })
  kdf: Record<string, unknown> | null;

  @ApiProperty()
  nonce: string;

  @ApiProperty()
  wrappedKey: string;

  @ApiProperty()
  createdAt: string;
}

export class ImportedSeedResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  createdAt: string;

  @ApiProperty()
  updatedAt: string;

  @ApiProperty({ type: EncryptedPayloadDto })
  payload: EncryptedPayloadDto;

  @ApiProperty({ type: [ImportedSeedSlotDto] })
  slots: ImportedSeedSlotDto[];
}

export class ImportedSeedListDto {
  @ApiProperty({ type: [ImportedSeedResponseDto] })
  items: ImportedSeedResponseDto[];
}
