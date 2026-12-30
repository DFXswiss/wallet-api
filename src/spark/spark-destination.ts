import { sparkAddressNetwork } from '../addresses/spark-address';
import { Bolt11Invoice, decodeBolt11 } from './bolt11';
import { SPARK_NETWORKS, SparkNetwork, sparkNetwork } from './spark-network';

/**
 * What a Spark send may go to: a mainnet Spark address or a mainnet BOLT11 invoice. Both carry everything the SDK needs
 * to pay them, so preparing the send reaches only the Spark operators and the SSP. A Lightning address, an LNURL or a
 * BIP-21 URI would make the SDK fetch data from a third-party server first, which the architecture rule leaves to the
 * sync service's own lookups (docs/architecture-rule.md); they are refused before a request is stored.
 */
export type SparkDestination = { kind: 'sparkAddress' | 'bolt11'; destination: string };

/** A Spark address or a BOLT11 invoice of any Spark network, as `readSparkInput` reads it. */
export type SparkInput =
  | { kind: 'sparkAddress'; network: SparkNetwork; destination: string }
  | { kind: 'bolt11'; network: SparkNetwork; destination: string; invoice: Bolt11Invoice };

/**
 * Reads what the user pasted or scanned (surrounding white space and a `lightning:` prefix are dropped; an invoice may
 * be all upper case, as in QR codes) as a Spark address or a BOLT11 invoice of any network. Undefined for everything
 * else. `POST /v1/wallet/spark/send` and `POST /v1/wallet/destination` both decide with it.
 */
export function readSparkInput(raw: string): SparkInput | undefined {
  const text = raw.trim().replace(/^lightning:/i, '');
  const addressNetwork = sparkAddressNetwork(text);
  if (addressNetwork) {
    return { kind: 'sparkAddress', network: addressNetwork, destination: text };
  }
  const lower = text.toLowerCase();
  // bech32 is either all lower or all upper case; mixed case is refused.
  const invoice = text === lower || text === text.toUpperCase() ? decodeBolt11(lower) : undefined;
  if (invoice) {
    const network = SPARK_NETWORKS.find((entry) => entry.invoicePrefix === invoice.prefix) as SparkNetwork;
    return { kind: 'bolt11', network, destination: lower, invoice };
  }
  return undefined;
}

/** What a send may go to, as `readSparkInput` reads it; undefined for everything else, also for another network. */
export function readSparkDestination(raw: string): SparkInput | undefined {
  const input = readSparkInput(raw);
  return input && input.network === sparkNetwork() ? input : undefined;
}

/** Classifies what the user pasted or scanned (see `readSparkInput`); undefined for everything a send may not go to. */
export function classifySparkDestination(raw: string): SparkDestination | undefined {
  const input = readSparkDestination(raw);
  return input ? { kind: input.kind, destination: input.destination } : undefined;
}

/** The kind of a stored send destination: the endpoints store an invoice in lower case, so by its prefix. */
export function sparkDestinationKind(destination: string): SparkDestination['kind'] {
  return destination.startsWith(sparkNetwork().invoicePrefix) ? 'bolt11' : 'sparkAddress';
}
