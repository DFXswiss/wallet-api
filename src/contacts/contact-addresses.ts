import { Injectable } from '@nestjs/common';
import { BitcoinNetwork, bitcoinNetwork, readDestination } from '../bitcoin/bitcoin-network';
import { walletError } from '../common/wallet-error';
import { LnurlHostList } from '../config/lnurl-hosts';
import type { WalletFamily } from '../config/wallet-families';
import { WalletLookups } from '../config/wallet-lookups';
import { WalletNetwork, WalletNetworks, chainNetworks, isWalletNetwork } from '../config/wallet-networks';
import { isBip21 } from '../destination/bip21';
import { MAX_DESTINATION_INPUT_LENGTH } from '../destination/destination.dto';
import { readLnurlTarget } from '../lnurl/lnurl-target';
import { CONTACT_ADDRESS_KINDS, MAX_CONTACT_ADDRESS_LENGTH } from '../migrations/1799492160000-WalletContacts';
import { readSparkInput } from '../spark/spark-destination';
import { sparkNetwork } from '../spark/spark-network';
import type { WalletNetworkMode } from '../wallet-settings/wallet-settings.service';

export type ContactAddressKind = (typeof CONTACT_ADDRESS_KINDS)[number];

/** A reusable destination the wallet pays here: its canonical form, its kind, and the network it is paid on. */
export type RecognisedAddress = { address: string; kind: ContactAddressKind; network: WalletNetwork };

/** Why a stored address cannot be paid now: this environment does not pay it, or the account shows the other networks. */
export type UnusableReason = 'unsupported' | 'otherNetwork';

const KIND_FAMILIES: Readonly<Record<ContactAddressKind, WalletFamily>> = Object.freeze({
  bitcoinAddress: 'bitcoin',
  sparkAddress: 'spark',
  lightningAddress: 'spark',
});

/** The networks of the mode `mainnet`; every other network a contact can have is a test network. */
const MAINNET_NETWORKS: readonly string[] = ['Bitcoin', 'Spark', 'Lightning'];

/** What each refusal of an address answers, always with its position in the request and never with its text. */
const refused = {
  unrecognized: (index: number) => walletError(400, 'ContactAddressUnrecognized', { index }),
  notReusable: (index: number) => walletError(400, 'ContactAddressNotReusable', { index }),
  unsupported: (index: number) => walletError(400, 'ContactAddressUnsupported', { index }),
};

/** The wallet family that pays an address of this kind. */
export function contactAddressFamily(kind: ContactAddressKind): WalletFamily {
  return KIND_FAMILIES[kind];
}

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
    if (input.network !== sparkNetwork() || !this.pays('sparkAddress', 'Spark')) {
      throw refused.unsupported(index);
    }
    return { address: input.destination, kind: 'sparkAddress', network: 'Spark' };
  }

  private lightningAddress(text: string, index: number): RecognisedAddress | undefined {
    const read = readLnurlTarget(text);
    if (!read) {
      return undefined;
    }
    if ('refused' in read) {
      throw read.refused === 'notPay' ? refused.notReusable(index) : refused.unrecognized(index);
    }
    const { address, url } = read.target;
    if (address === undefined) {
      throw refused.notReusable(index);
    }
    if (address.length > MAX_CONTACT_ADDRESS_LENGTH) {
      throw refused.unrecognized(index);
    }
    // A host the wallet does not resolve (`LnurlHostList.reachable`) is refused here as in the destination check.
    if (!this.pays('lightningAddress', 'Lightning') || !this.lnurlHosts.reachable(url)) {
      throw refused.unsupported(index);
    }
    return { address, kind: 'lightningAddress', network: 'Lightning' };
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
        return { address: decoded.address, kind: 'bitcoinAddress', network };
      }
    }
    throw recognised ? refused.unsupported(index) : refused.unrecognized(index);
  }
}
