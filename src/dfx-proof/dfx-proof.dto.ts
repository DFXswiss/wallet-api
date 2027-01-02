import { ApiProperty } from '@nestjs/swagger';
import { Matches } from 'class-validator';

export class DfxProofRequestDto {
  @ApiProperty({ description: 'An address of the wallet account, 1 to 512 characters without white space.' })
  @Matches(/^\S{1,512}$/)
  address: string;
}

export class DfxProofDto {
  @ApiProperty({
    description:
      'The signature (EIP-191 `personal_sign`, 65 bytes as 0x hex) over the configured message followed by the address ' +
      'as it was sent (README.md, "DFX sign-in statement").',
  })
  signature: string;
}
