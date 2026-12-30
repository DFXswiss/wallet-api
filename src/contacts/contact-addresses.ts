import { Injectable } from '@nestjs/common';
import { BitcoinNetwork, bitcoinNetwork, readDestination } from '../bitcoin/bitcoin-network';
import { walletError } from '../common/wallet-error';
import { LnurlHostList } from '../config/lnurl-hosts';
import { WalletLookups } from '../config/wallet-lookups';
import { WalletNetwork, WalletNetworks, chainNetworks, isWalletNetwork } from '../config/wallet-networks';
import { isBip21 } from '../destination/bip21';
import type { DestinationAnswer } from '../destination/destination';
import { MAX_DESTINATION_INPUT_LENGTH } from '../destination/destination.dto';
import { readLnurlTarget } from '../lnurl/lnurl-target';
import { MAX_CONTACT_ADDRESS_LENGTH } from '../migrations/1799492160000-WalletContacts';
import { readSparkInput } from '../spark/spark-destination';
import { sparkNetwork } from '../spark/spark-network';
import type { WalletNetworkMode } from '../wallet-settings/wallet-settings.service';

/** What the destination check calls a destination that can be paid again: every kind but an invoice and an LNURL. */
export type ContactAddressKind = Exclude<DestinationAnswer['kind'], 'bolt11' | 'lnurlPay'>;
/** The wallet family that pays it, as the destination check answers it. */
export type ContactAddressFamily = DestinationAnswer['family'];

/**
 * A reusable destination the wallet pays here: its canonical form, its kind and family, and the network it is paid on.
 * The form is the one the destination check answers and the send routes store, so a stored payment names the address
 * letter by letter.
 */
export type RecognisedAddress = {
  address: string;
  kind: ContactAddressKind;
  family: ContactAddressFamily;
  network: WalletNetwork;
};

/** Why a stored address cannot be paid now: this environment does not pay it, or the account shows the other networks. */
export type UnusableReason = 'unsupported' | 'otherNetwork';

/** The networks of the mode `mainnet`; every other network a contact can have is a test network. */
const MAINNET_NETWORKS: readonly string[] = ['Bitcoin', 'Spark', 'Lightning'];

/** What each refusal of an address answers, always with its position in the request and never with its text. */
const refused = {
  unrecognized: (index: number) => walletError(400, 'ContactAddressUnrecognized', { index }),
  notReusable: (index: number) => walletError(400, 'ContactAddressNotReusable', { index }),
  unsupported: (index: number) => walletError(400, 'ContactAddressUnsupported', { index }),
};

/**
 * Which addresses the contact book takes and which of them can be paid now (README.md, "Contacts"). It reads a text with
 * the readers of the destination check (`readSparkInput`, `readLnurlTarget`, `readDestination`), so a saved address is
 * one the send field takes, and decides with the switches of the process. Pure: it reaches nothing, a Lightning address
 * is never looked up.
 */
@Injectable()
export class ContactAddresses {
  constructor(
    private readonly networks: WalletNetworks,
    private readonly lookups: WalletLookups,
    private readonly lnurlHosts: LnurlHostList,
  ) {}

  /**
   * Whether this environment pays the kind on the network: the network is effective and, for a Lightning address, the
   * lookup `lnurl` is on, without which the destination check refuses every Lightning address.
   */
  private pays(kind: ContactAddressKind, network: string): boolean {
    return (
      isWalletNetwork(network) &&
      this.networks.isEffective(network) &&
      (kind !== 'lightningAddress' || this.lookups.isEnabled('lnurl'))
    );
  }

  /** Why a stored address cannot be paid in the network mode of its account; undefined when it can. */
  unusable(kind: ContactAddressKind, network: string, mode: WalletNetworkMode): UnusableReason | undefined {
    // Another network mode does not help where the network is off, so that reason goes first.
    if (!this.pays(kind, network)) {
      return 'unsupported';
    }
    return MAINNET_NETWORKS.includes(network) === (mode === 'mainnet') ? undefined : 'otherNetwork';
  }

  /**
   * Reads the entry `index` of a request. Refuses with 400 `ContactAddressNotReusable` an invoice, an LNURL, a payment
   * link and a BIP-21 URI with parameters, with 400 `ContactAddressUnsupported` an address of a kind or network this
   * environment does not pay, and with 400 `ContactAddressUnrecognized` everything else.
   */
  read(raw: string, index: number): RecognisedAddress {
    const text = raw.trim();
    if (text.length > MAX_DESTINATION_INPUT_LENGTH) {
      throw refused.unrecognized(index);
    }
    if (isBip21(text)) {
      const [address, query] = text.slice(text.indexOf(':') + 1).split('?', 2);
      if (query) {
        throw refused.notReusable(index);
      }
      return this.bitcoinAddress(address, index);
    }
    return this.sparkAddress(text, index) ?? this.lightningAddress(text, index) ?? this.bitcoinAddress(text, index);
  }

  private sparkAddress(text: string, index: number): RecognisedAddress | undefined {
    const input = readSparkInput(text);
    if (!input) {
      return undefined;
    }
    if (input.kind === 'bolt11') {
      throw refused.notReusable(index);
    }
    if (input.network !== sparkNetwork() || !this.pays(input.kind, 'Spark')) {
      throw refused.unsupported(index);
    }
    return { address: input.destination, kind: input.kind, family: 'spark', network: 'Spark' };
  }

  private lightningAddress(text: string, index: number): RecognisedAddress | undefined {
    const read = readLnurlTarget(text);
    if (!read) {
      return undefined;
    }
    if ('refused' in read) {
      throw read.refused === 'notPay' ? refused.notReusable(index) : refused.unrecognized(index);
    }
    const { kind, address, url } = read.target;
    if (kind !== 'lightningAddress' || address === undefined) {
      throw refused.notReusable(index);
    }
    if (address.length > MAX_CONTACT_ADDRESS_LENGTH) {
      throw refused.unrecognized(index);
    }
    // A host the wallet does not resolve (`LnurlHostList.reachable`) is refused here as in the destination check.
    if (!this.pays(kind, 'Lightning') || !this.lnurlHosts.reachable(url)) {
      throw refused.unsupported(index);
    }
    return { address, kind, family: 'spark', network: 'Lightning' };
  }

  /**
   * A Bitcoin address of the first network, in the order of the wallet networks, that it is valid on and that is
   * effective here. The test networks share their addresses, so a `tb1` address belongs to `BitcoinMutinynet`, the test
   * network of the hosted environments, wherever that is on.
   */
  private bitcoinAddress(text: string, index: number): RecognisedAddress {
    let recognised = false;
    for (const network of chainNetworks('bitcoin')) {
      const decoded = readDestination(bitcoinNetwork(network) as BitcoinNetwork, text);
      if (decoded === undefined) {
        break;
      }
      recognised = true;
      if (decoded !== 'wrongNetwork' && this.pays('bitcoinAddress', network)) {
        return { address: decoded.address, kind: 'bitcoinAddress', family: 'bitcoin', network };
      }
    }
    throw recognised ? refused.unsupported(index) : refused.unrecognized(index);
  }
}
