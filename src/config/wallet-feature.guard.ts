import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { WalletFeature, WalletFeatures } from './wallet-features';

const WALLET_FEATURE = 'walletFeature';

// Names the feature a controller or route belongs to; WalletFeatureGuard refuses it while the feature is off. A route
// of a controller that names a feature may name one more: the route then needs both (`POST /v1/wallet/wallets/:id/name`
// needs `walletManagement` of its controller and its own `walletNames`). A controller or route that needs several
// features names all of them (the e-mail login also needs `passwordWallet`): it is refused while any of them is off.
export const RequireWalletFeature = (feature: WalletFeature, ...more: WalletFeature[]) =>
  SetMetadata(WALLET_FEATURE, [feature, ...more]);

// Refuses a route of a feature that is off with 403 `WalletFeatureDisabled`, before the session, validation, and the
// route's own work: the features of the controller first, then those of the route. A route under this guard without
// RequireWalletFeature is a programming error and fails closed.
@Injectable()
export class WalletFeatureGuard implements CanActivate {
  constructor(
    private readonly features: WalletFeatures,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): true {
    const features = this.reflector
      .getAll<(WalletFeature[] | undefined)[]>(WALLET_FEATURE, [context.getClass(), context.getHandler()])
      .flatMap((named) => named ?? []);
    if (features.length === 0) {
      throw new Error('WalletFeatureGuard needs RequireWalletFeature on the route or its controller');
    }
    for (const feature of features) {
      this.features.assertEnabled(feature);
    }
    return true;
  }
}
