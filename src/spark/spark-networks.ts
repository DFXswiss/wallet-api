import type { WalletNetwork } from '../config/wallet-networks';
import { classifySparkDestination } from './spark-destination';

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

/** The networks the shared Spark routes serve (session, state, sign requests, payments): open while either is on. */
export const SPARK_WALLET_NETWORKS: readonly [WalletNetwork, ...WalletNetwork[]] = ['Spark', 'Lightning'];
