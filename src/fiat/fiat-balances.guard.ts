import { CanActivate, Injectable } from '@nestjs/common';
import { WalletFeatures } from '../config/wallet-features';

/**
 * Refuses the fiat route with 403 `WalletFeatureDisabled` while the feature `fiatBalances` is off (on in `dev` and
 * `loc` only), before the session check, validation, and database access.
 */
@Injectable()
export class FiatBalancesGuard implements CanActivate {
  constructor(private readonly features: WalletFeatures) {}

  canActivate(): true {
    this.features.assertEnabled('fiatBalances');
    return true;
  }
}
