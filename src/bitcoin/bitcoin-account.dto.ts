import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsNumber, IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT, MAX_UTXO_LIMIT } from './account-view';
import { MAX_WALLET_ADDRESSES } from './bitcoin-limits';
import { BitcoinSaleDto, PaymentSwapDto } from './bitcoin-prepare.dto';
import { BitcoinSpeedUpStateDto } from './bitcoin-speed-up.dto';
import { BitcoinOutgoingDto, HISTORY_ID_DESCRIPTION } from './bitcoin-submit.dto';

// The decorators check only JSON type and presence (400 `BadRequest`). Count, format, and range are checked by
// ChainService, which answers the documented codes (`AddressInvalid`, `HistoryLimitInvalid`, `UtxoLimitInvalid`,
// `UtxoCursorInvalid`).
export class BitcoinAccountRequestDto {
  @ApiPropertyOptional({
    description:
      'BIP-84 receive and change addresses derived by the device (P2WPKH on the route network). Without addresses the ' +
      'account answers from the addresses of the registered descriptors (`POST descriptor`); 404 ' +
      '`DescriptorNotRegistered` when there is none.',
    type: [String],
    minItems: 1,
    maxItems: MAX_WALLET_ADDRESSES,
  })
  @IsAbsentOr()
  @IsArray()
  @IsString({ each: true })
  addresses?: string[];

  @ApiPropertyOptional({
    description:
      'The BIP-84 receive addresses the device may use, in derivation order from index 0 (P2WPKH on the route ' +
      'network); not together with `addresses`. The service runs the gap-limit scan: it watches and answers only the ' +
      'addresses up to 5 unused ones after the last used one, and answers `receiveIndex`, `receiveAddress`, and ' +
      '`receiveAddressReused`.',
    type: [String],
    minItems: 1,
    maxItems: MAX_WALLET_ADDRESSES,
  })
  @IsAbsentOr()
  @IsArray()
  @IsString({ each: true })
  receiveAddresses?: string[];

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_HISTORY_LIMIT, default: DEFAULT_HISTORY_LIMIT, type: 'integer' })
  @IsAbsentOr()
  @IsNumber()
  historyLimit?: number;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: MAX_UTXO_LIMIT,
    default: MAX_UTXO_LIMIT,
    type: 'integer',
    description: 'The most unspent outputs of the answer.',
  })
  @IsAbsentOr()
  @IsNumber()
  utxoLimit?: number;

  @ApiPropertyOptional({
    description: '`utxosNextCursor` of the answer before: `utxos` go on behind its last output.',
  })
  @IsAbsentOr()
  @IsString()
  utxoCursor?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'An imported seed of the account (M-03 part B, `GET /v1/wallet/imported-seeds`) or a wallet of `GET ' +
      '/v1/wallet/wallets` (private key, extended public key, addresses): answers from its descriptors or addresses ' +
      "only. Without it the answer is of the DFX Web Wallet's own wallet. Not together with `addresses` " +
      '(400 `WalletSelectorInvalid`).',
  })
  @IsAbsentOr()
  @IsString()
  importId?: string;

  @ApiPropertyOptional({
    enum: ['wpkh', 'tr', 'sh-wpkh', 'pkh'],
    description:
      'With `importId`: only the descriptor of this script type, or for a wallet of `GET /v1/wallet/wallets` the ' +
      'fixed addresses of this script type.',
  })
  @IsAbsentOr()
  @IsString()
  scriptType?: string;
}

export class BitcoinBalanceDto {
  @ApiProperty({ description: 'Confirmed balance in sats.' })
  confirmed: number;

  @ApiProperty({ description: 'Unconfirmed change in sats; negative while a spend is in the mempool.' })
  unconfirmed: number;

  @ApiProperty({ description: 'confirmed + unconfirmed, in sats.' })
  total: number;
}

export class BitcoinAddressViewDto extends BitcoinBalanceDto {
  @ApiProperty()
  address: string;

  @ApiProperty({ description: 'Confirmed plus unconfirmed transactions touching the address.' })
  txCount: number;

  @ApiProperty({ description: 'True when the address has history. The device runs gap-limit discovery with it.' })
  used: boolean;

  @ApiProperty({
    description: 'True while the sync service has not synced the address yet (new, rolled back, failed).',
  })
  syncing: boolean;
}

export class BitcoinUtxoDto {
  @ApiProperty()
  txid: string;

  @ApiProperty()
  vout: number;

  @ApiProperty({ description: 'Sats.' })
  value: number;

  @ApiProperty()
  address: string;

  @ApiProperty()
  confirmed: boolean;

  @ApiProperty({ type: Number, nullable: true })
  height: number | null;

  @ApiProperty()
  confirmations: number;
}

export class BitcoinHistoryEntryDto {
  @ApiProperty()
  txid: string;

  @ApiProperty()
  confirmed: boolean;

  @ApiProperty({ type: Number, nullable: true })
  height: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Block time, Unix seconds.' })
  time: number | null;

  @ApiProperty()
  confirmations: number;

  @ApiProperty({ description: 'Sats received minus sats spent by the given addresses; includes the fee it paid.' })
  netAmount: number;

  @ApiProperty({ description: 'Whole transaction fee in sats.' })
  fee: number;

  @ApiProperty({ enum: ['incoming', 'outgoing', 'self'] })
  direction: 'incoming' | 'outgoing' | 'self';

  @ApiPropertyOptional({ description: HISTORY_ID_DESCRIPTION })
  historyId?: string;

  @ApiPropertyOptional({
    type: BitcoinSpeedUpStateDto,
    description:
      'Feature `bitcoinSpeedUp` (only while it is on): whether this transaction can be sped up now: one the account ' +
      'sent, confirmed or not, as its outgoing row says (`POST outgoing/:txid/speed-up`), another one by a child that ' +
      'spends the wallet’s unspent output of it (`POST incoming/:txid/speed-up`); else the code the route answers ' +
      '(a confirmed incoming or self transaction: `ParentConfirmed`; an unconfirmed one that is an out-of-date version ' +
      'of a payment its sender sped up or cancelled: `ParentReplaced`; one whose unconfirmed ancestors exceed the ' +
      'ancestor limits even with the smallest child: `TooManyUnconfirmedAncestors`; one whose fee, or the fee or ' +
      'chain of an unconfirmed ancestor, is not stored yet: `AncestryUnknown`). Two exceptions: a confirmed outgoing ' +
      'transaction without an outgoing row answers `PaymentAlreadyConfirmed`, where the route answers 404 ' +
      '`PaymentNotFound`, because the answer cannot tell a payment older than the recent outgoing rows from one not sent ' +
      'through this service; and an unconfirmed incoming or self transaction whose unconfirmed ancestors this answer ' +
      'could not read within the bounds all its rows share (README.md, "Speed up a transaction") answers ' +
      '`AncestryUnknown` (retryable) when no earlier refusal applies (`ParentReplaced`, `OutputAlreadySpent` first), ' +
      'or `TooManyUnconfirmedAncestors` when what it read already exceeds the ancestor limits, where the route, which ' +
      'reads them alone, may prepare a child.',
  })
  speedUp?: BitcoinSpeedUpStateDto;

  @ApiPropertyOptional({
    enum: ['cancel', 'speedUp'],
    nullable: true,
    description:
      'Feature `bitcoinSpeedUp` (only while it is on): when the transaction is a replacement the account sent, whether ' +
      'it cancelled or sped up its payment; else null.',
  })
  replacementKind?: 'cancel' | 'speedUp' | null;

  @ApiPropertyOptional({
    type: BitcoinSaleDto,
    description:
      'Only on a transaction the account sent for a DFX sale (README.md "Sales"): the sale its `prepare` named. Show ' +
      'it as a sale, never as a payment to a recipient. Absent on every other row.',
  })
  sale?: BitcoinSaleDto;

  @ApiPropertyOptional({
    type: PaymentSwapDto,
    description:
      'Feature `dfxSwap` (only while it is on), only on a transaction the account sent for a swap through DFX ' +
      '(README.md "Swap"): the swap its `prepare` named. Show it as a swap, never as a payment to a recipient. Absent ' +
      'on every other row.',
  })
  swap?: PaymentSwapDto;
}

export class BitcoinAccountResponseDto {
  @ApiProperty()
  blockchain: string;

  @ApiProperty()
  tipHeight: number;

  @ApiProperty({ type: BitcoinBalanceDto })
  balance: BitcoinBalanceDto;

  @ApiProperty({ type: [BitcoinAddressViewDto] })
  addresses: BitcoinAddressViewDto[];

  @ApiProperty({
    type: [BitcoinUtxoDto],
    description:
      'The unspent outputs, at most `utxoLimit`. A wallet with more answers the largest first, page by page ' +
      '(`utxosNextCursor`). Their sum is not the balance.',
  })
  utxos: BitcoinUtxoDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The `utxoCursor` of the next page of `utxos`; null when no output follows.',
  })
  utxosNextCursor: string | null;

  @ApiProperty({ type: [BitcoinHistoryEntryDto], description: 'Unconfirmed first, then newest first.' })
  history: BitcoinHistoryEntryDto[];

  @ApiProperty()
  historyLimit: number;

  @ApiProperty({ description: 'False when older transactions exist that are not in `history`.' })
  historyComplete: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Once every address is synced, the time the sync service last confirmed the chain tip (ISO); null before.',
  })
  syncedAt: string | null;

  @ApiProperty({
    description:
      'True when every address is synced at the current tip and the chain index is at most 2 blocks behind its node. ' +
      'False while addresses sync or the index catches up; the answer is then the last synced state.',
  })
  complete: boolean;

  @ApiProperty({
    type: [BitcoinOutgoingDto],
    description:
      'The account’s submitted transactions of this blockchain that are not final yet, and those that became final ' +
      'in the last 7 days, newest first (at most 50).',
  })
  outgoing: BitcoinOutgoingDto[];

  @ApiProperty({
    type: BitcoinOutgoingDto,
    nullable: true,
    description:
      'The account’s unresolved payment of this blockchain: its oldest `queued` transaction (wallet-api holds the ' +
      'signed payment, the node has not accepted it yet), or null. While there is one, `prepare` answers 409 ' +
      '`PaymentUnresolved`; the sync service resolves it.',
  })
  unresolvedPayment: BitcoinOutgoingDto | null;

  @ApiPropertyOptional({
    description:
      'With `receiveAddresses` only: the index of the address to show and to receive the change, the first after ' +
      'the last used one (at most the last address sent).',
  })
  receiveIndex?: number;

  @ApiPropertyOptional({ description: 'With `receiveAddresses` only: the address at `receiveIndex`.' })
  receiveAddress?: string;

  @ApiPropertyOptional({
    description: 'With `receiveAddresses` only: true when every address sent is used, so `receiveAddress` is reused.',
  })
  receiveAddressReused?: boolean;
}
