import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { WalletFeature, WalletFeatures } from './wallet-features';

const WALLET_FEATURE = 'walletFeature';

// Names the feature a controller or route belongs to; WalletFeatureGuard refuses it while the feature is off. A route
// that needs several features names all of them (the e-mail login also needs `passwordWallet`): it is refused while any
// of them is off.
export const RequireWalletFeature = (feature: WalletFeature, ...more: WalletFeature[]) =>
  SetMetadata(WALLET_FEATURE, [feature, ...more]);

// Refuses a route of a feature that is off with 403 `WalletFeatureDisabled`, before the session, validation, and the
// route's own work. A route under this guard without RequireWalletFeature is a programming error and fails closed.
@Injectable()
export class WalletFeatureGuard implements CanActivate {
  constructor(
    private readonly features: WalletFeatures,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): true {
    const features = this.reflector.getAllAndOverride<WalletFeature[] | undefined>(WALLET_FEATURE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!features) {
      throw new Error('WalletFeatureGuard needs RequireWalletFeature on the route or its controller');
    }
    for (const feature of features) {
      this.features.assertEnabled(feature);
    }
    return true;
  }
}
