import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import { EVM_NETWORK_IDS } from '../evm/evm-networks';

/** The longest text a QR code, a paste or a manual entry may be. */
export const MAX_DESTINATION_INPUT_LENGTH = 2048;
/** The Bitcoin network a Bitcoin address is read for when the request names none. */
export const DEFAULT_DESTINATION_BLOCKCHAIN = 'Bitcoin';

export class DestinationRequestDto {
  @ApiProperty({
    description:
      'The raw text of a QR code, a paste or a manual entry: a BOLT11 invoice, a Spark address, a Bitcoin address, a BIP-21 URI, an EVM address, or an ERC-681 URI.',
    minLength: 1,
    maxLength: MAX_DESTINATION_INPUT_LENGTH,
  })
  @IsString()
  @Length(1, MAX_DESTINATION_INPUT_LENGTH)
  @Matches(/\S/)
  input: string;

  @ApiPropertyOptional({
    description:
      'The blockchain id of the Bitcoin routes the wallet pays on; a Bitcoin address of another network answers `DestinationOtherNetwork`.',
    default: DEFAULT_DESTINATION_BLOCKCHAIN,
    example: DEFAULT_DESTINATION_BLOCKCHAIN,
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  blockchain?: string;
}

export class DestinationDto {
  @ApiProperty({ enum: ['bolt11', 'sparkAddress', 'bitcoinAddress', 'lnurlPay', 'lightningAddress', 'evmAddress'] })
  kind: string;

  @ApiPropertyOptional({
    enum: ['service', 'device'],
    description:
      'For lnurlPay and lightningAddress: `service` for a link of a listed DFX API host, resolved in a lookup; `device` for a third-party server, whose invoice the device fetches itself and sends as a BOLT11 destination.',
  })
  resolver?: string;

  @ApiPropertyOptional({
    description:
      'True on an OpenCryptoPay link, absent otherwise: pay it through `POST /v1/wallet/open-crypto-pay/payments`, which ' +
      'offers every way of paying the link and the wallet have in common.',
  })
  openCryptoPay?: boolean;

  @ApiProperty({ enum: ['spark', 'bitcoin', 'evm'], description: 'The wallet family that pays the destination.' })
  family: string;

  @ApiProperty({ description: 'The destination as the send routes take it.' })
  normalized: string;

  @ApiPropertyOptional({ description: 'For a Bitcoin address: the blockchain id of the Bitcoin routes.' })
  blockchain?: string;

  @ApiPropertyOptional({ description: 'The amount to pay, in sats.' })
  amountSats?: number;

  @ApiPropertyOptional({
    enum: ['invoice', 'uri'],
    description: 'Where amountSats comes from: the BOLT11 invoice, or the amount of a BIP-21 URI. Present with it.',
  })
  amountSource?: string;

  @ApiPropertyOptional({
    description: 'The amount of a BIP-21 URI, in sats, when its lightning invoice carries another amount.',
  })
  uriAmountSats?: number;

  @ApiPropertyOptional({ description: 'For an invoice: when it expires, ISO 8601.' })
  expiresAt?: string;

  @ApiPropertyOptional({ description: 'For a Lightning address: the address in lower case.' })
  address?: string;

  @ApiPropertyOptional({
    description:
      'For the Bitcoin address of a BIP-21 URI whose lightning value is not paid: { from: "lightning", reason }, the ' +
      'reason being expired, otherNetwork, hostNotAllowed, unsupported or unrecognized. The client shows the payment ' +
      'as on-chain, not Lightning, with its on-chain fee, and the user confirms that; it is never paid silently.',
  })
  fallback?: { from: 'lightning'; reason: string };

  @ApiPropertyOptional({
    enum: EVM_NETWORK_IDS,
    isArray: true,
    description: 'For an EVM address: the networks it can be paid on; for an ERC-681 request only its own.',
  })
  networks?: string[];

  @ApiPropertyOptional({ enum: EVM_NETWORK_IDS, description: 'For an ERC-681 request: its network.' })
  network?: string;

  @ApiPropertyOptional({
    description: 'For an ERC-681 request: the asset to pay, an id of `GET /v1/wallet/assets`.',
    example: 'Ethereum:USDC',
  })
  assetId?: string;

  @ApiPropertyOptional({
    description:
      'For an ERC-681 request that names an amount: a whole number in the smallest unit of the asset, decimal.',
  })
  amount?: string;
}
