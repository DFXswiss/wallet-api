import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { chainNetwork } from '../bitcoin/chain/chain-networks';
import { LnurlHostList } from '../config/lnurl-hosts';
import { WalletFamilies } from '../config/wallet-families';
import { WalletLookups } from '../config/wallet-lookups';
import { WalletNetworks, isWalletNetwork } from '../config/wallet-networks';
import { DestinationAnswer, classifyDestination } from './destination';
import { DEFAULT_DESTINATION_BLOCKCHAIN } from './destination.dto';

/**
 * `POST /v1/wallet/destination` (README.md, "Destination"): decodes the text it is given and reads the family switches.
 * It reaches nothing, not even the database: a lookup (LNURL, Lightning address) is never carried out here
 * (docs/architecture-rule.md); while the lookup `lnurl` is on, one of a listed host is answered for the sync
 * service's lookup, otherwise refused.
 */
@Injectable()
export class DestinationService {
  constructor(
    private readonly families: WalletFamilies,
    private readonly config: ConfigService,
    private readonly lookups: WalletLookups,
    private readonly lnurlHosts: LnurlHostList,
    private readonly networks: WalletNetworks,
  ) {}

  /**
   * Classifies `input`. `blockchain` names the Bitcoin network the wallet pays on, as in the path of the Bitcoin
   * routes; an id they do not answer for is 404 `EsploraNotConfigured`, their code.
   */
  classify(
    input: string,
    blockchain: string = DEFAULT_DESTINATION_BLOCKCHAIN,
    now: number = Date.now(),
  ): DestinationAnswer {
    const network = chainNetwork(this.config.get<string>('ENVIRONMENT'), blockchain);
    // The effective networks (README.md, "Wallet networks"): a Bitcoin address is paid only while the network of
    // `blockchain` is, a Spark address while Spark is, an invoice, LNURL-pay or Lightning address while Lightning is.
    const bitcoinNetworkOn = isWalletNetwork(network.blockchain) && this.networks.isEffective(network.blockchain);
    return classifyDestination(input, {
      families: {
        bitcoin: this.families.isEnabled('bitcoin') && bitcoinNetworkOn,
        spark: this.families.isEnabled('spark'),
      },
      networks: { spark: this.networks.isEffective('Spark'), lightning: this.networks.isEffective('Lightning') },
      lnurl: { enabled: this.lookups.isEnabled('lnurl'), hosts: this.lnurlHosts },
      network,
      now,
    });
  }
}
