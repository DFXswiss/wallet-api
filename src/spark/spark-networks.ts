import { WalletNetwork, sparkMethodNetworks } from '../config/wallet-networks';
import { classifySparkDestination, sparkDestinationKind } from './spark-destination';

/**
 * The wallet network of one Spark payment (README.md, "Wallet networks"): a payment to or at a Spark address is a
 * Spark transfer, a BOLT11 invoice is a Lightning payment, though both run on the same Spark wallet. Undefined for a
 * value that is neither; its route then answers as before (validation or `SparkDestinationUnsupported`).
 */
export function sparkReceiveNetwork(method: unknown): WalletNetwork | undefined {
  if (method === 'sparkAddress') {
    return 'Spark';
  }
  return method === 'bolt11' ? 'Lightning' : undefined;
}

export function sparkSendNetwork(destination: unknown): WalletNetwork | undefined {
  if (typeof destination !== 'string') {
    return undefined;
  }
  const classified = classifySparkDestination(destination);
  if (!classified) {
    return undefined;
  }
  return classified.kind === 'sparkAddress' ? 'Spark' : 'Lightning';
}

/**
 * The network of a send request of `POST /v1/wallet/spark/send`: by its `destination`, or, without one, Lightning for a
 * send of an LNURL lookup (`lookupId`, scan to pay), which always pays the BOLT11 invoice of that lookup.
 */
export function sparkSendRequestNetwork(body: {
  destination?: unknown;
  lookupId?: unknown;
}): WalletNetwork | undefined {
  if (body.destination === undefined && body.lookupId !== undefined) {
    return 'Lightning';
  }
  return sparkSendNetwork(body.destination);
}

/**
 * The network of a stored send (`spark_send_request.destination`): the endpoints store an invoice in lower case,
 * also the invoice of an LNURL lookup, so a destination of the invoice prefix is Lightning and every other one (a Spark
 * address) is Spark (`sparkDestinationKind`). Undefined only for a value that is no text, which no stored send has.
 */
export function storedSendNetwork(destination: unknown): WalletNetwork | undefined {
  if (typeof destination !== 'string') {
    return undefined;
  }
  return sparkDestinationKind(destination) === 'bolt11' ? 'Lightning' : 'Spark';
}

/**
 * The networks a stored payment of `spark_payment` belongs to, by the method the Breez SDK reported: `lightning` is
 * Lightning; `spark` (a transfer), `token`, `deposit` and `withdraw` (on-chain in and out of the Spark wallet) are
 * Spark. A method this service does not know belongs to both, so it is answered only while both are on (fail closed).
 */
export function sparkPaymentNetworks(method: unknown): readonly WalletNetwork[] {
  return sparkMethodNetworks(method);
}

/** The networks the shared Spark routes serve (session, state, sign requests, payments): open while either is on. */
export const SPARK_WALLET_NETWORKS: readonly [WalletNetwork, ...WalletNetwork[]] = ['Spark', 'Lightning'];
