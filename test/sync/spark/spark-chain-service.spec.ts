import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  SPARK_CHAIN_BLOCKCHAIN,
  SPARK_MAX_FEE_AGE_MS,
  SparkChainService,
  SparkLookupUnavailableError,
  sparkFiatService,
  sparkLnurlClient,
} from '../../../src/sync/spark/spark-chain-service';
import { RecordingDb } from '../support/fakes';

describe('the chain, fiat and LNURL services the SDK gets', () => {
  it('answers the tip from btc_chain_tip of Bitcoin mainnet, and refuses while there is none', async () => {
    const db = new RecordingDb(() => [{ height: 900_000 }]);
    await expect(new SparkChainService(db).tipHeight()).resolves.toBe(900_000);
    expect(db.calls[0]).toEqual({ sql: expect.stringContaining('"btc_chain_tip"'), params: [SPARK_CHAIN_BLOCKCHAIN] });
    await expect(new SparkChainService(new RecordingDb()).tipHeight()).rejects.toBeInstanceOf(
      SparkLookupUnavailableError,
    );
  });

  it('maps the stored fee estimates to the SDK rates, falling back to the next longer target', async () => {
    const db = new RecordingDb(() => [{ estimates: { '1': 20.2, '6': 8, '144': 2, '1008': 0.4 }, age_ms: 1000 }]);
    await expect(new SparkChainService(db).recommendedFees()).resolves.toEqual({
      fastestFee: 21,
      halfHourFee: 8,
      hourFee: 8,
      economyFee: 2,
      minimumFee: 1,
    });
    const short = new RecordingDb(() => [{ estimates: { '2': 5 }, age_ms: 0 }]);
    await expect(new SparkChainService(short).recommendedFees()).resolves.toEqual({
      fastestFee: 5,
      halfHourFee: 5,
      hourFee: 5,
      economyFee: 5,
      minimumFee: 5,
    });
  });

  it.each([
    ['no estimates row', []],
    ['stale estimates', [{ estimates: { '1': 3 }, age_ms: SPARK_MAX_FEE_AGE_MS + 1 }]],
    ['an empty estimate', [{ estimates: {}, age_ms: 0 }]],
  ])('refuses fee rates with %s', async (_label, rows) => {
    await expect(new SparkChainService(new RecordingDb(() => rows)).recommendedFees()).rejects.toThrow(
      'fee estimate is not available to the Spark SDK',
    );
  });

  it('refuses every lookup that would need a chain API, a fiat API or an LNURL server', async () => {
    const chain = new SparkChainService(new RecordingDb());
    const refused = [
      chain.getAddressUtxos('a'),
      chain.getAddressTxos('a'),
      chain.getTransactionStatus('t'),
      chain.getTransactionHex('t'),
      chain.getOutspend('t', 0),
      chain.broadcastTransaction('00'),
      sparkFiatService.fetchFiatCurrencies(),
      sparkFiatService.fetchFiatRates(),
      sparkLnurlClient.getRequest('https://example.com'),
      sparkLnurlClient.postRequest('https://example.com'),
      sparkLnurlClient.deleteRequest('https://example.com'),
    ];
    for (const call of refused) {
      await expect(call).rejects.toBeInstanceOf(SparkLookupUnavailableError);
    }
  });

  // The fiat service may refuse because nothing asks it: in server mode SDK 0.28.3 reaches it only from these two
  // calls and its cross-chain flows (docs/spark-spike.md, section 7). Code that wires one of them needs a fiat service
  // that answers, from the sync service's own price rows.
  it('has no code that asks the SDK for fiat rates or currencies', () => {
    const sources = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? sources(path) : entry.name.endsWith('.ts') ? [path] : [];
      });
    const root = join(__dirname, '../../../src');
    const files = sources(root);
    expect(files).toContain(join(root, 'sync/spark/spark-wallets.ts'));
    const asking = files.filter((file) => /listFiat(?:Rates|Currencies)/.test(readFileSync(file, 'utf8')));
    expect(asking.map((file) => relative(root, file))).toEqual([]);
  });
});
