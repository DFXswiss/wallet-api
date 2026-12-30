import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { WalletFamilies, WalletFamily } from '../config/wallet-families';
import { WalletNetworks } from '../config/wallet-networks';

// Every Bitcoin route blockchain (Bitcoin, BitcoinMutinynet, BitcoinTestnet4, BitcoinRegtest) belongs to the bitcoin
// family.
export const BITCOIN_ROUTE_FAMILY: WalletFamily = 'bitcoin';

// The wallet family switch and the network switch for every /v1/wallet/bitcoin/:blockchain/*,
// /v1/wallet/ultra/:blockchain/* and /v1/wallet/esplora/:blockchain/* route. It is the first guard of the controller,
// so a request while the bitcoin family is off answers 403 WalletFamilyDisabled, and one for a known network whose
// switch is off 403 WalletNetworkDisabled (README.md, "Wallet networks"), before the SessionGuard (no session lookup),
// before the ValidationPipe, and before any blockchain resolution or database access. An unknown blockchain passes
// here and keeps its 404 EsploraNotConfigured; so does a network the environment does not answer (`chainNetwork`).
@Injectable()
export class BitcoinFamilyGuard implements CanActivate {
  constructor(
    private readonly families: WalletFamilies,
    private readonly networks: WalletNetworks,
  ) {}

  canActivate(context: ExecutionContext): true {
    this.families.assertEnabled(BITCOIN_ROUTE_FAMILY);
    const request = context.switchToHttp().getRequest<Request>();
    this.networks.assertNotSwitchedOff(request.params?.blockchain, BITCOIN_ROUTE_FAMILY);
    return true;
  }
}
