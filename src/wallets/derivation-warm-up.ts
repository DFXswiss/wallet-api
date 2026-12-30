import { Injectable, OnModuleInit } from '@nestjs/common';
import { type BitcoinNetwork, bitcoinNetwork } from '../bitcoin/bitcoin-network';
import { candidateAddresses, extendedKeyCandidates } from './wallet-keys';

/**
 * The public account key `m/44'/0'/0'` of the well-known test mnemonic `abandon … about`. Published, so its addresses
 * are known; it is never stored or answered.
 */
export const WARM_UP_KEY =
  'xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj';

/** Receive and change addresses of each script type in one round, as many as `POST wallets/xpub/candidates` derives. */
const ADDRESSES_PER_CHAIN = 10;

/** After three rounds the next derivation takes as long as any later one; more rounds only lengthen the start. */
const ROUNDS = 3;

/**
 * Derives the addresses of {@link WARM_UP_KEY} in every script type while the service starts, before it listens. The
 * first derivation of a process builds the curve library's table of the base point and runs code that is not compiled
 * yet, which takes longer than the derivation itself; without this the first request of a process pays for it
 * (docs/100-ms-rule.md). Pure computation: no database, no outbound call.
 */
@Injectable()
export class DerivationWarmUp implements OnModuleInit {
  onModuleInit(): void {
    const network = bitcoinNetwork('Bitcoin') as BitcoinNetwork;
    for (let round = 0; round < ROUNDS; round++) {
      candidateAddresses(extendedKeyCandidates(network, WARM_UP_KEY), ADDRESSES_PER_CHAIN);
    }
  }
}
