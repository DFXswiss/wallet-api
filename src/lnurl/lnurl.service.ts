import { Injectable } from '@nestjs/common';
import { WalletFamilies } from '../config/wallet-families';
import { WalletLookups } from '../config/wallet-lookups';

/**
 * The first form of the LNURL and Lightning-address lookups (`GET /v1/wallet/lnurl`,
 * `GET /v1/wallet/lightning-address/:address`). No endpoint reaches another service (docs/architecture-rule.md), and a
 * GET that answers at once cannot wait for the sync service: the lookups are served by `POST /v1/wallet/lnurl/lookups`
 * and `GET /v1/wallet/lnurl/lookups/:id` (src/lnurl/lnurl-lookup.controller.ts) from `lnurl_lookup`. These two routes
 * stay refused with 403 whatever `walletLookups.lnurl` says.
 */
@Injectable()
export class LnurlService {
  // Lightning is paid only through Spark in this wallet, so the spark switch is checked first.
  constructor(
    private readonly families: WalletFamilies,
    private readonly lookups: WalletLookups,
  ) {}

  /** 403 `WalletFamilyDisabled` while spark is off, else 403 `LookupDisabled`; nothing is validated or requested. */
  async lookup(): Promise<never> {
    this.families.assertEnabled('spark');
    throw this.lookups.disabled();
  }
}
