import { Injectable } from '@nestjs/common';
import { WalletFamilies } from '../config/wallet-families';
import { WalletLookups } from '../config/wallet-lookups';

/**
 * LNURL and Lightning-address lookups. No endpoint reaches another service (docs/architecture-rule.md): these lookups
 * will be answered from `external_lookup`, which the sync service fills (docs/sync-migration-plan.md, step 7b). Until
 * then `walletLookups.lnurl` can only be `false` (src/config/wallet-lookups.ts), and they answer 403 without any
 * request.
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
