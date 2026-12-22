/**
 * The Spark networks, and what tells the addresses and invoices of one from those of the others. No imports, so every
 * module that reads a destination can use it.
 */
export type SparkNetwork = {
  name: 'mainnet' | 'testnet' | 'signet' | 'regtest';
  /** The bech32m prefixes of its Spark addresses. */
  addressHrps: readonly string[];
  /** The prefix of its BOLT11 invoices: `ln` and the BIP-173 prefix of its Bitcoin network. */
  invoicePrefix: string;
};

export const SPARK_NETWORKS: readonly SparkNetwork[] = Object.freeze([
  { name: 'mainnet', addressHrps: ['spark'], invoicePrefix: 'lnbc' },
  { name: 'testnet', addressHrps: ['sparkt'], invoicePrefix: 'lntb' },
  { name: 'signet', addressHrps: ['sparks'], invoicePrefix: 'lntbs' },
  { name: 'regtest', addressHrps: ['sparkrt', 'sparkl'], invoicePrefix: 'lnbcrt' },
]);

/**
 * The Spark network of this service: mainnet in every DFX environment. The endpoints read it only here, so a network
 * per environment changes this function alone (the sync service names the SDK's network in src/sync/spark/sdk-port.ts).
 */
export function sparkNetwork(): SparkNetwork {
  return SPARK_NETWORKS[0];
}
