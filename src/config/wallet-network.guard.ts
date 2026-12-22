import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { WalletNetwork, WalletNetworks } from './wallet-networks';

const WALLET_NETWORK = 'walletNetwork';

// Names the networks a controller or route serves; WalletNetworkGuard refuses it while every one of them is switched
// off. A route that serves one network names one (`GET /v1/wallet/lnurl`: Lightning); a route of infrastructure that
// several networks share names all of them and stays open while any is on (the Spark session serves Spark and
// Lightning). A route that names networks of its own replaces those of its controller.
export const RequireWalletNetwork = (network: WalletNetwork, ...more: WalletNetwork[]) =>
  SetMetadata(WALLET_NETWORK, [network, ...more]);

// Refuses a route of its networks before the session, validation, and the route's own work: 403 `WalletFamilyDisabled`
// while the family of every named network is off, else 403 `WalletNetworkDisabled` while every named network is
// switched off (`WalletNetworks.assertServed`). The other constraints keep their answers. A route under this guard
// without RequireWalletNetwork is a programming error and fails closed.
@Injectable()
export class WalletNetworkGuard implements CanActivate {
  constructor(
    private readonly networks: WalletNetworks,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): true {
    const named = this.reflector.getAllAndOverride<WalletNetwork[] | undefined>(WALLET_NETWORK, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!named || named.length === 0) {
      throw new Error('WalletNetworkGuard needs RequireWalletNetwork on the route or its controller');
    }
    this.networks.assertServed(named);
    return true;
  }
}
