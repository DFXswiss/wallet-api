import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { WalletNetworks } from '../config/wallet-networks';

function field(source: unknown, name: string): unknown {
  return source && typeof source === 'object' ? (source as Record<string, unknown>)[name] : undefined;
}

/**
 * Refuses a `/v1/wallet/wallets` request that names a Bitcoin network whose switch is off, in the query (`blockchain`
 * of the list) or in the body (`blockchain` of the create routes): 403 `WalletNetworkDisabled` (README.md, "Wallet
 * networks"), before validation, the budget and any database access. A request that names no known Bitcoin network
 * passes and gets the answer it got before (403 `WalletFamilyDisabled`, 404 `EsploraNotConfigured`, 400).
 */
@Injectable()
export class WalletsNetworkGuard implements CanActivate {
  constructor(private readonly networks: WalletNetworks) {}

  canActivate(context: ExecutionContext): true {
    const request = context.switchToHttp().getRequest<Request>();
    this.networks.assertNotSwitchedOff(field(request.query, 'blockchain'), 'bitcoin');
    this.networks.assertNotSwitchedOff(field(request.body, 'blockchain'), 'bitcoin');
    return true;
  }
}
