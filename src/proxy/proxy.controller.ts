import { Controller, Get, Param, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { walletError } from '../common/wallet-error';
import { BitcoinFamilyGuard } from '../bitcoin/bitcoin-family.guard';
import { ChainService } from '../bitcoin/chain/chain.service';

@ApiTags('proxy')
@Controller('wallet')
export class ProxyController {
  constructor(private readonly chain: ChainService) {}

  /**
   * The public Esplora paths `blocks/tip/height`, `blocks/tip/hash`, and `fee-estimates`, answered from the database in
   * Esplora's format (step 3 of docs/sync-migration-plan.md); every other path stays refused. No forwarding. The time
   * the sync service wrote the row is in `Last-Modified`, so a client sees how old the answer is. BitcoinFamilyGuard
   * answers first: 403 `WalletFamilyDisabled` while the family is off, 403 `WalletNetworkDisabled` for a network whose
   * switch is off.
   */
  @Get('esplora/:blockchain/*')
  @UseGuards(BitcoinFamilyGuard)
  async esplora(@Param('blockchain') blockchain: string, @Req() request: Request, @Res() response: Response) {
    const path = this.relativeEsploraPath(request.path);
    const queryIndex = request.originalUrl.indexOf('?');
    const query = queryIndex >= 0 ? request.originalUrl.slice(queryIndex) : '';
    const answer = await this.chain.esplora(blockchain, path, query);
    response.setHeader('content-type', answer.contentType);
    response.setHeader('cache-control', 'no-cache');
    response.setHeader('last-modified', answer.syncedAt.toUTCString());
    response.status(200).send(answer.body);
  }

  private relativeEsploraPath(fullPath: string): string {
    const marker = '/esplora/';
    const index = fullPath.indexOf(marker);
    if (index < 0) {
      throw walletError(400, 'EsploraPathInvalid');
    }
    const remainder = fullPath.slice(index + marker.length);
    const slash = remainder.indexOf('/');
    return (slash < 0 ? '' : remainder.slice(slash + 1)).replace(/\/+$/, '');
  }
}
