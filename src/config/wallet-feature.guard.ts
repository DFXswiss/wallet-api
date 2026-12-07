import { CanActivate, Inject, Injectable, Type, mixin } from '@nestjs/common';
import { WalletFeature, WalletFeatures } from './wallet-features';

// The switch of one wallet feature for the routes of that feature: `@UseGuards(..., WalletFeatureGuard('name'), ...)`.
// While the feature is off the route answers 403 `WalletFeatureDisabled`. Placed after the family guard of the route
// (a family that is off still answers 403 `WalletFamilyDisabled`) and before the SessionGuard, so nothing is looked
// up, validated, or read while the feature is off.
export function WalletFeatureGuard(feature: WalletFeature): Type<CanActivate> {
  @Injectable()
  class FeatureGuard implements CanActivate {
    constructor(@Inject(WalletFeatures) private readonly features: WalletFeatures) {}

    canActivate(): true {
      this.features.assertEnabled(feature);
      return true;
    }
  }
  return mixin(FeatureGuard);
}
