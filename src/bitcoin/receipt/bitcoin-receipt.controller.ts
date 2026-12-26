import { Controller, Get, Header, Param, Query, Req, StreamableFile, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiParam, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../../auth/session.guard';
import { RequireWalletFeature, WalletFeatureGuard } from '../../config/wallet-feature.guard';
import { PRICE_CURRENCIES } from '../../prices/price-periods';
import { RECEIPT_LANGUAGES } from '../../receipts/receipt-document';
import { BitcoinFamilyGuard } from '../bitcoin-family.guard';
import { BITCOIN_NETWORKS } from '../bitcoin-network';
import { BitcoinReceiptService } from './bitcoin-receipt.service';
import { ReceiptLimiter } from './receipt-limiter';

// Same path prefix as BitcoinController. Guard order: BitcoinFamilyGuard (403 WalletFamilyDisabled while the bitcoin
// family is off), then the feature switch `chainReceipts` (403 WalletFeatureDisabled while it is off), then
// SessionGuard, then the per-account budget, then the service. The answer is a document of one wallet, so it is never
// stored by a cache.
@ApiTags('bitcoin')
@ApiBearerAuth()
@RequireWalletFeature('chainReceipts')
@UseGuards(BitcoinFamilyGuard, WalletFeatureGuard, SessionGuard)
@Controller('wallet/bitcoin/:blockchain')
export class BitcoinReceiptController {
  constructor(
    private readonly receipts: BitcoinReceiptService,
    private readonly limiter: ReceiptLimiter,
  ) {}

  @Get('transactions/:txid/receipt')
  @Header('Cache-Control', 'no-store')
  @ApiParam({
    name: 'blockchain',
    enum: Object.keys(BITCOIN_NETWORKS),
    description:
      'A Bitcoin blockchain id of the environment: `Bitcoin` or `BitcoinMutinynet`; `BitcoinTestnet4` and `BitcoinRegtest` ' +
      'only on loc. Others answer 404 `EsploraNotConfigured`.',
  })
  @ApiParam({ name: 'txid', description: 'The transaction id, 64 hex digits.' })
  @ApiQuery({ name: 'currency', enum: PRICE_CURRENCIES, description: 'The fiat currency of the values.' })
  @ApiQuery({ name: 'language', enum: RECEIPT_LANGUAGES, required: false, description: 'Default `en`.' })
  @ApiQuery({
    name: 'importId',
    required: false,
    description:
      'The id of an imported seed (M-03 part B) or of another wallet of `GET /v1/wallet/wallets` but the DFX Web ' +
      "Wallet's own wallet: the receipt of that wallet. Without it the receipt is of the DFX Web Wallet's own " +
      'wallet, as `account` answers it.',
  })
  @ApiProduces('application/pdf')
  @ApiOkResponse({ description: 'The PDF receipt, as a download.', schema: { type: 'string', format: 'binary' } })
  async receipt(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Param('txid') txid: string,
    @Query('currency') currency: unknown,
    @Query('language') language: unknown,
    @Query('importId') importId: unknown,
  ): Promise<StreamableFile> {
    const walletAccountId = request.walletAccountId as string;
    // After the guards, before any check of the request: every such request uses the budget.
    this.limiter.take(walletAccountId);
    const file = await this.receipts.receipt(walletAccountId, blockchain, { txid, currency, language, importId });
    return new StreamableFile(Buffer.from(file.pdf), {
      type: 'application/pdf',
      disposition: `attachment; filename="${file.fileName}"`,
      length: file.pdf.length,
    });
  }
}
