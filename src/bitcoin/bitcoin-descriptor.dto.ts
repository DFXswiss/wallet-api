import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';

// The decorators check only the JSON type (400 `BadRequest`); ChainService checks the descriptor (400
// `DescriptorInvalid`) and the import id (400 `ImportIdInvalid`, 404 `ImportedSeedNotFound`).
export class BitcoinDescriptorRequestDto {
  @ApiProperty({
    description:
      'The public BIP-84 account descriptor of the wallet, receive and change: `wpkh([fingerprint/84h/coin h/account ' +
      'h]xpub/<0;1>/*)` (tpub on testnet and regtest), checksum optional. The origin is required: coin type 0 on ' +
      'mainnet, 1 on the test networks, the key at depth 3. Never a private key. With `importId` also ' +
      '`tr([…/86h/…]xpub/<0;1>/*)`, `sh(wpkh([…/49h/…]xpub/<0;1>/*))`, and `pkh([…/44h/…]xpub/<0;1>/*)`.',
  })
  @IsString()
  descriptor: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The imported seed (M-03 part B) this descriptor belongs to; one descriptor per script type, at most 4. Without ' +
      "it the descriptor is of the DFX Web Wallet's own wallet (BIP-84 only).",
  })
  @IsAbsentOr()
  @IsString()
  importId?: string;
}

export class BitcoinDescriptorResponseDto {
  @ApiProperty()
  descriptorId: string;

  @ApiProperty({
    description: 'The stored form: hardened steps written `h`, the fingerprint in lower case, with its checksum.',
  })
  descriptor: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'When the sync service last finished the gap-limit scan of the descriptor; null while it scans.',
  })
  scannedAt: string | null;
}
