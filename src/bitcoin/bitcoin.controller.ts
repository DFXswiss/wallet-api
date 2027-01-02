import { Body, Controller, Get, HttpCode, Optional, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { HistoryIds } from '../dfx-history/history-ids';
import { historyWithSwaps } from '../swap/payment-swap';
import { AccountLimiter } from './account-limiter';
import { BitcoinAccountRequestDto, BitcoinAccountResponseDto } from './bitcoin-account.dto';
import { BitcoinDescriptorRequestDto, BitcoinDescriptorResponseDto } from './bitcoin-descriptor.dto';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BitcoinFeesResponseDto } from './bitcoin-fees.dto';
import { historyWithSales } from './bitcoin-sale';
import { BITCOIN_NETWORKS } from './bitcoin-network';
import { BitcoinSendService } from './bitcoin-send.service';
import { ChainService } from './chain/chain.service';

// The `blockchain` path parameter of every route. `@ApiParam` is a method decorator in this @nestjs/swagger version,
// so each route carries it.
const BlockchainParam = () =>
  ApiParam({
    name: 'blockchain',
    enum: Object.keys(BITCOIN_NETWORKS),
    description:
      'A Bitcoin blockchain id of the environment: `Bitcoin` or `BitcoinMutinynet`; `BitcoinTestnet4` and `BitcoinRegtest` ' +
      'only on loc. Others answer 404 `EsploraNotConfigured`.',
  });

// Guard order: BitcoinFamilyGuard (403 WalletFamilyDisabled while the bitcoin family is off), then SessionGuard,
// then the ValidationPipe, then the service. `prepare` and `submit` are in BitcoinSendController.
@ApiTags('bitcoin')
@ApiBearerAuth()
@UseGuards(BitcoinFamilyGuard, SessionGuard)
@Controller('wallet/bitcoin/:blockchain')
export class BitcoinController {
  constructor(
    private readonly chain: ChainService,
    private readonly send: BitcoinSendService,
    private readonly accounts: AccountLimiter,
    // Provided by HistoryIdModule; without it (a test module) the answers carry no `historyId`.
    @Optional() private readonly historyIds?: HistoryIds,
  ) {}

  /**
   * From the database: the given addresses, or without addresses the registered descriptors' addresses, with the
   * account's outgoing transactions from the outbox (`outgoing`), all read on one snapshot.
   */
  @Post('account')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinAccountResponseDto })
  async account(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinAccountRequestDto,
  ) {
    const walletAccountId = request.walletAccountId as string;
    // After the guards and the ValidationPipe, before any service check: every such request uses the budget.
    this.accounts.take(walletAccountId);
    // The outgoing transactions of the wallet the view answers (the passkey wallet, or one imported seed), and the
    // account's unresolved payment: a queued payment of any of its wallets refuses the next prepare.
    const { alongside, receive, ...view } = await this.chain.account(
      walletAccountId,
      blockchain,
      dto,
      async (db, wallet, read, reads) => {
        const outgoing = await this.send.outgoing(walletAccountId, blockchain, wallet.importId, db);
        const unresolvedPayment = await this.send.unresolved(walletAccountId, blockchain, db);
        // Feature `bitcoinSpeedUp`: the outputs live prepared payments reserve, an output of each unconfirmed transaction of
        // the history that can still be spent (`utxos` of the answer are a page and may not hold it), and what the incoming
        // route reads of the parents of the history, on the same snapshot (not answered).
        const reserved = await this.send.speedUpReservations(walletAccountId, blockchain, db);
        const unconfirmed = read.history.filter((entry) => !entry.confirmed).map((entry) => entry.txid);
        const coins = reserved && unconfirmed.length > 0 ? await reads.unspentOf(unconfirmed, reserved) : [];
        const parents = await this.send.speedUpParents(blockchain, read, db);
        // The sales of the account's sent transactions (README.md "Sales"), on the same snapshot (not answered).
        const sales = await this.send.sales(walletAccountId, blockchain, db);
        // Feature `dfxSwap`: the swaps they pay (README.md "Swap"), in the same way.
        const swaps = await this.send.swaps(walletAccountId, blockchain, db);
        return { outgoing, unresolvedPayment, reserved, coins, parents, sales, swaps };
      },
    );
    const { reserved, coins, parents, sales, swaps, ...extra } = alongside as NonNullable<typeof alongside>;
    // Feature `bitcoinSpeedUp`: the history rows say whether each can be sped up (only while it is on).
    const rows = { history: view.history, utxos: coins };
    const spedUp = this.send.historyWithSpeedUp(rows, extra.outgoing, reserved, parents);
    // A row of a sale names its sale, so the wallet never shows it as a payment to a recipient (no feature switch).
    // A row of a swap names its swap in the same way, while the feature `dfxSwap` is on.
    const history = historyWithSwaps(historyWithSales(spedUp.history, sales), swaps);
    const plain = { ...view, history, ...extra };
    // Feature `opaqueHistoryIds`: every row and payment names its entry of the history by `historyId`.
    const answer = this.historyIds ? await this.historyIds.withAccountIds(walletAccountId, blockchain, plain) : plain;
    if (!receive) {
      return answer;
    }
    return {
      ...answer,
      receiveIndex: receive.receiveIndex,
      receiveAddress: receive.receiveAddress,
      receiveAddressReused: receive.receiveAddressReused,
    };
  }

  /** From the database, with the time of the estimates. */
  @Get('fees')
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinFeesResponseDto })
  fees(@Param('blockchain') blockchain: string) {
    return this.chain.fees(blockchain);
  }

  /** Registers the wallet's public BIP-84 account descriptor once; the sync service derives and watches its addresses. */
  @Post('descriptor')
  @HttpCode(201)
  @BlockchainParam()
  @ApiCreatedResponse({ type: BitcoinDescriptorResponseDto })
  descriptor(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinDescriptorRequestDto,
  ) {
    return this.chain.registerDescriptor(request.walletAccountId as string, blockchain, dto.descriptor, dto.importId);
  }
}
