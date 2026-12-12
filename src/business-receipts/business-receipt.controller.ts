import {
  CanActivate,
  Controller,
  Get,
  Header,
  Injectable,
  Param,
  Query,
  Req,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiParam, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { ReceiptLimiter } from '../bitcoin/receipt/receipt-limiter';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletFeatures } from '../config/wallet-features';
import { PRICE_CURRENCIES } from '../prices/price-periods';
import { RECEIPT_LANGUAGES } from '../receipts/receipt-document';
import { BusinessReceiptService } from './business-receipt.service';
import { COINTRACKING_SCOPES } from './cointracking-export';

/**
 * The business receipts are documents of the merged history: while `dfxHistory` is off there is none, and the routes
 * answer 403 `WalletFeatureDisabled` as well, before the session check.
 */
@Injectable()
export class HistoryFeatureGuard implements CanActivate {
  constructor(private readonly features: WalletFeatures) {}

  canActivate(): true {
    this.features.assertEnabled('dfxHistory');
    return true;
  }
}

/**
 * Same path prefix as the history routes of `dfxHistory`. Guard order: the feature switch `businessReceipts`, then
 * `dfxHistory` (403 `WalletFeatureDisabled` while either is off), then SessionGuard, then the per-account receipt
 * budget, which the chain receipt shares (429 `ReceiptRateLimited`), then the service. The answers are documents of one
 * account, so they are never stored by a cache.
 */
@ApiTags('dfx-history')
@ApiBearerAuth()
@RequireWalletFeature('businessReceipts')
@UseGuards(WalletFeatureGuard, HistoryFeatureGuard, SessionGuard)
@Controller('wallet/history')
export class BusinessReceiptController {
  constructor(
    private readonly receipts: BusinessReceiptService,
    private readonly limiter: ReceiptLimiter,
  ) {}

  @Get('export/cointracking')
  @Header('Cache-Control', 'no-store')
  @ApiQuery({
    name: 'scope',
    enum: COINTRACKING_SCOPES,
    required: false,
    description:
      'Default `all`. `withoutDfxExport` leaves out the buys, sells, swaps, and referral rewards that the ' +
      'CoinTracking export of the DFX account holds.',
  })
  @ApiProduces('text/csv')
  @ApiOkResponse({
    description: 'The CoinTracking CSV of the completed entries, as a download.',
  })
  async cointracking(@Req() request: AuthenticatedRequest, @Query('scope') scope: unknown): Promise<StreamableFile> {
    const walletAccountId = request.walletAccountId as string;
    this.limiter.take(walletAccountId);
    const file = await this.receipts.cointracking(walletAccountId, scope);
    const body = Buffer.from(file.csv, 'utf8');
    return new StreamableFile(body, {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${file.fileName}"`,
      length: body.length,
    });
  }

  @Get(':id/receipt')
  @Header('Cache-Control', 'no-store')
  @ApiParam({
    name: 'id',
    description: 'The id of an entry of GET /v1/wallet/history.',
  })
  @ApiQuery({
    name: 'currency',
    enum: PRICE_CURRENCIES,
    description: 'The fiat currency of the values.',
  })
  @ApiQuery({
    name: 'language',
    enum: RECEIPT_LANGUAGES,
    required: false,
    description: 'Default `en`.',
  })
  @ApiProduces('application/pdf')
  @ApiOkResponse({
    description: 'The PDF receipt, as a download.',
    schema: { type: 'string', format: 'binary' },
  })
  async receipt(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Query('currency') currency: unknown,
    @Query('language') language: unknown,
  ): Promise<StreamableFile> {
    const walletAccountId = request.walletAccountId as string;
    // After the guards, before any check of the request: every such request uses the budget.
    this.limiter.take(walletAccountId);
    const file = await this.receipts.receipt(walletAccountId, id, {
      currency,
      language,
    });
    return new StreamableFile(Buffer.from(file.pdf), {
      type: 'application/pdf',
      disposition: `attachment; filename="${file.fileName}"`,
      length: file.pdf.length,
    });
  }
}
