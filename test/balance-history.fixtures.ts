import { BitcoinBalanceHistoryService } from '../src/bitcoin/bitcoin-balance-history.service';
import { OutboundRequest } from '../src/outbound/http-transport';
import { PricePoint } from '../src/prices/price-history';
import { PriceHistoryService } from '../src/prices/price-history.service';
import { ProxyService } from '../src/proxy/proxy.service';
import { isolatedConfig } from './bitcoin-fixtures';
import { REGTEST_URL } from './bitcoin-service.fixtures';
import { allFamiliesOn } from './wallet-families.fixtures';

/** A 64-hex-digit txid from a number, so long histories get distinct ids. */
export function numberedTxid(index: number): string {
  return index.toString(16).padStart(64, '0');
}

export function stats(confirmed: number, chainTxCount: number, unconfirmed = 0, mempoolTxCount = 0) {
  return {
    chain_stats: { funded_txo_sum: confirmed, spent_txo_sum: 0, tx_count: chainTxCount },
    mempool_stats: {
      funded_txo_sum: Math.max(0, unconfirmed),
      spent_txo_sum: Math.max(0, -unconfirmed),
      tx_count: mempoolTxCount,
    },
  };
}

/**
 * An Esplora transaction confirmed at `time`, spending `inputs` and paying `outputs` (address to sats). The block
 * height is fixed: the service never compares heights, it relies on Esplora's newest-first order.
 */
export function esploraTx(
  id: string,
  time: number | null,
  inputs: Record<string, number>,
  outputs: Record<string, number>,
) {
  return {
    txid: id,
    status: { confirmed: true, block_height: 100, block_time: time },
    fee: 0,
    vin: Object.entries(inputs).map(([address, value]) => ({ prevout: { scriptpubkey_address: address, value } })),
    vout: Object.entries(outputs).map(([address, value]) => ({ scriptpubkey_address: address, value })),
  };
}

/** A 64-hex-digit block hash; `blocks/tip/hash` answers TIP unless a test says otherwise. */
export function blockHash(index: number): string {
  return `b${index.toString(16).padStart(63, '0')}`;
}

export const TIP = blockHash(1);

export type BalanceSetup = {
  /** Answers per path; a string is sent as plain text (like `blocks/tip/hash`), everything else as JSON. */
  routes?: Record<string, unknown>;
  /** Answers per path in request order; the last one repeats. Takes precedence over `routes`. */
  sequences?: Record<string, unknown[]>;
  prices?: PricePoint[];
  priceService?: PriceHistoryService;
};

/**
 * A BitcoinBalanceHistoryService over a fake Esplora transport (only `routes` answer 200, everything else 404) and a
 * stubbed price history. The configuration comes only from the values below, never from process.env.
 */
export function balanceSetup(options: BalanceSetup = {}) {
  const routes: Record<string, unknown> = { 'blocks/tip/hash': TIP, ...options.routes };
  const sequences = Object.fromEntries(
    Object.entries(options.sequences ?? {}).map(([path, answers]) => [path, [...answers]]),
  );
  const paths: string[] = [];
  const transport = {
    request: jest.fn(async (request: OutboundRequest) => {
      const path = new URL(request.url).pathname.slice(1);
      paths.push(path);
      let answer: unknown;
      if (Object.hasOwn(sequences, path)) {
        const queue = sequences[path];
        answer = queue.length > 1 ? queue.shift() : queue[0];
      } else if (Object.hasOwn(routes, path)) {
        answer = routes[path];
      } else {
        return { status: 404, headers: {}, body: Buffer.from('not found') };
      }
      if (typeof answer === 'string') {
        return { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from(answer) };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(answer)),
      };
    }),
  };
  const config = isolatedConfig({
    ENVIRONMENT: 'stg',
    ESPLORA_REGTEST_URL: REGTEST_URL,
    ESPLORA_BASE_URLS: JSON.stringify({
      Bitcoin: 'https://esplora.example.com',
      BitcoinTestnet4: 'https://testnet4-esplora.example.com',
    }),
  });
  const proxy = new ProxyService(config, transport as any, allFamiliesOn());
  const prices = {
    assertConfigured: jest.fn(),
    series: jest.fn(async () => ({ points: options.prices ?? [{ time: 1, price: 50_000 }], expiresAt: 0 })),
  };
  const priceService = options.priceService ?? (prices as unknown as PriceHistoryService);
  const service = new BitcoinBalanceHistoryService(proxy, priceService);
  return { service, transport, paths, prices, routes };
}
