import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { WalletFeature, WalletFeatures } from './wallet-features';

const WALLET_FEATURE = 'walletFeature';

// Names the feature a controller or route belongs to; WalletFeatureGuard refuses it while the feature is off.
export const RequireWalletFeature = (feature: WalletFeature) => SetMetadata(WALLET_FEATURE, feature);

// Refuses a route of a feature that is off with 403 `WalletFeatureDisabled`, before the session, validation, and the
// route's own work. A route under this guard without RequireWalletFeature is a programming error and fails closed.
@Injectable()
export class WalletFeatureGuard implements CanActivate {
  constructor(
    private readonly features: WalletFeatures,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): true {
    const feature = this.reflector.getAllAndOverride<WalletFeature | undefined>(WALLET_FEATURE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!feature) {
      throw new Error('WalletFeatureGuard needs RequireWalletFeature on the route or its controller');
    }
    this.features.assertEnabled(feature);
    return true;
  }
}
