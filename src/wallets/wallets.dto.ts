import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Allow, IsArray, IsObject, IsString, ValidateIf } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import { MAX_WALLET_ADDRESSES } from '../bitcoin/bitcoin-limits';
import { MAX_WALLET_NAME_LENGTH } from '../migrations/1799170000000-WalletSettingsNames';
import { BITCOIN_NETWORKS } from '../bitcoin/bitcoin-network';
import { MAX_SLOTS_PER_SECRET } from '../encrypted-secret/encrypted-secret.format';
import {
  EncryptedPayloadDto,
  ImportedSeedSlotDto,
  ImportedSeedSlotRequestDto,
} from '../encrypted-secret/imported-seed.dto';

// The decorators check only JSON type and presence (400 `BadRequest`). Formats, sizes, and counts are checked by
// WalletsService, which answers the documented codes. Before both, PlaintextSecretGuard refuses a plaintext private
// key, seed, or private extended key in any field (400 `PlaintextSecretRefused`).

const BlockchainProperty = () =>
  ApiProperty({ enum: Object.keys(BITCOIN_NETWORKS), description: 'BitcoinTestnet4 and BitcoinRegtest only on loc.' });

// The optional name of a new watch-only wallet (feature `walletNames`). `@Allow` keeps the field through the
// ValidationPipe without a type check: while the feature is off it is ignored, as every unknown field was before the
// feature; while it is on WalletsService checks it (400 `WalletNameInvalid`).
const CreateNameProperty = () =>
  applyDecorators(
    ApiPropertyOptional({
      type: String,
      nullable: true,
      maxLength: MAX_WALLET_NAME_LENGTH,
      description:
        'Feature walletNames: the name of the new wallet, trimmed, 1 to 64 characters without control characters; ' +
        'absent or null for none. Ignored while the feature is off and for a wallet that exists already.',
    }),
    Allow(),
  );

export class AddressWalletRequestDto {
  @BlockchainProperty()
  @IsString()
  blockchain: string;

  @CreateNameProperty()
  name?: unknown;

  @ApiProperty({
    type: [String],
    minItems: 1,
    maxItems: MAX_WALLET_ADDRESSES,
    description: 'Addresses of the blockchain of any standard type (P2PKH, P2SH, P2WPKH, P2WSH, P2TR).',
  })
  @IsArray()
  @IsString({ each: true })
  addresses: string[];
}

export class XpubWalletRequestDto {
  @BlockchainProperty()
  @IsString()
  blockchain: string;

  @ApiProperty({
    description:
      'An account extended public key (depth 3): xpub, ypub, zpub on Bitcoin, tpub, upub, vpub on the test networks, ' +
      "optionally with its origin `[fingerprint/purpose'/coin'/account']`. Never a private key.",
  })
  @IsString()
  extendedKey: string;

  @ApiPropertyOptional({
    enum: ['wpkh', 'tr', 'sh-wpkh', 'pkh'],
    description: 'The script type of an xpub or tpub without origin (default pkh); must agree with origin and version.',
  })
  @IsAbsentOr()
  @IsString()
  scriptType?: string;

  @CreateNameProperty()
  name?: unknown;
}

/** `POST /v1/wallet/wallets/:id/name` (feature `walletNames`): the field must be there, a string or null. */
export class WalletNameRequestDto {
  @ApiProperty({
    type: String,
    nullable: true,
    maxLength: MAX_WALLET_NAME_LENGTH,
    description:
      'The name of the watch-only wallet, trimmed, 1 to 64 characters without control characters; null clears it.',
  })
  @ValidateIf((_object: object, value: unknown) => value !== null)
  @IsString()
  name: string | null;
}

export class DescriptorWalletRequestDto {
  @BlockchainProperty()
  @IsString()
  blockchain: string;

  @ApiProperty({
    maxLength: 300,
    example: "wpkh([d34db33f/84'/0'/0']xpub.../<0;1>/*)#checksum",
    description:
      'An output descriptor of one account: wpkh(KEY), tr(KEY), sh(wpkh(KEY)), or pkh(KEY), where KEY is ' +
      '`[fingerprint/path]xpub.../<0;1>/*` (or `/0/*`, `/1/*`; receive and change are both watched), the origin ' +
      'optional and of any path, an xpub on Bitcoin and a tpub on the test networks at the depth of its origin (depth 3 ' +
      'without origin). An optional #checksum must be right. Never a private key.',
  })
  @IsString()
  descriptor: string;

  @CreateNameProperty()
  name?: unknown;
}

export class XpubCandidatesRequestDto {
  @BlockchainProperty()
  @IsString()
  blockchain: string;

  @ApiProperty({ description: 'The extendedKey of POST wallets/xpub: an account key, optionally with its origin.' })
  @IsString()
  extendedKey: string;
}

export class CandidateBalanceDto {
  @ApiProperty({ description: 'Satoshis.' })
  confirmed: number;

  @ApiProperty({ description: 'Satoshis.' })
  unconfirmed: number;

  @ApiProperty({ description: 'Satoshis.' })
  total: number;
}

export class XpubCandidateDto {
  @ApiProperty({ enum: ['wpkh', 'tr', 'sh-wpkh', 'pkh'] })
  scriptType: string;

  @ApiProperty({
    description: 'The account descriptor POST wallets/xpub (with this scriptType) and POST wallets/descriptor store.',
  })
  descriptor: string;

  @ApiProperty({
    enum: ['syncing', 'used', 'unused'],
    description:
      'syncing while one of its first 10 receive and 10 change addresses is not synced since the account asked for ' +
      'it; else used when one has a transaction or was refused by the sync service for its long history (more ' +
      'history entries than it follows; such an address is never synced again and is used, not syncing), else unused.',
  })
  state: string;

  @ApiProperty({
    description:
      'Distinct transactions of those addresses the account sees. The transactions of an address refused for its long ' +
      'history are not kept, so a used candidate may answer fewer, even 0.',
  })
  txCount: number;

  @ApiProperty({ type: CandidateBalanceDto })
  balance: CandidateBalanceDto;
}

export class XpubCandidatesDto {
  @ApiProperty({
    type: [XpubCandidateDto],
    description: 'One per script type the key admits: one when its origin or version fixes it, else all four.',
  })
  candidates: XpubCandidateDto[];

  @ApiProperty({
    description:
      'False while a candidate is syncing: wait for the live event chain, which reports the end of an address sync, ' +
      'and read again at once after each one until it is true. Every call takes one read of the budget (600 per hour ' +
      'and instance, shared with the list); one that adds requests of the account takes a write on top.',
  })
  complete: boolean;
}

export class PrivateKeyWalletRequestDto {
  @ApiProperty({ format: 'uuid', description: 'Chosen by the device (lower case); bound into the associated data.' })
  @IsString()
  id: string;

  @ApiProperty({ type: EncryptedPayloadDto, description: 'The private key, encrypted on the device.' })
  @IsObject()
  payload: EncryptedPayloadDto;

  @ApiProperty({ type: [ImportedSeedSlotRequestDto], minItems: 1, maxItems: MAX_SLOTS_PER_SECRET })
  @IsArray()
  slots: ImportedSeedSlotRequestDto[];

  @BlockchainProperty()
  @IsString()
  blockchain: string;

  @ApiProperty({
    description: 'The public key of the private key, hex: 33 bytes compressed, or 65 bytes uncompressed (P2PKH only).',
  })
  @IsString()
  publicKey: string;
}

export class WalletDescriptorDto {
  @ApiProperty({ format: 'uuid' })
  descriptorId: string;

  @ApiProperty()
  blockchain: string;

  @ApiProperty()
  descriptor: string;

  @ApiProperty({ enum: ['wpkh', 'tr', 'sh-wpkh', 'pkh'] })
  scriptType: string;

  @ApiProperty({ type: String, nullable: true })
  scannedAt: string | null;
}

export class WalletAddressDto {
  @ApiProperty()
  blockchain: string;

  @ApiProperty()
  address: string;

  @ApiProperty({ enum: ['wpkh', 'tr', 'sh-wpkh', 'pkh', 'sh', 'wsh'] })
  scriptType: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The single-key descriptor of a private-key wallet, the account descriptor of an xpub wallet.',
  })
  descriptor: string | null;

  @ApiProperty({ type: Number, nullable: true, enum: [0, 1], description: 'xpub wallet: receive (0) or change (1).' })
  chain: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'xpub wallet: the derivation index.' })
  index: number | null;

  @ApiProperty()
  syncing: boolean;

  @ApiPropertyOptional({
    description:
      'Only in an xpub wallet: whether the account sees a transaction of the address, in the mempool or in a block.',
  })
  used?: boolean;
}

export class ReceiveAddressDto {
  @ApiProperty({ description: 'The index of the address on chain 0.' })
  index: number;

  @ApiProperty()
  address: string;
}

export class DeviceBindingDto {
  @ApiProperty({ description: 'Whether a proof of the key bound the wallet to this wallet account.' })
  bound: boolean;
}

export class DeviceChallengeDto {
  @ApiProperty({ format: 'uuid' })
  challengeId: string;

  @ApiProperty({
    description: 'The text the hardware wallet signs: `DFX Web Wallet key proof <checksum> <nonce>`.',
    example: 'DFX Web Wallet key proof 8zl0zxma 00112233445566778899aabbccddeeff',
  })
  message: string;

  @ApiProperty({ description: 'ISO 8601.' })
  expiresAt: string;
}

export class DeviceProofRequestDto {
  @ApiProperty({ format: 'uuid' })
  @IsString()
  challengeId: string;

  @ApiProperty({
    description:
      'The Bitcoin signed message over `message` in the compact 65-byte form, base64, by the P2WPKH key at ' +
      '`<account path>/0/0`.',
  })
  @IsString()
  signature: string;
}

export class WalletSecretDto {
  @ApiProperty({ type: EncryptedPayloadDto })
  payload: EncryptedPayloadDto;

  @ApiProperty({ type: [ImportedSeedSlotDto] })
  slots: ImportedSeedSlotDto[];
}

export class WalletDto {
  @ApiProperty({ description: "`passkey` for the DFX Web Wallet's own wallet, else a UUID." })
  id: string;

  @ApiProperty({ enum: ['passkey', 'seed', 'private-key', 'xpub', 'address'] })
  kind: string;

  @ApiProperty()
  createdAt: string;

  @ApiProperty({ type: [String] })
  blockchains: string[];

  @ApiProperty()
  watchOnly: boolean;

  @ApiProperty({ type: [String], description: 'The script types POST prepare spends for this wallet (wpkh).' })
  spendableScriptTypes: string[];

  @ApiProperty({ enum: ['WatchOnly', 'ScriptTypeNotSpendable'], nullable: true })
  readOnlyReason: string | null;

  @ApiProperty({ enum: ['none', 'syncing', 'synced', 'error'] })
  syncState: string;

  @ApiProperty({ type: String, nullable: true, description: 'The account descriptor of an xpub wallet.' })
  descriptor: string | null;

  @ApiProperty({
    type: [WalletDescriptorDto],
    description: "The registered descriptors of the DFX Web Wallet's own wallet or an imported seed.",
  })
  descriptors: WalletDescriptorDto[];

  @ApiProperty({
    type: [WalletAddressDto],
    description: 'The fixed addresses of a private-key, address, or xpub wallet.',
  })
  addresses: WalletAddressDto[];

  @ApiPropertyOptional({
    type: ReceiveAddressDto,
    nullable: true,
    description: 'Only an xpub wallet: the next receive address; null with the reason in receiveMissing.',
  })
  receive?: ReceiveAddressDto | null;

  @ApiPropertyOptional({ enum: ['scanning', 'address-cap', 'sync-error'], nullable: true })
  receiveMissing?: string | null;

  @ApiPropertyOptional({
    type: DeviceBindingDto,
    description: 'Only an xpub wallet that can be a device account (README.md "Hardware wallets").',
  })
  device?: DeviceBindingDto;

  @ApiProperty({ type: WalletSecretDto, nullable: true })
  secret: WalletSecretDto | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'Feature walletNames: the name of an address or xpub wallet, null for none and for every other kind. Absent ' +
      'while the feature is off.',
  })
  name?: string | null;
}

export class WalletListDto {
  @ApiProperty({ type: [WalletDto] })
  items: WalletDto[];
}
