import { CanActivate, Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';

/**
 * Refuses the fiat route with 404 `FIAT_BALANCES_DISABLED` while the feature `fiatBalances` is off (on in `dev` and
 * `loc` only), before the session check, validation, and database access.
 */
@Injectable()
export class FiatBalancesGuard implements CanActivate {
  constructor(private readonly features: WalletFeatures) {}

  canActivate(): true {
    if (!this.features.isEnabled('fiatBalances')) {
      throw walletError(404, 'FIAT_BALANCES_DISABLED');
    }
    return true;
  }
}
