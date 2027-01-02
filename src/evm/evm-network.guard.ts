import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { walletError } from '../common/wallet-error';
import { WalletFamilies } from '../config/wallet-families';
import { WalletNetworks } from '../config/wallet-networks';
import { isEvmNetworkId } from './evm-networks';

/**
 * The switches of every `/v1/wallet/evm/:network/*` route, its first guard: 403 `WalletFamilyDisabled` while the family
 * `evm` is off, whatever the path names; 404 `EvmNetworkUnknown` for an id that is none of the six networks; 403
 * `WalletNetworkDisabled` while the switch of the network is off (README.md, "Wallet networks"). All of it before the
 * session check, validation and any database access.
 */
@Injectable()
export class EvmNetworkGuard implements CanActivate {
  constructor(
    private readonly families: WalletFamilies,
    private readonly networks: WalletNetworks,
  ) {}

  canActivate(context: ExecutionContext): true {
    this.families.assertEnabled('evm');
    const network = context.switchToHttp().getRequest<Request>().params.network;
    if (!isEvmNetworkId(network)) {
      throw walletError(404, 'EvmNetworkUnknown');
    }
    this.networks.assertSwitchedOn(network);
    return true;
  }
}
