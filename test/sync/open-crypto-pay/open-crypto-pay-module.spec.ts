import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { LNURL_LOCAL_ORIGINS_VARIABLE } from '../../../src/config/lnurl-hosts';
import { EVM_NETWORK_IDS } from '../../../src/evm/evm-networks';
import {
  BITCOIN_METHOD_ID,
  HANDOVER_MARGIN_MS,
  LIGHTNING_METHOD_ID,
  OpenCryptoPayOffer,
  evmMethod,
} from '../../../src/open-crypto-pay/open-crypto-pay';
import { LNURL_TIMEOUT_MS } from '../../../src/sync/lnurl/lnurl-client';
import { SyncMetrics } from '../../../src/sync/metrics';
import {
  OPEN_CRYPTO_PAY_JOBS,
  OPEN_CRYPTO_PAY_SYNC_LIMITS,
  OpenCryptoPayModuleDependencies,
  evmActivationChecks,
  handoverRetryMs,
  openCryptoPayModule,
  openCryptoPayOn,
} from '../../../src/sync/open-crypto-pay/open-crypto-pay-module';
import type { SyncContext } from '../../../src/sync/sync-app';
import { p2wpkh } from '../../bitcoin-fixtures';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { CALLBACK, LINK, NOW, QUOTE_EXPIRATION, ocpPayRequest } from '../../lnurl/lnurl.fixtures';
import {
  EVM_AMOUNT,
  EVM_CHAIN_ID,
  EVM_COIN,
  EVM_HASH,
  EVM_RECIPIENT,
  EVM_TOKEN,
  PAYMENT,
  PROVIDER_ADDRESS,
  TXID,
  activation,
  evmActivation,
  evmOffered,
  offer,
} from '../../open-crypto-pay/open-crypto-pay.fixtures';
import { pollUntil } from '../../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../support/fakes';

const OUTGOING = '00000000-0000-4000-8000-00000000d009';
const RAW_HEX = '02000000deadbeef';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function setup(
  answer: (sql: string) => unknown[],
  deps: OpenCryptoPayModuleDependencies = {},
  config: Partial<SyncContext['config']> = {},
  env: SyncContext['env'] = {},
) {
  const db = new RecordingDb(answer);
  // The statements of a transaction are recorded as every other one.
  Object.assign(db, { transaction: <T>(work: (tx: RecordingDb) => Promise<T>) => work(db) });
  const log = new MemoryLogger();
  const triggered: string[] = [];
  const context: SyncContext = {
    env,
    config: {
      environment: 'prd',
      databaseUrl: 'postgres://x',
      health: { host: '127.0.0.1', port: 0 },
      staleAfterMs: 120000,
      ...config,
    },
    db: db as unknown as SyncContext['db'],
    metrics: new SyncMetrics(),
    log,
    trigger: (job) => triggered.push(job),
  };
  const module = async () => openCryptoPayModule({ enabled: () => true, now: () => NOW, ...deps })(context);
  const run = async (name: string) => (await module()).jobs.find((job) => job.name === name)?.run();
  return { db, log, triggered, module, run };
}

/** The answers of the database for one transaction to hand over. */
function handoverRows(row: Record<string, unknown> = {}) {
  const due = [
    { id: OUTGOING, txid: TXID, rawHex: RAW_HEX, attempts: 1, offer: offer(), previousSentAt: null, ...row },
  ];
  return (sql: string) => (sql.includes('WITH due') ? due.splice(0, 1) : []);
}

describe('the OpenCryptoPay module of the sync service', () => {
  it('has jobs only while openCryptoPay and a network that can pay a link are on', async () => {
    const fetch = jest.fn();
    for (const evm of [true, false]) {
      for (const [openCryptoPay, spark, bitcoin, lightningNetwork, bitcoinNetwork, withoutEvm] of [
        [true, true, true, true, true, true],
        [true, true, false, true, true, true],
        [true, false, true, true, true, true],
        [true, false, false, true, true, false],
        [true, true, true, false, false, false],
        [true, true, false, false, true, false],
        [false, true, true, true, true, false],
      ]) {
        const switches = {
          walletFamilies: { spark, bitcoin, evm },
          walletFeatures: { openCryptoPay },
          walletNetworks: { Lightning: lightningNetwork, Bitcoin: bitcoinNetwork, Polygon: true },
        };
        // On `prd` an EVM network pays a link too, once its family is on.
        const on = withoutEvm || (openCryptoPay && evm);
        await withSwitchesAsync('prd', switches, async () => {
          expect(openCryptoPayOn('prd')).toBe(on);
          const { module, db, log } = setup(() => [], { enabled: undefined, fetch });
          const { jobs, start, stop } = await module();
          expect(jobs.map((job) => job.name)).toEqual(on ? Object.values(OPEN_CRYPTO_PAY_JOBS) : []);
          expect([start === undefined, stop === undefined]).toEqual([!on, !on]);
          expect([db.calls, log.entries]).toEqual([[], []]);
        });
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  // `loc` with a test profile (WALLET_LOC_PROFILE): the switches of the profile, the networks of `loc`.
  it('takes a regtest address on loc, also with the profile dev, and a mainnet address everywhere else', async () => {
    const mainnet = PROVIDER_ADDRESS;
    const regtest = p2wpkh(4, REGTEST_PARAMS);
    await withSwitchesAsync('dev', { walletFeatures: { openCryptoPay: true } }, async () => {
      expect(openCryptoPayOn('dev', 'loc')).toBe(true);
      const local = 'http://localhost:3000';
      const pair = { [LNURL_LOCAL_ORIGINS_VARIABLE]: `${local}=http://dfx-api:3000` };
      for (const [environment, switches, origin, taken] of [
        ['loc', 'dev', local, regtest],
        ['dev', undefined, 'https://dev.api.dfx.swiss', mainnet],
        ['stg', undefined, 'https://stg.api.dfx.swiss', mainnet],
        ['prd', undefined, 'https://api.dfx.swiss', mainnet],
      ] as const) {
        const offered = offer({ callback: CALLBACK.replace('https://api.dfx.swiss', origin) });
        for (const address of [mainnet, regtest]) {
          const uri = `bitcoin:${address}?amount=0.00005742`;
          const { db, run } = setup(
            (sql) =>
              sql.includes('SELECT "id", "selected_method"')
                ? [{ id: OUTGOING, methodId: BITCOIN_METHOD_ID, offer: offered }]
                : [],
            { fetch: async () => json({ expiryDate: QUOTE_EXPIRATION, blockchain: 'Bitcoin', uri }) },
            { environment, switches },
            environment === 'loc' ? pair : {},
          );
          await run(OPEN_CRYPTO_PAY_JOBS.payments);
          expect([environment, address, db.calls[db.calls.length - 1].params]).toEqual([
            environment,
            address,
            address === taken
              ? [OUTGOING, BITCOIN_METHOD_ID, JSON.stringify(activation({ address })), null]
              : [OUTGOING, BITCOIN_METHOD_ID, null, 'malformedAnswer'],
          ]);
        }
      }
    });
  });

  it('reads the pending links, activates the chosen ways and writes each result', async () => {
    const urls: string[] = [];
    const fetch = jest.fn(async (url: string) => {
      urls.push(url);
      return url.startsWith(LINK)
        ? json(ocpPayRequest())
        : json({
            expiryDate: QUOTE_EXPIRATION,
            blockchain: 'Bitcoin',
            uri: `bitcoin:${PROVIDER_ADDRESS}?amount=0.00005742`,
          });
    });
    const { db, run } = setup(
      (sql) =>
        sql.includes('SELECT "id", "link"')
          ? [{ id: PAYMENT, link: LINK }]
          : sql.includes('SELECT "id", "selected_method"')
            ? [{ id: OUTGOING, methodId: BITCOIN_METHOD_ID, offer: offer() }]
            : [],
      { fetch },
    );
    await run(OPEN_CRYPTO_PAY_JOBS.payments);
    const { batch, timeoutMs } = OPEN_CRYPTO_PAY_SYNC_LIMITS;
    // Every way but the one of a lookup is activated by the provider.
    expect(db.calls.slice(0, 4).map((call) => call.params)).toEqual([
      [timeoutMs],
      [[LIGHTNING_METHOD_ID], timeoutMs],
      [batch],
      [[LIGHTNING_METHOD_ID], batch],
    ]);
    const written = db.calls.slice(4).map((call) => call.params);
    expect(written).toHaveLength(2);
    expect(written).toContainEqual([PAYMENT, JSON.stringify(offer())]);
    expect(written).toContainEqual([OUTGOING, BITCOIN_METHOD_ID, JSON.stringify(activation()), null]);
    expect(urls).toHaveLength(2);
  });

  it('writes why a link or a way cannot be paid, and nothing while the provider takes no request', async () => {
    const answer = (sql: string) =>
      sql.includes('SELECT "id", "link"')
        ? [{ id: PAYMENT, link: LINK }]
        : sql.includes('SELECT "id", "selected_method"')
          ? [{ id: OUTGOING, methodId: BITCOIN_METHOD_ID, offer: offer() }]
          : [];
    const paid = setup(answer, { fetch: async () => json({}, 409) });
    await paid.run(OPEN_CRYPTO_PAY_JOBS.payments);
    const written = paid.db.calls.slice(4).map((call) => call.params);
    expect(written).toHaveLength(2);
    expect(written).toContainEqual([PAYMENT, 'alreadyPaid']);
    expect(written).toContainEqual([OUTGOING, BITCOIN_METHOD_ID, null, 'alreadyPaid']);

    const busy = setup(answer, { fetch: async () => json({}, 429) });
    await busy.run(OPEN_CRYPTO_PAY_JOBS.payments);
    expect(busy.db.calls).toHaveLength(4);
  });

  it('hands a transaction over once and marks it broadcast by the provider', async () => {
    const urls: string[] = [];
    const { db, log, run } = setup(handoverRows(), {
      fetch: async (url) => {
        // The hand-over is recorded before the request goes out.
        expect(db.calls[0].sql).toContain('"handover_sent_at" = now()');
        urls.push(url);
        return json({ txId: TXID });
      },
    });
    await run(OPEN_CRYPTO_PAY_JOBS.handovers);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('/v1/lnurlp/tx/');
    expect(db.calls[0].params).toEqual([OPEN_CRYPTO_PAY_SYNC_LIMITS.leaseMs]);
    const last = db.calls[db.calls.length - 1];
    expect(last.sql).toContain(`"status" = 'broadcast'`);
    expect(last.params).toEqual([OUTGOING]);
    expect(log.entries).toEqual([]);
  });

  it('keeps a transaction whose answer never came queued, and hands it over again later', async () => {
    const { db, log, run } = setup(handoverRows({ attempts: 3 }), {
      fetch: async () => Promise.reject(new TypeError('fetch failed')),
    });
    await run(OPEN_CRYPTO_PAY_JOBS.handovers);
    const last = db.calls[db.calls.length - 1];
    expect(last.sql).not.toMatch(/SET "status"/);
    expect(last.params).toEqual([OUTGOING, 'LNURL request failed: unreachable', false, null, handoverRetryMs(3), 3]);
    expect(log.entries).toMatchObject([{ level: 'warn', fields: { txid: TXID, outcome: 'unknown' } }]);
    expect(JSON.stringify(log.entries)).not.toContain(RAW_HEX);
  });

  it('keeps the hand-over of a transaction the provider answered with 429, so its coins stay reserved', async () => {
    for (const previousSentAt of [null, new Date(NOW)]) {
      const { db, log, run } = setup(handoverRows({ previousSentAt }), { fetch: async () => json({}, 429) });
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      const { sql, params } = db.calls[db.calls.length - 1];
      expect(sql).not.toMatch(/SET "status"/);
      // False: `handover_sent_at` stays the time of this hand-over.
      expect([params[0], params[2]]).toEqual([OUTGOING, false]);
      expect(log.entries).toMatchObject([{ level: 'warn', fields: { outcome: 'unknown' } }]);
    }
  });

  it('ends every hand-over that began before it fails, and leaves no failure unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      const row = { id: OUTGOING, txid: TXID, rawHex: RAW_HEX, attempts: 1, offer: offer(), previousSentAt: null };
      const steps: string[] = [];
      let answer: (response: Response) => void = () => undefined;
      const slow = new Promise<Response>((resolve) => (answer = resolve));
      const { db, log, run } = setup(() => [], {
        // The first request fails at once, the second one is answered long after everything else failed.
        fetch: async (url) => (url.includes('hex=01') ? Promise.reject(new TypeError('fetch failed')) : slow),
      });
      const due = [
        { ...row, id: 'first', rawHex: '01' },
        { ...row, id: 'second', rawHex: '02' },
      ];
      jest.spyOn(db, 'query').mockImplementation(async (sql, params = []) => {
        if (!sql.includes('WITH due')) {
          steps.push(`write ${params[0]}`);
          if (params[0] === 'first') {
            throw new Error('write failed');
          }
          return [];
        }
        const next = due.shift();
        if (next) {
          return [next] as never[];
        }
        // The write of the first one failed long before the job waits for it.
        await pollUntil(() => steps.includes('write first'));
        await new Promise((resolve) => setImmediate(resolve));
        steps.push('claim fails');
        throw new Error('connection lost');
      });
      const job = run(OPEN_CRYPTO_PAY_JOBS.handovers).finally(() => steps.push('ended'));
      const failure = expect(job).rejects.toThrow('write failed');
      await pollUntil(() => steps.includes('claim fails'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(steps).toEqual(['write first', 'claim fails']);

      answer(json({ txId: TXID }));
      await failure;
      expect(steps).toEqual(['write first', 'claim fails', 'write second', 'ended']);
      // The job runner logs the one it gets; the other one is logged here.
      expect(log.entries.filter(({ level }) => level === 'error')).toMatchObject([
        { message: 'OpenCryptoPay hand-over failed', fields: { error: new Error('connection lost') } },
      ]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });

  it('restores the hand-over before when no connection was made', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    for (const previousSentAt of [null, new Date(NOW)]) {
      const { db, run } = setup(handoverRows({ previousSentAt }), { fetch: async () => Promise.reject(refused) });
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(db.calls[db.calls.length - 1].params.slice(2, 4)).toEqual([true, previousSentAt]);
    }
  });

  it('ends a transaction the provider refused on the first hand-over, and never one refused later', async () => {
    const fetch = async () => json({ message: 'Method Bitcoin is not offered' }, 400);
    const first = setup(handoverRows(), { fetch });
    await first.run(OPEN_CRYPTO_PAY_JOBS.handovers);
    const ended = first.db.calls[first.db.calls.length - 1];
    expect(ended.sql).toContain(`"status" = 'rejected'`);
    expect(ended.params).toEqual([OUTGOING, 'Method Bitcoin is not offered', 1]);

    const later = setup(handoverRows({ attempts: 2, previousSentAt: new Date(NOW) }), { fetch });
    await later.run(OPEN_CRYPTO_PAY_JOBS.handovers);
    expect(later.db.calls[later.db.calls.length - 1].sql).not.toMatch(/SET "status"/);
  });

  // On a database: open-crypto-pay-store.db-spec.ts, with two leases whose results arrive in reverse order.
  it('writes every outcome but an acceptance only while its hand-over is the last one', async () => {
    for (const [fetch, fenced] of [
      [async () => json({ txId: TXID }), false],
      [async () => json({ message: 'Invalid transaction hex' }, 400), true],
      [async () => json({ message: 'something new' }, 400), true],
      [async () => json({}, 429), true],
    ] as const) {
      const { db, run } = setup(handoverRows({ attempts: 7 }), { fetch });
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      const { sql, params } = db.calls[db.calls.length - 1];
      expect(/AND "attempts" = \$\d/.test(sql)).toBe(fenced);
      expect(params[params.length - 1] === 7).toBe(fenced);
    }
  });

  it('takes at most one batch of transactions in a run', async () => {
    const row = { id: OUTGOING, txid: TXID, rawHex: RAW_HEX, attempts: 1, offer: offer(), previousSentAt: null };
    const fetch = jest.fn(async () => json({ txId: TXID }));
    const { run } = setup((sql) => (sql.includes('WITH due') ? [row] : []), { fetch });
    await run(OPEN_CRYPTO_PAY_JOBS.handovers);
    expect(fetch).toHaveBeenCalledTimes(OPEN_CRYPTO_PAY_SYNC_LIMITS.batch);
  });

  it('waits longer after every hand-over without a known outcome, up to a minute', () => {
    expect([1, 2, 3, 4, 5, 50].map(handoverRetryMs)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    // The lease outlives a request, so no second instance takes the transaction while its answer is awaited.
    expect(OPEN_CRYPTO_PAY_SYNC_LIMITS.leaseMs).toBeGreaterThan(LNURL_TIMEOUT_MS);
    // A request that begins just before the last moment ends before the quote does.
    expect(HANDOVER_MARGIN_MS).toBeGreaterThanOrEqual(LNURL_TIMEOUT_MS);
  });

  it('removes old payments', async () => {
    const { db, run } = setup(() => []);
    await run(OPEN_CRYPTO_PAY_JOBS.purge);
    expect(db.calls.map((call) => call.params)).toEqual([[OPEN_CRYPTO_PAY_SYNC_LIMITS.keepMs]]);
  });

  it('wakes its jobs on the notifications of wallet-api', async () => {
    const listen = new FakeListenClient();
    const { module, triggered } = setup(() => [], {
      listenClient: () => listen,
      listenOptions: { minBackoffMs: 10, maxBackoffMs: 20 },
    });
    const { start, stop } = await module();
    await start?.();
    try {
      await pollUntil(() => listen.queries.length >= 2);
      expect([...listen.queries].sort()).toEqual(['LISTEN "btc_outgoing"', 'LISTEN "open_crypto_pay"']);
      triggered.length = 0;
      listen.emit('notification', { channel: 'open_crypto_pay', payload: PAYMENT });
      listen.emit('notification', { channel: 'btc_outgoing', payload: 'Bitcoin' });
      expect(triggered).toEqual([OPEN_CRYPTO_PAY_JOBS.payments, OPEN_CRYPTO_PAY_JOBS.handovers]);
    } finally {
      await stop?.();
    }
    expect(listen.ended).toBe(true);
  });
});

describe('the EVM networks in the OpenCryptoPay module of the sync service', () => {
  const EVM_OUTGOING = '17';
  const FROM = `0x${'1f'.repeat(20)}`;
  const RAW = '0x02f8ab01';
  const ZCHF = {
    id: 'Polygon:ZCHF',
    network: 'Polygon',
    symbol: 'ZCHF',
    decimals: 18,
    contract: '0x02567e4b14b25549331fcee2b56c647a8bab16fd',
  } as const;
  const registry = [
    { ...EVM_TOKEN, send: true },
    { ...EVM_COIN, send: true },
    // Known to the registry, but not sent by the wallet.
    { ...ZCHF, send: false },
  ];
  const evmOn = {
    walletFamilies: { evm: true },
    walletFeatures: { openCryptoPay: true },
    walletNetworks: { Polygon: true },
  };
  const onPrd = <T>(work: () => Promise<T>) => withSwitchesAsync('prd', evmOn, work);
  const tokenUri = (chainId = EVM_CHAIN_ID) =>
    `ethereum:${EVM_TOKEN.contract}@${chainId}/transfer?address=${EVM_RECIPIENT}&uint256=${EVM_AMOUNT}`;
  const chosen = { id: OUTGOING, methodId: EVM_TOKEN.id, offer: offer({ methods: [evmOffered()] }) };

  it('runs where an EVM network pays a link: on prd with the family and the network on, and nowhere else', async () => {
    const onlyEvm = { spark: false, bitcoin: false, evm: true };
    const features = { openCryptoPay: true };
    await withSwitchesAsync('prd', { walletFamilies: onlyEvm, walletFeatures: features }, async () => {
      expect(openCryptoPayOn('prd')).toBe(true);
    });
    const networksOff = {
      Ethereum: false,
      BinanceSmartChain: false,
      Polygon: false,
      Arbitrum: false,
      Optimism: false,
      Base: false,
    };
    expect(Object.keys(networksOff)).toEqual([...EVM_NETWORK_IDS]);
    await withSwitchesAsync(
      'prd',
      { walletFamilies: onlyEvm, walletFeatures: features, walletNetworks: networksOff },
      async () => expect(openCryptoPayOn('prd')).toBe(false),
    );
    await withSwitchesAsync('prd', { walletFamilies: onlyEvm, walletFeatures: { openCryptoPay: false } }, async () =>
      expect(openCryptoPayOn('prd')).toBe(false),
    );
    // Simulated everywhere else: a payment signed there is invalid on every real network.
    for (const environment of ['loc', 'dev', 'stg'] as const) {
      await withSwitchesAsync(environment, { walletFamilies: onlyEvm, walletFeatures: features }, async () => {
        expect([environment, openCryptoPayOn(environment)]).toEqual([environment, false]);
      });
    }
  });

  it('checks an activation against the chain id of the environment and the contracts of the network', () => {
    const method = evmMethod(EVM_TOKEN);
    const other = { ...ZCHF, id: 'Arbitrum:ZCHF', network: 'Arbitrum', send: true } as const;
    expect(evmActivationChecks(method, [...registry, other], 'prd')).toEqual({
      chainId: 137n,
      contracts: [EVM_TOKEN.contract, ZCHF.contract],
    });
    expect(evmActivationChecks(evmMethod(EVM_COIN), registry, 'prd')).toEqual({
      chainId: 137n,
      contracts: [EVM_TOKEN.contract, ZCHF.contract],
    });
    // The registry does not know the asset anymore, does not send it, or has another contract for it now.
    expect(evmActivationChecks(method, [], 'prd')).toBeUndefined();
    expect(evmActivationChecks(evmMethod(ZCHF), registry, 'prd')).toBeUndefined();
    expect(evmActivationChecks(method, [{ ...EVM_TOKEN, send: false }], 'prd')).toBeUndefined();
    expect(evmActivationChecks(method, [{ ...EVM_TOKEN, contract: ZCHF.contract, send: true }], 'prd')).toBeUndefined();
    expect(evmActivationChecks(method, [{ ...EVM_TOKEN, contract: null, send: true }], 'prd')).toBeUndefined();
  });

  it('offers the assets of the registry the wallet sends, and activates the chosen one against the registry', async () => {
    await onPrd(async () => {
      const urls: string[] = [];
      const fetch = async (url: string) => {
        urls.push(url);
        return url.startsWith(`${LINK}`) && !url.includes('/cb/')
          ? json(ocpPayRequest())
          : json({ expiryDate: QUOTE_EXPIRATION, blockchain: 'Polygon', uri: tokenUri() });
      };
      const { db, run } = setup(
        (sql) =>
          sql.includes('FROM "wallet_asset"')
            ? registry
            : sql.includes('SELECT "id", "link"')
              ? [{ id: PAYMENT, link: LINK }]
              : sql.includes('SELECT "id", "selected_method"')
                ? [chosen]
                : [],
        { enabled: undefined, fetch },
      );
      await run(OPEN_CRYPTO_PAY_JOBS.payments);
      // The registry is read once for the run, for the EVM networks that pay a link.
      const reads = db.calls.filter(({ sql }) => sql.includes('FROM "wallet_asset"'));
      expect(reads.map(({ params }) => params)).toEqual([[[...EVM_NETWORK_IDS]]]);
      const offered = db.calls.find(({ params }) => params[0] === PAYMENT && params.length === 2);
      expect((JSON.parse(offered?.params[1] as string) as OpenCryptoPayOffer).methods).toEqual([
        expect.objectContaining({ id: LIGHTNING_METHOD_ID }),
        expect.objectContaining({ id: BITCOIN_METHOD_ID }),
        // 5.07 USDT of the link; ZCHF, which the wallet does not send, is left out.
        { ...evmOffered(), amount: '5070000', minFeeRate: 0.01 },
      ]);
      expect(db.calls.map(({ params }) => params)).toContainEqual([
        OUTGOING,
        EVM_TOKEN.id,
        JSON.stringify(evmActivation()),
        null,
      ]);
      expect(urls).toHaveLength(2);
      expect(urls.find((url) => url.includes('/cb/'))).toContain('method=Polygon&asset=USDT');
    });
  });

  it('stores why a way of an EVM network cannot be paid, and asks nothing for one the registry sends no more', async () => {
    await onPrd(async () => {
      const activated = async (uri: string, assets: unknown[]) => {
        const fetch = jest.fn(async () => json({ expiryDate: QUOTE_EXPIRATION, blockchain: 'Polygon', uri }));
        const { db, run } = setup(
          (sql) =>
            sql.includes('FROM "wallet_asset"')
              ? assets
              : sql.includes('SELECT "id", "selected_method"')
                ? [chosen]
                : [],
          { enabled: undefined, fetch },
        );
        await run(OPEN_CRYPTO_PAY_JOBS.payments);
        return { written: db.calls[db.calls.length - 1].params, requests: fetch.mock.calls.length };
      };
      const refused = (error: string, requests: number) => ({
        written: [OUTGOING, EVM_TOKEN.id, null, error],
        requests,
      });
      // The chain id of another network, another amount and the contract of a token as the recipient.
      expect(await activated(tokenUri(1), registry)).toEqual(refused('malformedAnswer', 1));
      expect(await activated(tokenUri().replace(EVM_AMOUNT, '4500001'), registry)).toEqual(
        refused('amountMismatch', 1),
      );
      expect(await activated(tokenUri().replace(EVM_RECIPIENT, ZCHF.contract), registry)).toEqual(
        refused('malformedAnswer', 1),
      );
      expect(await activated(`${tokenUri()}&gas=1`, registry)).toEqual(refused('malformedAnswer', 1));
      expect(await activated(tokenUri(), [{ ...EVM_TOKEN, send: false }])).toEqual(refused('noMethod', 0));
      expect(await activated(tokenUri(), [])).toEqual(refused('noMethod', 0));
    });
  });

  it('reads the registry only with work to do, and never while no EVM network pays a link', async () => {
    await onPrd(async () => {
      const idle = setup(() => [], { enabled: undefined });
      await idle.run(OPEN_CRYPTO_PAY_JOBS.payments);
      expect(idle.db.calls).toHaveLength(4);
    });
    const evmOff = { walletFamilies: { evm: false }, walletFeatures: { openCryptoPay: true } };
    await withSwitchesAsync('prd', evmOff, async () => {
      // The way was offered while the network paid a link: now nothing is asked for it.
      const fetch = jest.fn();
      const { db, run } = setup((sql) => (sql.includes('SELECT "id", "selected_method"') ? [chosen] : []), {
        enabled: undefined,
        fetch,
      });
      await run(OPEN_CRYPTO_PAY_JOBS.payments);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(db.calls.some(({ sql }) => sql.includes('"wallet_asset"'))).toBe(false);
      expect(db.calls.some(({ sql }) => sql.includes('"evm_outgoing_transaction"'))).toBe(false);
      expect(db.calls.map(({ params }) => params)).toContainEqual([OUTGOING, EVM_TOKEN.id, null, 'noMethod']);
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  /** The answers of the database for one transaction of an EVM network to hand over. */
  function evmHandoverRows(row: Record<string, unknown> = {}, storedAttempts?: number) {
    const due = [
      {
        id: EVM_OUTGOING,
        txid: EVM_HASH,
        rawHex: RAW,
        attempts: 1,
        offer: offer({ methods: [evmOffered()] }),
        previousSentAt: null,
        network: 'Polygon',
        from: FROM,
        nonce: '5',
        ...row,
      },
    ];
    const version = {
      id: EVM_OUTGOING,
      from: FROM,
      nonce: '5',
      version: 0,
      status: 'queued',
      height: null,
      endedHeight: null,
      sent: false,
      sends: 0,
      sendingMs: 0,
    };
    return (sql: string) => {
      if (sql.includes('WITH due')) {
        return sql.includes('"evm_outgoing_transaction"') ? due.splice(0, 1) : [];
      }
      if (sql.includes('"broadcast_at" IS NOT NULL AS "sent"')) {
        return [version];
      }
      return sql.includes('"handover_attempts" AS "attempts"') ? [{ attempts: storedAttempts ?? due.length + 1 }] : [];
    };
  }
  const changesOf = (calls: readonly { sql: string; params: readonly unknown[] }[]) =>
    calls
      .filter(({ sql }) => sql.includes('jsonb_to_recordset($1::jsonb) AS v('))
      .map(({ params }) => JSON.parse(params[0] as string) as Record<string, unknown>[]);

  it('hands a transaction of an EVM network over, never sends it itself, and lets the chain decide from then on', async () => {
    await onPrd(async () => {
      const urls: string[] = [];
      const { db, log, run } = setup(evmHandoverRows({}, 1), {
        enabled: undefined,
        fetch: async (url) => {
          // The hand-over is recorded before the request goes out.
          const taken = db.calls.find(({ sql }) => sql.includes('"evm_outgoing_transaction"'));
          expect(taken?.sql).toContain('"handover_sent_at" = now()');
          expect(taken?.params).toEqual([OPEN_CRYPTO_PAY_SYNC_LIMITS.leaseMs, [...EVM_NETWORK_IDS]]);
          urls.push(url);
          return json({ txId: EVM_HASH });
        },
      });
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain('/v1/lnurlp/tx/');
      expect(urls[0]).toContain(`method=Polygon&hex=${RAW}`);
      // The provider took it: it is broadcast, and looked for at once.
      expect(changesOf(db.calls)).toMatchObject([
        [{ id: EVM_OUTGOING, status: 'broadcast', sent: true, isChanged: true, lookMs: 0 }],
      ]);
      const last = db.calls[db.calls.length - 1];
      expect(last.sql).toContain('"handover_attempt_at" = NULL');
      expect(last.params).toEqual([EVM_OUTGOING, null]);
      expect(log.entries).toEqual([]);
    });
  });

  it('ends a transaction the provider refused before it sent anything, on the first hand-over only', async () => {
    await onPrd(async () => {
      const message = 'Failed to handle hex payment plp_1: Fee 29000000000 lower than min fee 30000000000';
      const fetch = async () => json({ message }, 400);
      const first = setup(evmHandoverRows({}, 1), { enabled: undefined, fetch });
      await first.run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(changesOf(first.db.calls)).toMatchObject([[{ id: EVM_OUTGOING, status: 'rejected', isChanged: true }]]);
      expect(first.db.calls[first.db.calls.length - 1].params).toEqual([EVM_OUTGOING, message]);
      expect(first.log.entries).toMatchObject([{ level: 'warn', fields: { network: 'Polygon', outcome: 'rejected' } }]);

      // A later hand-over took the row meanwhile: the refusal of this one frees nothing.
      const late = setup(evmHandoverRows({}, 2), { enabled: undefined, fetch });
      await late.run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(changesOf(late.db.calls)).toEqual([]);
      expect(late.db.calls[late.db.calls.length - 1].sql).toContain('"handover_attempts" AS "attempts"');

      // An earlier hand-over may have delivered it: the same text proves nothing.
      const again = setup(evmHandoverRows({ attempts: 2, previousSentAt: new Date(NOW) }), {
        enabled: undefined,
        fetch,
      });
      await again.run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(changesOf(again.db.calls)).toEqual([]);
      expect(again.db.calls[again.db.calls.length - 1].params).toEqual([
        EVM_OUTGOING,
        expect.any(String),
        false,
        new Date(NOW),
        handoverRetryMs(2),
        2,
      ]);
    });
  });

  // A timeout, a 5xx and every refusal that proves nothing: the nonce and the funds stay reserved.
  it('keeps a transaction without a known outcome queued and releases nothing', async () => {
    await onPrd(async () => {
      for (const fetch of [
        async () => Promise.reject(new TypeError('fetch failed')),
        async () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
        async () => json({ message: 'Internal server error' }, 500),
        async () => json({}, 502),
        async () => json({}, 429),
        async () => json({ message: 'No actual quote found' }, 404),
        async () => json({ message: 'Failed to handle hex payment plp_1: nonce too low' }, 400),
        async () =>
          json(
            {
              message: `Failed to handle hex payment plp_1: Transaction ${EVM_HASH} already assigned to another quote`,
            },
            400,
          ),
        async () => json({ txId: `0x${'cd'.repeat(32)}` }),
      ]) {
        const { db, log, run } = setup(evmHandoverRows({ attempts: 3 }), { enabled: undefined, fetch });
        await run(OPEN_CRYPTO_PAY_JOBS.handovers);
        expect(changesOf(db.calls)).toEqual([]);
        const { sql, params } = db.calls[db.calls.length - 1];
        expect(sql).not.toMatch(/SET "status"/);
        expect(sql).toContain(`AND "status" = 'queued' AND "handover_attempts" = $6`);
        expect(params).toEqual([EVM_OUTGOING, expect.any(String), false, null, handoverRetryMs(3), 3]);
        expect(log.entries).toMatchObject([{ level: 'warn', fields: { network: 'Polygon', outcome: 'unknown' } }]);
        // Neither the transaction, its hash nor the address of the customer is logged.
        const logged = JSON.stringify(log.entries);
        expect([RAW, EVM_HASH, FROM].some((secret) => logged.includes(secret))).toBe(false);
      }
    });
  });

  it('restores the hand-over before when no connection was made', async () => {
    await onPrd(async () => {
      const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      for (const previousSentAt of [null, new Date(NOW)]) {
        const { db, run } = setup(evmHandoverRows({ previousSentAt }), {
          enabled: undefined,
          fetch: async () => Promise.reject(refused),
        });
        await run(OPEN_CRYPTO_PAY_JOBS.handovers);
        expect(db.calls[db.calls.length - 2].params.slice(2, 4)).toEqual([true, previousSentAt]);
        // The broadcaster of the network is told: it ends a payment the provider never had when its quote runs out, and
        // sets its wake-up for that moment by this.
        const told = db.calls[db.calls.length - 1];
        expect(told.sql).toContain(`pg_notify('evm_outgoing', $1)`);
        expect(told.params).toEqual(['Polygon']);
      }
    });
  });

  it('shares the batch of a run with Bitcoin, and wakes on the payments of both', async () => {
    await onPrd(async () => {
      const bitcoinRow = {
        id: OUTGOING,
        txid: TXID,
        rawHex: RAW_HEX,
        attempts: 1,
        offer: offer(),
        previousSentAt: null,
      };
      const evmRow = { ...bitcoinRow, id: EVM_OUTGOING, txid: EVM_HASH, rawHex: RAW, network: 'Polygon', from: FROM };
      let bitcoinLeft = 4;
      const urls: string[] = [];
      const { run } = setup(
        (sql) => {
          if (!sql.includes('WITH due')) {
            return [];
          }
          if (sql.includes('"evm_outgoing_transaction"')) {
            return [{ ...evmRow, nonce: '5' }];
          }
          return bitcoinLeft-- > 0 ? [bitcoinRow] : [];
        },
        {
          enabled: undefined,
          fetch: async (url) => {
            urls.push(url);
            return json({});
          },
        },
      );
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(urls).toHaveLength(OPEN_CRYPTO_PAY_SYNC_LIMITS.batch);
      expect(urls.filter((url) => url.includes('method=Bitcoin'))).toHaveLength(4);
      expect(urls.filter((url) => url.includes('method=Polygon'))).toHaveLength(6);

      const listen = new FakeListenClient();
      const { module, triggered } = setup(() => [], {
        enabled: undefined,
        listenClient: () => listen,
        listenOptions: { minBackoffMs: 10, maxBackoffMs: 20 },
      });
      const { start, stop } = await module();
      await start?.();
      try {
        await pollUntil(() => listen.queries.length >= 3);
        expect([...listen.queries].sort()).toEqual([
          'LISTEN "btc_outgoing"',
          'LISTEN "evm_outgoing"',
          'LISTEN "open_crypto_pay"',
        ]);
        triggered.length = 0;
        listen.emit('notification', { channel: 'evm_outgoing', payload: 'Polygon' });
        expect(triggered).toEqual([OPEN_CRYPTO_PAY_JOBS.handovers]);
      } finally {
        await stop?.();
      }
    });
  });
});
