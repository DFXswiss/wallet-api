import { CanActivate, Injectable } from '@nestjs/common';
import { WalletFamilies } from '../config/wallet-families';

/** Refuses every Spark route with 403 `WalletFamilyDisabled` while the spark family is off (every environment today). */
@Injectable()
export class SparkFamilyGuard implements CanActivate {
  constructor(private readonly families: WalletFamilies) {}

  canActivate(): true {
    this.families.assertEnabled('spark');
    return true;
  }
}
