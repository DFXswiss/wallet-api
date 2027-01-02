import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { AssetPriceService } from './asset-price.service';
import type { AssetPriceReloadDto } from './asset-reload.dto';
import { AssetReload, AssetReloadStore } from './asset-reload.store';
import { parseCurrency, parsePeriod } from './price-history';

/**
 * The reload of the price of an asset (docs/asset-prices.md, "Reload"). It only stores the request and reads its progress:
 * the sync service compares with the source.
 */
@Injectable()
export class AssetReloadService {
  constructor(
    private readonly prices: AssetPriceService,
    private readonly store: AssetReloadStore,
  ) {}

  async request(
    accountId: string,
    asset: string,
    rawCurrency: unknown,
    rawPeriod: unknown,
  ): Promise<AssetPriceReloadDto> {
    const currency = parseCurrency(rawCurrency);
    const period = parsePeriod(rawPeriod);
    await this.prices.listed(asset);
    const reload = await this.store.request(accountId, asset, currency, period);
    if (!reload) {
      throw walletError(429, 'AssetReloadRateLimited');
    }
    return toDto(asset, reload);
  }

  async newest(accountId: string, asset: string): Promise<AssetPriceReloadDto> {
    await this.prices.listed(asset);
    return toDto(asset, await this.store.newest(accountId, asset));
  }
}

function toDto(asset: string, reload: AssetReload | null): AssetPriceReloadDto {
  return {
    asset,
    currency: reload?.currency ?? null,
    period: reload?.period ?? null,
    state: reload === null ? 'none' : (reload.result ?? 'running'),
    reason: reload?.reason ?? null,
    requestedAt: reload?.requestedAt.toISOString() ?? null,
    doneAt: reload?.doneAt?.toISOString() ?? null,
  };
}
