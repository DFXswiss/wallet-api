import { ApiProperty } from '@nestjs/swagger';
import { Matches } from 'class-validator';

export class DfxProofChallengeRequestDto {
  @ApiProperty({ description: 'An address of the wallet account, 1 to 512 characters without white space.' })
  @Matches(/^\S{1,512}$/)
  address: string;
}

export class DfxProofChallengeDto {
  @ApiProperty({ description: '32 bytes in hex, for one statement of this session about exactly this address.' })
  challenge: string;

  @ApiProperty({
    description: 'The text the key of the address signs, exactly as it is (README.md, "DFX sign-in statement").',
  })
  message: string;

  @ApiProperty({ description: 'ISO 8601.' })
  expiresAt: string;
}

export class DfxProofRequestDto extends DfxProofChallengeRequestDto {
  @ApiProperty({
    description: '`challenge` of `POST /v1/wallet/dfx-proof/challenge` for the same address in the same letters.',
  })
  @Matches(/^[0-9a-f]{64}$/)
  challenge: string;

  @ApiProperty({
    description:
      'The signature of the address key over `message`: P2WPKH as BIP-137 in base64 (header 39 to 42), EVM as ' +
      '`personal_sign` in 0x hex, Spark as the 64 bytes r and s of the identity key in lower-case hex.',
  })
  @Matches(/^\S{1,512}$/)
  signature: string;
}

export class DfxProofDto {
  @ApiProperty({
    description:
      'The signature (EIP-191 `personal_sign`, 65 bytes as 0x hex) over the configured message followed by the address ' +
      'as it was sent (README.md, "DFX sign-in statement").',
  })
  signature: string;
}
