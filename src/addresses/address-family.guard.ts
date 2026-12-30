import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { WalletFamilies, chainFamily, isWalletChainId } from '../config/wallet-families';
import { WalletNetworks, addressNetworks } from '../config/wallet-networks';

// Refuses PUT /v1/wallet/addresses for a chain whose family is off (403 WalletFamilyDisabled), then for an address none
// of whose networks is effective (403 WalletNetworkDisabled; README.md, "Wallet networks"): a `bitcoin` address by its
// own network (`bitcoinAddressNetworks`: bc1 mainnet, tb1 Mutinynet or testnet4, bcrt1 regtest; anything else names
// no network), a `spark` address while Spark or Lightning is, an `ethereum` address while any EVM network is. Nest runs
// guards before pipes, so this check comes before the global ValidationPipe validates UpsertAddressDto; it runs after
// the controller's SessionGuard. A missing or unknown chain, or a missing address, passes here and the ValidationPipe
// answers 400 as before.
@Injectable()
export class AddressFamilyGuard implements CanActivate {
  constructor(
    private readonly families: WalletFamilies,
    private readonly networks: WalletNetworks,
  ) {}

  canActivate(context: ExecutionContext): true {
    const request = context.switchToHttp().getRequest<Request>();
    const body: unknown = request.body;
    const fields = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    if (isWalletChainId(fields.chain)) {
      this.families.assertEnabled(chainFamily(fields.chain));
      // A missing or non-text address is the ValidationPipe's (400 as before); the service checks again after it.
      if (typeof fields.address === 'string') {
        this.networks.assertAnyEffective(addressNetworks(fields.chain, fields.address));
      }
    }
    return true;
  }
}
