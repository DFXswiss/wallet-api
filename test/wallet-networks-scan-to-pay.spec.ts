import { ConfigService } from '@nestjs/config';
import { BITCOIN_NETWORKS, MAINNET_PARAMS } from '../src/bitcoin/bitcoin-network';
import { ConfirmationBeginLimiter } from '../src/bitcoin/confirmation-begin-limiter';
import { ClientKeyService } from '../src/common/client-key.service';
import { LnurlHostList } from '../src/config/lnurl-hosts';
import { WalletLookups } from '../src/config/wallet-lookups';
import { WalletNetworks, sparkMethodNetworks } from '../src/config/wallet-networks';
import { DestinationContext, classifyDestination } from '../src/destination/destination';
import { DestinationService } from '../src/destination/destination.service';
import { LnurlLookupGuard } from '../src/lnurl/lnurl-lookup.controller';
import { PortfolioService } from '../src/portfolio/portfolio.service';
import { PortfolioStore } from '../src/portfolio/portfolio.store';
import { SparkConfirmationController } from '../src/spark/spark-confirmation.controller';
import { sparkSendRequestNetwork, storedSendNetwork } from '../src/spark/spark-networks';
import { SparkService } from '../src/spark/spark.service';
import type { AuthenticatedRequest } from '../src/auth/session.guard';
import { p2wpkh, walletCode } from './bitcoin-fixtures';
import { holdingRow } from './portfolio-rows.fixtures';
import { VALID_SPARK_ADDRESS } from './spark-address.fixtures';
import { BOLT11_TIMESTAMP, bolt11Invoice } from './spark/bolt11.fixtures';
import { allFamiliesOn, launchFamilies } from './wallet-families.fixtures';
import { featuresWith } from './wallet-features.fixtures';
import { networksWith } from './wallet-networks.fixtures';

// The surfaces of scan to pay, the destination check, the Spark send confirmation and the Spark wallet's balance under
// the network switches (README.md, "Wallet networks"): Spark and Lightning are switched apart, though both run on the
// one Spark wallet; a switched-off network is answered like a family that is off; nothing else of them changes.

const NOW = (BOLT11_TIMESTAMP + 600) * 1000;
const ADDRESS = p2wpkh(1, MAINNET_PARAMS);
const INVOICE = bolt11Invoice({ hrp: 'lnbc2500u' });
const UNSUPPORTED = { status: 400, code: 'DestinationUnsupported' };
const NETWORK_OFF = { status: 403, code: 'WalletNetworkDisabled' };

function context(networks?: DestinationContext['networks']): DestinationContext {
  return { families: { bitcoin: true, spark: true }, networks, network: BITCOIN_NETWORKS.Bitcoin, now: NOW };
}

describe('the destination check by network', () => {
  it('answers as before the switches while the networks are not given or both on', () => {
    for (const networks of [undefined, { spark: true, lightning: true }]) {
      expect(classifyDestination(VALID_SPARK_ADDRESS, context(networks))).toMatchObject({ kind: 'sparkAddress' });
      expect(classifyDestination(INVOICE, context(networks))).toMatchObject({ kind: 'bolt11' });
      expect(classifyDestination(ADDRESS, context(networks))).toMatchObject({ kind: 'bitcoinAddress' });
    }
  });

  it('refuses a Spark address only while Spark is off, and an invoice only while Lightning is off', () => {
    const sparkOff = context({ spark: false, lightning: true });
    expect(walletCode(() => classifyDestination(VALID_SPARK_ADDRESS, sparkOff))).toEqual(UNSUPPORTED);
    expect(classifyDestination(INVOICE, sparkOff)).toMatchObject({ kind: 'bolt11' });
    const lightningOff = context({ spark: true, lightning: false });
    expect(walletCode(() => classifyDestination(INVOICE, lightningOff))).toEqual(UNSUPPORTED);
    expect(classifyDestination(VALID_SPARK_ADDRESS, lightningOff)).toMatchObject({ kind: 'sparkAddress' });
  });

  // A BIP-21 URI pays its invoice first; while Lightning is off it falls back to its address, never silently.
  it('falls back to the address of a mixed BIP-21 URI while Lightning is off, and says why', () => {
    const uri = `bitcoin:${ADDRESS}?amount=0.0025&lightning=${INVOICE}`;
    expect(classifyDestination(uri, context({ spark: true, lightning: true }))).toMatchObject({ kind: 'bolt11' });
    expect(classifyDestination(uri, context({ spark: true, lightning: false }))).toMatchObject({
      kind: 'bitcoinAddress',
      normalized: ADDRESS,
      fallback: { from: 'lightning', reason: 'unsupported' },
    });
    // A URI with only a Lightning value answers what that value is: refused while Lightning is off.
    expect(
      walletCode(() =>
        classifyDestination(`bitcoin:?lightning=${INVOICE}`, context({ spark: true, lightning: false })),
      ),
    ).toEqual(UNSUPPORTED);
  });

  function service(networks: WalletNetworks) {
    const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) };
    return new DestinationService(
      allFamiliesOn(),
      config as unknown as ConfigService,
      new WalletLookups({ lnurl: false, ens: false }),
      LnurlHostList.forEnvironment('loc', undefined),
      networks,
      featuresWith({ openCryptoPay: false }),
    );
  }

  it('reads the effective networks in the service: the Bitcoin network of the request, Spark and Lightning', () => {
    const mainnetOff = service(networksWith({ Bitcoin: false }));
    expect(walletCode(() => mainnetOff.classify(ADDRESS, 'Bitcoin', NOW))).toEqual(UNSUPPORTED);
    expect(mainnetOff.classify(INVOICE, 'Bitcoin', NOW)).toMatchObject({ kind: 'bolt11' });
    const regtestAddress = p2wpkh(1, BITCOIN_NETWORKS.BitcoinRegtest.params);
    expect(mainnetOff.classify(regtestAddress, 'BitcoinRegtest', NOW)).toMatchObject({ kind: 'bitcoinAddress' });
    const lightningOff = service(networksWith({ Lightning: false }));
    expect(walletCode(() => lightningOff.classify(INVOICE, 'Bitcoin', NOW))).toEqual(UNSUPPORTED);
    expect(lightningOff.classify(VALID_SPARK_ADDRESS, 'Bitcoin', NOW)).toMatchObject({ kind: 'sparkAddress' });
    expect(lightningOff.classify(ADDRESS, 'Bitcoin', NOW)).toMatchObject({ kind: 'bitcoinAddress' });
  });
});

describe('the LNURL lookups of scan to pay by network', () => {
  const guard = (networks: WalletNetworks, families = allFamiliesOn(), lnurl = true, openCryptoPay = false) =>
    new LnurlLookupGuard(families, new WalletLookups({ lnurl, ens: false }), networks, featuresWith({ openCryptoPay }));

  it('answers the family first, then the network Lightning, then the two switches', () => {
    expect(walletCode(() => guard(networksWith({ Lightning: false }), launchFamilies()).canActivate())).toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
    expect(walletCode(() => guard(networksWith({ Lightning: false })).canActivate())).toEqual(NETWORK_OFF);
    expect(walletCode(() => guard(networksWith(), allFamiliesOn(), false).canActivate())).toEqual({
      status: 403,
      code: 'LookupDisabled',
    });
    // Either switch alone opens the routes; the service then decides per target.
    expect(guard(networksWith(), allFamiliesOn(), false, true).canActivate()).toBe(true);
    // Spark transfers have nothing to do with a lookup: switching Spark off keeps it.
    expect(guard(networksWith({ Spark: false })).canActivate()).toBe(true);
  });
});

describe('Spark sends by network', () => {
  it('takes the network of a send request from its destination, or Lightning for a lookup', () => {
    expect(sparkSendRequestNetwork({ lookupId: '00000000-0000-4000-8000-000000000009' })).toBe('Lightning');
    expect(sparkSendRequestNetwork({ destination: VALID_SPARK_ADDRESS, lookupId: 'x' })).toBe('Spark');
    expect(sparkSendRequestNetwork({ destination: 'nonsense' })).toBeUndefined();
    expect(sparkSendRequestNetwork({})).toBeUndefined();
  });

  it('takes the network of a stored send from its destination: an invoice (also of a lookup) or a Spark address', () => {
    expect(storedSendNetwork(INVOICE)).toBe('Lightning');
    expect(storedSendNetwork(VALID_SPARK_ADDRESS)).toBe('Spark');
    expect(storedSendNetwork(undefined)).toBeUndefined();
  });

  function confirmation(networks: WalletNetworks, destination: string) {
    const spark = {
      send: jest.fn(async () => ({ id: 's1', destination })),
      beginConfirmation: jest.fn(async () => ({ kind: 'passkey', options: {}, challengeId: 'c', sendId: 's1' })),
    };
    const begins = { take: jest.fn() };
    const controller = new SparkConfirmationController(
      spark as unknown as SparkService,
      { keysOf: () => ({ key: 'k', networkKey: 'n' }) } as unknown as ClientKeyService,
      begins as unknown as ConfirmationBeginLimiter,
      networks,
    );
    const request = {
      walletAccountId: 'a',
      walletSessionKey: 'k',
      headers: {},
    } as unknown as AuthenticatedRequest;
    const response = { setHeader: jest.fn() } as never;
    return { begin: () => controller.begin(request, 's1', response), spark, begins };
  }

  it('confirms a send only while its network is on, before the begin budget and the ceremony', async () => {
    const off = confirmation(networksWith({ Lightning: false }), INVOICE);
    await expect(off.begin()).rejects.toMatchObject({ response: { code: 'WalletNetworkDisabled' } });
    expect(off.begins.take).not.toHaveBeenCalled();
    expect(off.spark.beginConfirmation).not.toHaveBeenCalled();
    const spark = confirmation(networksWith({ Lightning: false }), VALID_SPARK_ADDRESS);
    await expect(spark.begin()).resolves.toMatchObject({ kind: 'passkey', sendId: 's1' });
  });
});

describe('the Spark wallet in portfolio and history by network', () => {
  it('keeps the one balance of the Spark wallet while Spark or Lightning is effective', () => {
    expect(networksWith({ Spark: false }).answersAsset('Spark:BTC')).toBe(true);
    expect(networksWith({ Lightning: false }).answersAsset('Spark:BTC')).toBe(true);
    expect(networksWith({ Spark: false, Lightning: false }).answersAsset('Spark:BTC')).toBe(false);
    expect(networksWith({ Spark: false }).answersAsset('Bitcoin:BTC')).toBe(true);
    expect(networksWith({ Bitcoin: false }).answersAsset('Bitcoin:BTC')).toBe(false);
    expect(networksWith({ Spark: false, Lightning: false }).answersAsset('fiat:EUR')).toBe(true);
  });

  it('judges a payment of the Spark wallet in the history by its method', () => {
    const lightning = { chainTxIds: [], legs: [{ assetId: 'Spark:BTC' }], spark: { method: 'lightning' } };
    const transfer = { chainTxIds: [], legs: [{ assetId: 'Spark:BTC' }], spark: { method: 'spark' } };
    expect(networksWith({ Lightning: false }).answersEntry(lightning)).toBe(false);
    expect(networksWith({ Lightning: false }).answersEntry(transfer)).toBe(true);
    expect(networksWith({ Spark: false }).answersEntry(transfer)).toBe(false);
    expect(networksWith({ Spark: false }).answersEntry(lightning)).toBe(true);
    // An unknown method is answered only while both are on.
    expect(sparkMethodNetworks('somethingNew')).toEqual(['Spark', 'Lightning']);
    expect(networksWith({ Spark: false }).answersEntry({ chainTxIds: [], spark: { method: 'somethingNew' } })).toBe(
      false,
    );
  });

  it('answers the Spark wallet holding of the portfolio while either network is effective', async () => {
    const T = Date.parse('2026-12-21T12:00:00Z');
    const holdings = [
      holdingRow('Bitcoin:BTC', { balance: '1', value: 10 }),
      holdingRow('Spark:BTC', { source: 'spark', balance: '1', value: 2.5 }),
    ];
    const store = {
      quoteSyncedAt: async () => new Date(T),
      walletsKey: async () => 'k',
      account: async () => ({ walletsKey: 'k', checkedAt: new Date(T), syncedAt: new Date(T), total: 12.5 }),
      holdings: async () => holdings,
    };
    const snapshot = { ...store, snapshot: async (work: (s: unknown) => unknown) => work(store) };
    const portfolio = (networks: WalletNetworks) =>
      new PortfolioService(snapshot as unknown as PortfolioStore, featuresWith({}), allFamiliesOn(), networks);
    const sparkOff = await portfolio(networksWith({ Spark: false })).portfolio('a', 'chf', T);
    expect(sparkOff.assets.map((asset) => asset.assetId)).toEqual(['Bitcoin:BTC', 'Spark:BTC']);
    expect(sparkOff.total).toBe(12.5);
    expect(sparkOff.holdings).toEqual([expect.objectContaining({ asset: 'BTC', balance: '2', value: 12.5 })]);
    const bothOff = await portfolio(networksWith({ Spark: false, Lightning: false })).portfolio('a', 'chf', T);
    expect(bothOff.assets.map((asset) => asset.assetId)).toEqual(['Bitcoin:BTC']);
    expect(bothOff.total).toBe(10);
    // A network that is not effective is left out of the sum as well, so it equals the total.
    expect(bothOff.holdings).toEqual([expect.objectContaining({ asset: 'BTC', balance: '1', value: 10 })]);
    expect(bothOff.holdings[0].parts).toEqual(bothOff.assets);
  });
});
