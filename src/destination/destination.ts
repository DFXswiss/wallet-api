import type { HttpException } from '@nestjs/common';
import { BitcoinNetwork, readDestination } from '../bitcoin/bitcoin-network';
import { WalletErrors } from '../common/wallet-error';
import { LnurlHostList } from '../config/lnurl-hosts';
import { LnurlTargetSwitches, dfxTargetEnabled, openCryptoPayTarget, readLnurlTarget } from '../lnurl/lnurl-target';
import { bolt11AmountSats, bolt11ExpiresAt } from '../spark/bolt11';
import { SparkInput, readSparkInput } from '../spark/spark-destination';
import { sparkNetwork } from '../spark/spark-network';
import { isBip21, parseBip21 } from './bip21';

/**
 * What the text of a QR code, a paste or a manual entry is, for the wallet's one send field. The classifiers are those
 * of the routes that later carry the payment out, so this answer and theirs never differ: `readSparkInput` of
 * `POST /v1/wallet/spark/send`, `readDestination` of `POST /v1/wallet/bitcoin/:blockchain/prepare`.
 */
export type DestinationAnswer = {
  /**
   * `lnurlPay` (an LNURL-pay, also a DFX payment link) and `lightningAddress` are answered only while their switch is on
   * (the feature `openCryptoPay` for an OpenCryptoPay link of DFX, the lookup `lnurl` for every other) and their host is
   * reachable: a listed DFX API host or a public third-party LNURL server (owner decision D2,
   * `LnurlHostList.reachable`, docs/spark-scan-to-pay.md). `resolver` says who resolves them.
   */
  kind: 'bolt11' | 'sparkAddress' | 'bitcoinAddress' | 'lnurlPay' | 'lightningAddress';
  /**
   * For `lnurlPay` and `lightningAddress` only: `service` for a link of a listed DFX API host, which the sync service
   * resolves in a lookup (`POST /v1/wallet/lnurl/lookups`); `device` for a third-party server, whose pay request and
   * invoice the device fetches itself and hands to `POST /v1/wallet/spark/send` as a BOLT11 destination (owner decision
   * D2, reversed flow): this service fetches nothing of such a server and stores no lookup of it.
   */
  resolver?: 'service' | 'device';
  /**
   * Present on an OpenCryptoPay link: it is paid through `POST /v1/wallet/open-crypto-pay/payments`, with any of its
   * ways of paying; `family` is then the one that pays by default.
   */
  openCryptoPay?: true;
  /** The wallet family that pays it. */
  family: 'spark' | 'bitcoin';
  /** The destination as the send routes take it: the invoice in lower case, the address in its canonical form. */
  normalized: string;
  /** For a Bitcoin address: the blockchain id of the Bitcoin routes it is valid on. */
  blockchain?: string;
  /** The amount to pay, in sats; absent when neither the destination nor a BIP-21 URI around it names one. */
  amountSats?: number;
  /**
   * Where `amountSats` comes from, present exactly when it is: `invoice` for the amount a BOLT11 invoice carries (what
   * Lightning pays, whatever is sent with it), `uri` for the `amount` of a BIP-21 URI (the amount of its address, or
   * of its `lightning` destination when that names none; the client then sends it with the payment).
   */
  amountSource?: 'invoice' | 'uri';
  /**
   * The `amount` of a BIP-21 URI, in sats, when its `lightning` invoice carries another amount: the invoice's amount
   * is `amountSats`, and the URI's is answered here instead of being dropped.
   */
  uriAmountSats?: number;
  /** For an invoice: when it expires, ISO 8601. */
  expiresAt?: string;
  /** For a Lightning address: the address in lower case. */
  address?: string;
  /**
   * For the Bitcoin address of a BIP-21 URI whose `lightning` value is not paid: that the answer is a fallback to
   * on-chain, and why the Lightning value was not taken (`DestinationFallbackReason`). The client never pays it
   * silently: it shows the payment as on-chain, not Lightning, with its on-chain fee, and the user confirms that.
   */
  fallback?: { from: 'lightning'; reason: DestinationFallbackReason };
};

/**
 * Why the `lightning` value of a BIP-21 URI next to an address was not paid: an invoice that has expired
 * (`expired`) or is of another network (`otherNetwork`), an LNURL-pay or Lightning address of a host that is not
 * listed (`hostNotAllowed`), a value the wallet knows but does not pay here (`unsupported`: the spark family or the
 * switch of the target is off, LNURL-withdraw, -auth or -channel, a Spark address), and text that is none of these
 * (`unrecognized`).
 */
export type DestinationFallbackReason = 'expired' | 'otherNetwork' | 'hostNotAllowed' | 'unsupported' | 'unrecognized';

const FALLBACK_REASONS: Readonly<Record<string, DestinationFallbackReason>> = {
  DestinationExpired: 'expired',
  DestinationOtherNetwork: 'otherNetwork',
  DestinationUnrecognized: 'unrecognized',
};

/** The switches of the LNURL targets and the host list that tells a listed DFX API host from a third-party server. */
type LnurlContext = { switches: LnurlTargetSwitches; hosts: LnurlHostList };

export type DestinationContext = {
  /** The switches of the two families a destination can belong to. */
  families: { bitcoin: boolean; spark: boolean };
  /**
   * The effective networks of the spark family (README.md, "Wallet networks"): a Spark address needs `spark`, a BOLT11
   * invoice, an LNURL-pay and a Lightning address need `lightning`. A network that is off is answered like a family
   * that is off. Absent: both follow the spark family, as before the network switches.
   */
  networks?: { spark: boolean; lightning: boolean };
  /**
   * The LNURL targets: absent or with both switches off, every LNURL and Lightning address is refused as before stage 2;
   * on, an LNURL-pay or Lightning address of a reachable host whose switch is on is answered with its `resolver`.
   */
  lnurl?: LnurlContext;
  /** The Bitcoin network the wallet pays on. */
  network: BitcoinNetwork;
  /** The time an invoice's expiry is compared with, Unix milliseconds. */
  now: number;
};

// What the wallet recognises but does not pay (stage 1): an LNURL in bech32 or as a URI of its own scheme (pay,
// withdraw, channel, login), and a Lightning address. Paying one needs a lookup at a third-party server first.
const LNURL = /^lnurl1[02-9ac-hj-np-z]+$/i;
const LNURL_SCHEME = /^(?:lnurlp|lnurlw|lnurlc|keyauth):/i;
const LIGHTNING_ADDRESS = /^[a-z0-9._+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

function isLookup(text: string): boolean {
  const target = text.replace(/^lightning:/i, '');
  return LNURL.test(target) || LNURL_SCHEME.test(target) || LIGHTNING_ADDRESS.test(target);
}

/** Whether the wallet pays Spark transfers here: the spark family and the network Spark. */
function sparkOn(context: DestinationContext): boolean {
  return context.families.spark && (context.networks?.spark ?? true);
}

/** Whether the wallet pays Lightning here (invoices, LNURL-pay, Lightning addresses): the spark family and Lightning. */
function lightningOn(context: DestinationContext): boolean {
  return context.families.spark && (context.networks?.lightning ?? true);
}

/** True for a BOLT11 invoice of this service's Spark network that has not expired: one a send can still pay. */
function isPayableInvoice(input: SparkInput, now: number): boolean {
  return input.kind === 'bolt11' && input.network === sparkNetwork() && bolt11ExpiresAt(input.invoice).getTime() > now;
}

function sparkAnswer(input: SparkInput, context: DestinationContext): DestinationAnswer {
  if (!context.families.spark) {
    throw WalletErrors.destinationUnsupported();
  }
  if (input.network !== sparkNetwork()) {
    throw WalletErrors.destinationOtherNetwork();
  }
  // Spark and Lightning are switched apart, though both run on the one Spark wallet.
  if (!(input.kind === 'sparkAddress' ? sparkOn(context) : lightningOn(context))) {
    throw WalletErrors.destinationUnsupported();
  }
  if (input.kind === 'sparkAddress') {
    return { kind: 'sparkAddress', family: 'spark', normalized: input.destination };
  }
  const expiresAt = bolt11ExpiresAt(input.invoice);
  if (expiresAt.getTime() <= context.now) {
    throw WalletErrors.destinationExpired();
  }
  const amountSats = bolt11AmountSats(input.invoice);
  return {
    kind: 'bolt11',
    family: 'spark',
    normalized: input.destination,
    ...(amountSats !== null ? { amountSats, amountSource: 'invoice' as const } : {}),
    expiresAt: expiresAt.toISOString(),
  };
}

function bitcoinAnswer(text: string, amountSats: number | null, context: DestinationContext): DestinationAnswer {
  const decoded = readDestination(context.network, text);
  if (!decoded) {
    throw WalletErrors.destinationUnrecognized();
  }
  if (!context.families.bitcoin) {
    throw WalletErrors.destinationUnsupported();
  }
  if (decoded === 'wrongNetwork') {
    throw WalletErrors.destinationOtherNetwork();
  }
  return {
    kind: 'bitcoinAddress',
    family: 'bitcoin',
    normalized: decoded.address,
    blockchain: context.network.blockchain,
    ...(amountSats !== null ? { amountSats, amountSource: 'uri' as const } : {}),
  };
}

/** Whether any LNURL target is answered: the feature `openCryptoPay` or the lookup `lnurl` is on. */
function lnurlOn(lnurl: LnurlContext | undefined): boolean {
  return lnurl !== undefined && (lnurl.switches.lnurl || lnurl.switches.openCryptoPay);
}

/**
 * Whether the switch of a target is on. Only a link of a listed DFX API host can be OpenCryptoPay; the same path of a
 * third-party server, and a target of a host that is not reachable, belong to the lookup `lnurl`.
 */
function targetOn(url: URL, lnurl: LnurlContext): boolean {
  return lnurl.hosts.reachable(url)?.dfx ? dfxTargetEnabled(url, lnurl.switches) : lnurl.switches.lnurl;
}

/** Whether the target is an OpenCryptoPay link: such a path on a listed DFX API host, never on a third-party server. */
function isOpenCryptoPay(url: URL, lnurl: LnurlContext): boolean {
  return lnurl.hosts.reachable(url)?.dfx === true && openCryptoPayTarget(url);
}

/**
 * The family that pays an LNURL target: Lightning (Spark) for every one while it is on; an OpenCryptoPay link also takes
 * Bitcoin, so it is answered with `bitcoin` when only a Bitcoin network can pay it: mainnet, or regtest, which only the
 * environment `loc` has (`openCryptoPayBitcoin`). Undefined when nothing can.
 */
function lnurlFamily(url: URL, lnurl: LnurlContext, context: DestinationContext): 'spark' | 'bitcoin' | undefined {
  if (lightningOn(context)) {
    return 'spark';
  }
  const bitcoinOn = context.families.bitcoin && ['Bitcoin', 'BitcoinRegtest'].includes(context.network.blockchain);
  return bitcoinOn && isOpenCryptoPay(url, lnurl) ? 'bitcoin' : undefined;
}

/**
 * An LNURL target while one of its two switches is on: LNURL-withdraw, -auth and -channel are refused as unsupported
 * (owner decision), a broken LNURL as unrecognised, a target while no family can pay it ({@link lnurlFamily}) or its own
 * switch is off as unsupported, and a target of a host that is not reachable (neither listed nor a public name over https
 * on the default port) as unsupported with the reason `hostNotAllowed`; `resolver` `service` for a listed host, `device`
 * for a third-party one. Undefined for text in no LNURL form.
 */
function lnurlAnswer(text: string, lnurl: LnurlContext, context: DestinationContext): DestinationAnswer | undefined {
  const read = readLnurlTarget(text);
  if (!read) {
    return undefined;
  }
  if ('refused' in read) {
    throw read.refused === 'notPay' ? WalletErrors.destinationUnsupported() : WalletErrors.destinationUnrecognized();
  }
  const family = lnurlFamily(read.target.url, lnurl, context);
  if (!family || !targetOn(read.target.url, lnurl)) {
    throw WalletErrors.destinationUnsupported();
  }
  const reachable = lnurl.hosts.reachable(read.target.url);
  if (!reachable) {
    throw WalletErrors.destinationHostNotAllowed();
  }
  return {
    kind: read.target.kind,
    family,
    normalized: read.target.url.toString(),
    resolver: reachable.dfx ? 'service' : 'device',
    ...(isOpenCryptoPay(read.target.url, lnurl) ? { openCryptoPay: true as const } : {}),
    ...(read.target.address ? { address: read.target.address } : {}),
  };
}

/**
 * The `lightning` value of a BIP-21 URI next to an address, when it is an LNURL-pay or a Lightning address that can be
 * resolved (a family that pays it on, the switch of the target on, a reachable host): the answer for it (Lightning
 * first). Undefined for every other value and for one that would be refused: the URI's address is paid instead.
 */
function lookupBesideAddress(value: string, context: DestinationContext): DestinationAnswer | undefined {
  const { lnurl } = context;
  if (!lnurlOn(lnurl)) {
    return undefined;
  }
  const read = readLnurlTarget(value);
  if (
    !read ||
    'refused' in read ||
    !lnurlFamily(read.target.url, lnurl, context) ||
    !targetOn(read.target.url, lnurl) ||
    !lnurl.hosts.reachable(read.target.url)
  ) {
    return undefined;
  }
  return lnurlAnswer(value, lnurl, context);
}

/**
 * Why the `lightning` value of a BIP-21 URI next to an address is not paid: the refusal it would get on its own, by its
 * code (and the reason `hostNotAllowed`); a value that would be answered on its own but is not paid beside an address
 * (a Spark address, or anything while the spark family is off) is `unsupported`.
 */
function fallbackReason(value: string, context: DestinationContext): DestinationFallbackReason {
  try {
    plainAnswer(value, null, context);
  } catch (error) {
    // The classifiers throw only the refusals of `WalletErrors`.
    const body = (error as HttpException).getResponse() as { code: string; reason?: string };
    if (body.reason === 'hostNotAllowed') {
      return 'hostNotAllowed';
    }
    return FALLBACK_REASONS[body.code] ?? 'unsupported';
  }
  return 'unsupported';
}

/** Everything but a BIP-21 URI: a Spark address or invoice, an LNURL target, a Bitcoin address. */
function plainAnswer(text: string, amountSats: number | null, context: DestinationContext): DestinationAnswer {
  const spark = readSparkInput(text);
  if (spark) {
    return sparkAnswer(spark, context);
  }
  if (lnurlOn(context.lnurl)) {
    const answer = lnurlAnswer(text, context.lnurl, context);
    if (answer) {
      return answer;
    }
  } else if (isLookup(text)) {
    throw WalletErrors.destinationUnsupported();
  }
  return bitcoinAnswer(text, amountSats, context);
}

/**
 * The answer for the `lightning` destination of a BIP-21 URI with the URI's `amount`: a destination without an amount
 * of its own (an invoice without one, a Spark address) takes it, marked `uri`; an invoice with its own amount keeps
 * it, and a URI amount that differs is answered next to it as `uriAmountSats`.
 */
function withUriAmount(answer: DestinationAnswer, uriAmountSats: number | null): DestinationAnswer {
  if (uriAmountSats === null || answer.amountSats === uriAmountSats) {
    return answer;
  }
  return answer.amountSats === undefined
    ? { ...answer, amountSats: uriAmountSats, amountSource: 'uri' }
    : { ...answer, uriAmountSats };
}

/**
 * Classifies `input` (surrounding white space is dropped). Throws 400 `DestinationUnrecognized` for text that is none
 * of the known destinations, 400 `DestinationUnsupported` for one the wallet knows but does not offer (an LNURL, a
 * Lightning address, a destination of a family that is off, a BIP-21 URI with a `req-` parameter), 400
 * `DestinationOtherNetwork` for an invoice or address of another network, and 400 `DestinationExpired` for an invoice
 * that has expired.
 *
 * A BIP-21 URI answers its `lightning` invoice when the spark family is on and a send can still pay that invoice
 * (Lightning first), then its `lightning` LNURL-pay or Lightning address when it can be looked up
 * (`lookupBesideAddress`), otherwise its address with the URI's amount, marked as the on-chain `fallback` of the
 * `lightning` value with the reason it was not paid (owner decision of 2026-12-17: never silently); without an
 * address, what its `lightning` value is. The URI's amount goes with the Lightning answer as `withUriAmount` says.
 */
export function classifyDestination(input: string, context: DestinationContext): DestinationAnswer {
  const text = input.trim();
  if (!isBip21(text)) {
    return plainAnswer(text, null, context);
  }
  const uri = parseBip21(text);
  if (!uri) {
    throw WalletErrors.destinationUnrecognized();
  }
  if (uri.unknownRequired) {
    throw WalletErrors.destinationUnsupported();
  }
  const lightning = uri.lightning === null ? undefined : readSparkInput(uri.lightning);
  if (lightning && lightningOn(context) && isPayableInvoice(lightning, context.now)) {
    return withUriAmount(sparkAnswer(lightning, context), uri.amountSats);
  }
  if (uri.lightning !== null) {
    if (uri.address === '') {
      return withUriAmount(plainAnswer(uri.lightning, null, context), uri.amountSats);
    }
    const lookup = lookupBesideAddress(uri.lightning, context);
    if (lookup) {
      return withUriAmount(lookup, uri.amountSats);
    }
    // Never silently: the answer says that it is the on-chain fallback of a Lightning value, and why.
    const onChain = bitcoinAnswer(uri.address, uri.amountSats, context);
    return { ...onChain, fallback: { from: 'lightning', reason: fallbackReason(uri.lightning, context) } };
  }
  return bitcoinAnswer(uri.address, uri.amountSats, context);
}
