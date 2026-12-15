import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsObject, IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import { PasswordChangeSlotDto } from '../encrypted-secret/wallet-seed.dto';

// The decorators check only JSON type (400 `BadRequest`); a missing or malformed value is answered by EmailLoginService
// (400 `EmailInvalid`, `LoginProofInvalid`, `WalletNameInvalid`, `EncryptedSecretInvalid`, `KdfParametersTooWeak`).
// Binary fields are base64url without padding.

const KDF_DESCRIPTION =
  'The Argon2id parameters of the login proof: `{ name: "argon2id", version: 19, memoryKiB, iterations, ' +
  'parallelism: 1, salt }`, the same rules as the `kdf` of a passphrase slot; new proofs use 65536, 3, 1 and a ' +
  '16-byte salt of their own.';

export class LoginKdfDto {
  @ApiProperty({ enum: ['argon2id'] })
  name: string;

  @ApiProperty({ enum: [19] })
  version: number;

  @ApiProperty({ minimum: 65536, maximum: 1048576 })
  memoryKiB: number;

  @ApiProperty({ minimum: 3, maximum: 64 })
  iterations: number;

  @ApiProperty({ enum: [1] })
  parallelism: number;

  @ApiProperty({ description: '16 to 64 bytes, base64url.' })
  salt: string;
}

export class EmailPreloginRequestDto {
  @ApiProperty({ description: 'The e-mail address; trimmed, in NFC, in lower case before use.' })
  @IsAbsentOr()
  @IsString()
  email?: string;
}

export class EmailPreloginResponseDto {
  @ApiProperty({
    type: LoginKdfDto,
    description: 'The parameters of the login proof; for an address no account has, stand-in parameters.',
  })
  kdf: LoginKdfDto;
}

export class EmailRegisterRequestDto {
  @ApiProperty({ description: 'The e-mail address; trimmed, in NFC, in lower case before use.' })
  @IsAbsentOr()
  @IsString()
  email?: string;

  @ApiProperty({ type: LoginKdfDto, description: KDF_DESCRIPTION })
  @IsAbsentOr()
  @IsObject()
  kdf?: Record<string, unknown>;

  @ApiProperty({ description: 'The login proof, 32 bytes, base64url (43 characters).' })
  @IsAbsentOr()
  @IsString()
  loginProof?: string;

  @ApiProperty({
    description:
      'The confirmation key: the BIP340 x-only public key (32 bytes, base64url) of the key the device derives from the ' +
      'password for the confirmation of a payment (README.md, "E-mail login", "Transaction confirmation").',
  })
  @IsAbsentOr()
  @IsString()
  confirmKey?: string;

  @ApiPropertyOptional({
    maxLength: 64,
    description: 'Checked (1 to 64 characters, no control characters) but not stored: the device keeps the name.',
  })
  @IsAbsentOr()
  @IsString()
  walletName?: string;
}

export class EmailLoginRequestDto {
  @ApiProperty({ description: 'The e-mail address; trimmed, in NFC, in lower case before use.' })
  @IsAbsentOr()
  @IsString()
  email?: string;

  @ApiPropertyOptional({
    description:
      'Optional: the confirmation key (BIP340 x-only, 32 bytes, base64url) of the password. Stored only while the ' +
      'account has none (an account registered before the key existed); never replaces a key.',
  })
  @IsAbsentOr()
  @IsString()
  confirmKey?: string;

  @ApiProperty({ description: 'The login proof, 32 bytes, base64url (43 characters).' })
  @IsAbsentOr()
  @IsString()
  loginProof?: string;
}

export class SignInResponseDto {
  @ApiProperty({ description: 'The wallet session token (as `register/finish` and `authenticate/finish` answer it).' })
  token: string;

  @ApiProperty({ format: 'uuid' })
  accountId: string;
}

export class EmailPasswordRequestDto {
  @ApiProperty({ description: 'The current login proof, 32 bytes, base64url: the step-up of the change.' })
  @IsAbsentOr()
  @IsString()
  loginProof?: string;

  @ApiProperty({ type: LoginKdfDto, description: `The parameters of the new login proof. ${KDF_DESCRIPTION}` })
  @IsAbsentOr()
  @IsObject()
  kdf?: Record<string, unknown>;

  @ApiProperty({ description: 'The new login proof, 32 bytes, base64url.' })
  @IsAbsentOr()
  @IsString()
  newLoginProof?: string;

  @ApiProperty({
    description:
      'The confirmation key: the BIP340 x-only public key (32 bytes, base64url) of the key the device derives from the new ' +
      'password for the confirmation of a payment (README.md, "E-mail login", "Transaction confirmation").',
  })
  @IsAbsentOr()
  @IsString()
  confirmKey?: string;

  @ApiProperty({
    type: [PasswordChangeSlotDto],
    minItems: 1,
    maxItems: 41,
    description:
      'One new passphrase slot for every secret of the account that has one (the wallet seed, the imported seeds, and ' +
      'the private-key wallets), and no other, as for `POST /v1/wallet/seed/password`.',
  })
  @IsArray()
  slots: PasswordChangeSlotDto[];
}
