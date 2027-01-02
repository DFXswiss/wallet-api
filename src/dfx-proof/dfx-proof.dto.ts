import { ApiProperty } from '@nestjs/swagger';
import { Matches } from 'class-validator';

export class DfxProofRequestDto {
  @ApiProperty({ description: 'An address of the wallet account, 1 to 512 characters without white space.' })
  @Matches(/^\S{1,512}$/)
  address: string;
}

export class DfxProofDto {
  @ApiProperty({ description: 'The signed statement, a compact JWS (README.md, "DFX sign-in statement").' })
  proof: string;

  @ApiProperty({ format: 'date-time', description: 'The time of `exp`: 120 seconds after the statement was made.' })
  expiresAt: string;
}
