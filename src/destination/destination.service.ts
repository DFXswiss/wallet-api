import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { BitcoinNetwork } from '../bitcoin/bitcoin-network';
import { chainNetwork } from '../bitcoin/chain/chain-networks';
import { parseEnvironment } from '../config/environment';
import { LnurlHostList } from '../config/lnurl-hosts';
import { WalletFamilies } from '../config/wallet-families';
import { WalletFeatures } from '../config/wallet-features';
import { WalletLookups } from '../config/wallet-lookups';
import { WalletNetworks, isWalletNetwork } from '../config/wallet-networks';
import { EVM_NETWORK_IDS } from '../evm/evm-networks';
import { EvmReadStore } from '../evm/evm-read.store';
import { DestinationAnswer, classifyDestination } from './destination';
import { DEFAULT_DESTINATION_BLOCKCHAIN } from './destination.dto';
import { EvmDestinationAnswer, evmDestination } from './evm-destination';

/**
 * `POST /v1/wallet/destination` (README.md, "Destination"): decodes the text it is given and reads the family switches.
 * It reaches no other service: a lookup (LNURL, Lightning address) is never carried out here
 * (docs/architecture-rule.md); while its switch is on (the feature `openCryptoPay` for an OpenCryptoPay link, the lookup
 * `lnurl` for every other), one of a listed host is answered for the sync service's lookup, otherwise refused. The
 * database is read only for a token payment of an EVM network, whose contract has to be in the asset registry.
 */
@Injectable()
export class DestinationService {
  constructor(
    private readonly families: WalletFamilies,
    private readonly config: ConfigService,
    private readonly lookups: WalletLookups,
    private readonly lnurlHosts: LnurlHostList,
    private readonly networks: WalletNetworks,
    private readonly features: WalletFeatures,
    private readonly evm: EvmReadStore,
  ) {}

  /** The answer of the route: that of the family `evm` while it is on and knows the text, else that of `classify`. */
  async check(input: string, blockchain?: string): Promise<DestinationAnswer | EvmDestinationAnswer> {
    // An unknown blockchain is refused whatever the input is.
    this.network(blockchain);
    if (this.families.isEnabled('evm')) {
      const answer = await evmDestination(input.trim(), {
        networks: EVM_NETWORK_IDS.filter((id) => this.networks.isEffective(id)),
        environment: parseEnvironment(this.config.get('ENVIRONMENT')),
        tokenOf: (network, contract) => this.evm.tokenOf(network, contract),
      });
      if (answer) {
        return answer;
      }
    }
    return this.classify(input, blockchain);
  }

  /**
   * Classifies `input` for the families `bitcoin` and `spark`. `blockchain` names the Bitcoin network the wallet pays
   * on, as in the path of the Bitcoin routes; an id they do not answer for is 404 `EsploraNotConfigured`, their code.
   */
  classify(input: string, blockchain?: string, now: number = Date.now()): DestinationAnswer {
    const network = this.network(blockchain);
    // The effective networks (README.md, "Wallet networks"): a Bitcoin address is paid only while the network of
    // `blockchain` is, a Spark address while Spark is, an invoice, LNURL-pay or Lightning address while Lightning is.
    const bitcoinNetworkOn = isWalletNetwork(network.blockchain) && this.networks.isEffective(network.blockchain);
    return classifyDestination(input, {
      families: {
        bitcoin: this.families.isEnabled('bitcoin') && bitcoinNetworkOn,
        spark: this.families.isEnabled('spark'),
      },
      networks: { spark: this.networks.isEffective('Spark'), lightning: this.networks.isEffective('Lightning') },
      lnurl: {
        switches: {
          lnurl: this.lookups.isEnabled('lnurl'),
          openCryptoPay: this.features.isEnabled('openCryptoPay'),
        },
        hosts: this.lnurlHosts,
      },
      network,
      now,
    });
  }

  private network(blockchain: string = DEFAULT_DESTINATION_BLOCKCHAIN): BitcoinNetwork {
    return chainNetwork(this.config.get<string>('ENVIRONMENT'), blockchain);
  }
}
