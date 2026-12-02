import { ApiProperty } from '@nestjs/swagger';
import { IsString } from 'class-validator';

// The decorator checks only the JSON type (400 `BadRequest`); ChainService checks the descriptor (400
// `DescriptorInvalid`).
export class BitcoinDescriptorRequestDto {
  @ApiProperty({
    description:
      'The public BIP-84 account descriptor of the wallet, receive and change: `wpkh([fingerprint/84h/coin h/account ' +
      'h]xpub/<0;1>/*)` (tpub on testnet and regtest), checksum optional. The origin is required: coin type 0 on ' +
      'mainnet, 1 on the test networks, the key at depth 3. Never a private key.',
  })
  @IsString()
  descriptor: string;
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
