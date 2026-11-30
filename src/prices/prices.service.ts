import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SafeFetchService } from '../outbound/safe-fetch.service';
import { resolvePriceSource } from './price-source';

const PRICE_CACHE_TTL_MS = 60_000;

@Injectable()
export class PricesService {
  private cached: { expiresAt: number; value: unknown } | undefined;

  constructor(
    private readonly config: ConfigService,
    private readonly safeFetch: SafeFetchService,
  ) {}

  async prices(): Promise<unknown> {
    const source = resolvePriceSource(
      this.config.get<string>('WALLET_PRICE_URL'),
      this.config.get<string>('WALLET_PRICE_HOSTS'),
    );
    if (this.cached && this.cached.expiresAt > Date.now()) {
      return this.cached.value;
    }
    const value = await this.safeFetch.fetchJson(source.url.toString(), {
      allowedContentTypes: ['application/json'],
      allowedHosts: source.hosts,
    });
    this.cached = { expiresAt: Date.now() + PRICE_CACHE_TTL_MS, value };
    return value;
  }
}
