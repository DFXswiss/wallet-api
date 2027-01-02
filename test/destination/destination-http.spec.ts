import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { MAINNET_PARAMS, REGTEST_PARAMS, TESTNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { WALLET_ERROR_CATALOG, WALLET_ERROR_REASONS } from '../../src/common/wallet-error-catalog';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { createLnurlHostList } from '../../src/config/config.module';
import { LNURL_LOCAL_ORIGINS_VARIABLE, LnurlHostList } from '../../src/config/lnurl-hosts';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletLookups } from '../../src/config/wallet-lookups';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import {
  DESTINATION_LIMITER_MAX_ACCOUNTS,
  DESTINATION_REQUESTS_PER_WINDOW,
  DESTINATION_WINDOW_MS,
  DestinationLimiter,
} from '../../src/destination/destination-limiter';
import { DestinationController } from '../../src/destination/destination.controller';
import { DestinationModule } from '../../src/destination/destination.module';
import { DestinationService } from '../../src/destination/destination.service';
import { EvmReadStore } from '../../src/evm/evm-read.store';
import { isolatedConfig, p2wpkh, walletCode } from '../bitcoin-fixtures';
import { encodeLnurl } from '../lnurl/lnurl.fixtures';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { BOLT11_SPEC, BOLT11_TIMESTAMP, bolt11Invoice } from '../spark/bolt11.fixtures';
import { allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn } from '../wallet-networks.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const ADDRESS = p2wpkh(1, MAINNET_PARAMS);
const PATH = '/v1/wallet/destination';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const EVM_ADDRESS = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

async function start(
  options: {
    enabled?: boolean;
    families?: WalletFamilies;
    environment?: string;
    lnurl?: boolean;
    openCryptoPay?: boolean;
    localOrigins?: string;
  } = {},
) {
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  const config = isolatedConfig({
    ENVIRONMENT: options.environment ?? 'loc',
    ...(options.localOrigins ? { [LNURL_LOCAL_ORIGINS_VARIABLE]: options.localOrigins } : {}),
  });
  // The position `on` is a stand-in with the same method that answers `true` for `lnurl` alone; `ens` accepts only
  // `false` until its sync exists (src/config/wallet-lookups.ts).
  const lookups = options.lnurl
    ? ({ isEnabled: (lookup: string) => lookup === 'lnurl' } as unknown as WalletLookups)
    : new WalletLookups({ lnurl: false, ens: false });
  const moduleRef = await Test.createTestingModule({
    controllers: [DestinationController],
    providers: [
      { provide: WalletNetworks, useValue: allNetworksOn() },
      {
        provide: WalletFeatures,
        useValue: featuresWith({
          destinationCheck: options.enabled ?? true,
          // As `lnurl` unless the test sets it: both kinds of LNURL targets on, or both off.
          openCryptoPay: options.openCryptoPay ?? options.lnurl ?? false,
        }),
      },
      { provide: WalletFamilies, useValue: options.families ?? allFamiliesOn() },
      { provide: WalletLookups, useValue: lookups },
      { provide: LnurlHostList, inject: [ConfigService], useFactory: createLnurlHostList },
      { provide: ConfigService, useValue: config },
      { provide: SessionAccountService, useValue: accounts },
      // The registry lists one token here: USDC on Ethereum.
      {
        provide: EvmReadStore,
        useValue: {
          tokenOf: async (network: string, contract: string) =>
            network === 'Ethereum' && contract === USDC ? 'Ethereum:USDC' : null,
        },
      },
      DestinationService,
      DestinationLimiter,
      SessionGuard,
      WalletFeatureGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.useGlobalFilters(new WalletExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const post = (body: unknown, session = true) =>
    fetch(`${baseUrl}${PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(session ? { authorization: 'Bearer token' } : {}) },
      body: JSON.stringify(body),
    });
  return {
    app,
    accounts,
    post,
    service: moduleRef.get(DestinationService),
    limiter: moduleRef.get(DestinationLimiter),
  };
}

describe('POST /v1/wallet/destination', () => {
  it('is a module of the service', () => {
    expect(DestinationModule).toBeDefined();
  });

  it('answers 403 WalletFeatureDisabled while the feature is off, before the session and the body', async () => {
    const { app, accounts, post, service, limiter } = await start({ enabled: false });
    const classify = jest.spyOn(service, 'classify');
    const take = jest.spyOn(limiter, 'take');
    try {
      for (const [body, session] of [
        [{ input: ADDRESS }, true],
        [{ input: ADDRESS }, false],
        [{}, true],
      ] as const) {
        const response = await post(body, session);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({
          statusCode: 403,
          code: 'WalletFeatureDisabled',
          message: 'WalletFeatureDisabled',
        });
      }
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
      expect(take).not.toHaveBeenCalled();
      expect(classify).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('needs a session while the feature is on, and answers a Bitcoin address with 200', async () => {
    const { app, post } = await start();
    try {
      const anonymous = await post({ input: ADDRESS }, false);
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toMatchObject({ code: 'SessionRequired' });
      const response = await post({ input: ` ${ADDRESS.toUpperCase()} ` });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        kind: 'bitcoinAddress',
        family: 'bitcoin',
        normalized: ADDRESS,
        blockchain: 'Bitcoin',
      });
    } finally {
      await app.close();
    }
  });

  it('refuses an LNURL while the lookup is off and answers one of a listed host while it is on', async () => {
    const link = 'https://api.dfx.swiss/v1/lnurlp/pl_abc';
    const local = 'http://localhost:3000/v1/lnurlp/pl_abc';
    const off = await start({ environment: 'prd' });
    const on = await start({ environment: 'prd', lnurl: true });
    const loc = await start({ lnurl: true, localOrigins: 'http://localhost:3000=http://api:3000' });
    try {
      const refused = await off.post({ input: encodeLnurl(link) });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ code: 'DestinationUnsupported' });
      const answered = await on.post({ input: link });
      expect(answered.status).toBe(200);
      expect(await answered.json()).toEqual({
        kind: 'lnurlPay',
        family: 'spark',
        normalized: link,
        resolver: 'service',
        openCryptoPay: true,
      });
      // The host list is the environment's: the local origin only on loc with its variable, prd's host not on loc.
      expect((await on.post({ input: local })).status).toBe(400);
      expect(await (await loc.post({ input: local })).json()).toEqual({
        kind: 'lnurlPay',
        family: 'spark',
        normalized: local,
        resolver: 'service',
        openCryptoPay: true,
      });
      // A host that is not listed: the code of an unsupported destination, with the reason and its own sentence, which
      // the app shows (docs/spark-scan-to-pay.md, section 4), not the sentence of a kind the wallet cannot pay yet.
      const hostNotAllowed = {
        statusCode: 400,
        code: 'DestinationUnsupported',
        message: 'DestinationUnsupported',
        userMessage: WALLET_ERROR_REASONS.hostNotAllowed.userMessage,
        retryable: false,
        reason: 'hostNotAllowed',
      };
      // A public host is a third-party LNURL server on every environment (owner decision D2), resolved by the device;
      // a local name is not.
      expect(await (await loc.post({ input: link })).json()).toEqual({
        kind: 'lnurlPay',
        family: 'spark',
        normalized: link,
        resolver: 'device',
      });
      expect(await (await loc.post({ input: 'shop@merchant.local' })).json()).toEqual(hostNotAllowed);
      expect(await (await on.post({ input: encodeLnurl(local) })).json()).toEqual(hostNotAllowed);
      // While the lookup is off, every LNURL is refused for that, without the reason.
      const offAgain = await (await off.post({ input: encodeLnurl(link) })).json();
      expect(offAgain).toEqual({
        statusCode: 400,
        code: 'DestinationUnsupported',
        message: 'DestinationUnsupported',
        userMessage: WALLET_ERROR_CATALOG.DestinationUnsupported.userMessage,
        retryable: false,
      });
    } finally {
      await Promise.all([off.app.close(), on.app.close(), loc.app.close()]);
    }
  });

  it('answers an OpenCryptoPay link by openCryptoPay and a Lightning address by lnurl, each switch alone', async () => {
    const link = 'https://api.dfx.swiss/v1/lnurlp/pl_abc';
    for (const [openCryptoPay, lnurl] of [
      [true, false],
      [false, true],
    ]) {
      const { app, post } = await start({ environment: 'prd', openCryptoPay, lnurl });
      try {
        expect((await post({ input: link })).status).toBe(openCryptoPay ? 200 : 400);
        expect((await post({ input: 'alice@lightning.example' })).status).toBe(lnurl ? 200 : 400);
      } finally {
        await app.close();
      }
    }
  });

  it('answers a Spark address and an invoice while the spark family is on', async () => {
    const { app, post, service } = await start();
    try {
      const address = await post({ input: VALID_SPARK_ADDRESS });
      expect(address.status).toBe(200);
      expect(await address.json()).toEqual({ kind: 'sparkAddress', family: 'spark', normalized: VALID_SPARK_ADDRESS });
      // An invoice made far in the future, so the clock of the test run never reaches its expiry.
      const timestamp = 2 ** 34;
      const invoice = bolt11Invoice({ hrp: 'lnbc2500u', timestamp });
      const response = await post({ input: `lightning:${invoice.toUpperCase()}` });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        kind: 'bolt11',
        family: 'spark',
        normalized: invoice,
        amountSats: 250_000,
        amountSource: 'invoice',
        expiresAt: new Date((timestamp + 3600) * 1000).toISOString(),
      });
      // The clock is the service's parameter; an example of the specification expired in 2017.
      const made = bolt11Invoice({ hrp: 'lnbc2500u' });
      expect(service.classify(made, undefined, BOLT11_TIMESTAMP * 1000)).toMatchObject({ kind: 'bolt11' });
      expect(walletCode(() => service.classify(made, undefined, (BOLT11_TIMESTAMP + 3600) * 1000)).code).toBe(
        'DestinationExpired',
      );
    } finally {
      await app.close();
    }
  });

  it('answers an ERC-681 request while the evm family is on, and refuses it as before while it is off', async () => {
    const on = await start();
    const off = await start({ families: launchFamilies() });
    const input = `ethereum:${USDC}/transfer?address=${EVM_ADDRESS}&uint256=2e6`;
    try {
      const response = await on.post({ input });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        kind: 'evmAddress',
        family: 'evm',
        normalized: EVM_ADDRESS,
        networks: ['Ethereum'],
        network: 'Ethereum',
        assetId: 'Ethereum:USDC',
        amount: '2000000',
      });
      const approve = await on.post({ input: `ethereum:${USDC}/approve?address=${EVM_ADDRESS}&uint256=1` });
      expect(approve.status).toBe(400);
      expect(await approve.json()).toEqual({
        statusCode: 400,
        code: 'DestinationUnsupported',
        message: 'DestinationUnsupported',
        userMessage: WALLET_ERROR_REASONS.notAPayment.userMessage,
        retryable: false,
        reason: 'notAPayment',
      });
      const refused = await off.post({ input });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ code: 'DestinationUnrecognized' });
      // An unknown blockchain is refused first, whatever the input is.
      expect((await on.post({ input, blockchain: 'Litecoin' })).status).toBe(404);
    } finally {
      await Promise.all([on.app.close(), off.app.close()]);
    }
  });

  it('answers its four codes with 400, each with a sentence for the user', async () => {
    const { app, post } = await start();
    try {
      for (const [input, code] of [
        ['hello', 'DestinationUnrecognized'],
        ['alice@printer.local', 'DestinationUnsupported'],
        [p2wpkh(1, TESTNET_PARAMS), 'DestinationOtherNetwork'],
        [BOLT11_SPEC.coffee, 'DestinationExpired'],
      ]) {
        const response = await post({ input });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          statusCode: 400,
          code,
          message: code,
          userMessage: WALLET_ERROR_CATALOG[code].userMessage,
          retryable: false,
        });
      }
    } finally {
      await app.close();
    }
  });

  it('answers 400 DestinationUnsupported for Spark destinations in the launch configuration', async () => {
    const { app, post } = await start({ families: launchFamilies() });
    try {
      for (const input of [VALID_SPARK_ADDRESS, bolt11Invoice(), BOLT11_SPEC.coffee]) {
        const response = await post({ input });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: 'DestinationUnsupported' });
      }
      // A unified QR code falls back to its address while spark is off, and says so (never silently).
      const unified = await post({ input: `bitcoin:${ADDRESS}?amount=0.001&lightning=${bolt11Invoice()}` });
      expect(await unified.json()).toEqual({
        kind: 'bitcoinAddress',
        family: 'bitcoin',
        normalized: ADDRESS,
        blockchain: 'Bitcoin',
        amountSats: 100_000,
        amountSource: 'uri',
        fallback: { from: 'lightning', reason: 'unsupported' },
      });
    } finally {
      await app.close();
    }
  });

  it('reads a Bitcoin address for the blockchain the request names, as the Bitcoin routes do', async () => {
    const { app, post } = await start();
    try {
      const regtest = p2wpkh(1, REGTEST_PARAMS);
      const response = await post({ input: regtest, blockchain: 'BitcoinRegtest' });
      expect(await response.json()).toEqual({
        kind: 'bitcoinAddress',
        family: 'bitcoin',
        normalized: regtest,
        blockchain: 'BitcoinRegtest',
      });
      expect(await (await post({ input: ADDRESS, blockchain: 'BitcoinTestnet4' })).json()).toMatchObject({
        code: 'DestinationOtherNetwork',
      });
      const unknown = await post({ input: ADDRESS, blockchain: 'Litecoin' });
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toMatchObject({ code: 'EsploraNotConfigured' });
    } finally {
      await app.close();
    }
  });

  it('does not answer for BitcoinRegtest on prd', async () => {
    const { app, post } = await start({ environment: 'prd' });
    try {
      const response = await post({ input: p2wpkh(1, REGTEST_PARAMS), blockchain: 'BitcoinRegtest' });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'EsploraNotConfigured' });
      expect((await post({ input: ADDRESS })).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['no input', {}],
    ['an empty input', { input: '' }],
    ['a blank input', { input: ' \n ' }],
    ['an input that is no string', { input: 1 }],
    ['an input of 2049 characters', { input: 'x'.repeat(2049) }],
    ['a blockchain that is no string', { input: 'x', blockchain: 1 }],
    ['a blockchain that is too long', { input: 'x', blockchain: 'B'.repeat(65) }],
  ])('refuses %s with 400 before the budget and the service', async (_label, body) => {
    const { app, post, service, limiter } = await start();
    const classify = jest.spyOn(service, 'classify');
    const take = jest.spyOn(limiter, 'take');
    try {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(take).not.toHaveBeenCalled();
      expect(classify).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('answers 400 DestinationUnrecognized for a Lightning address whose last label is a number, never 500', async () => {
    const { app, post } = await start({ environment: 'prd', lnurl: true });
    try {
      for (const input of ['a@b.7', 'user@example.999', 'lightning:x@y.0x1', 'shop@merchant.0x10']) {
        const response = await post({ input });
        expect({ input, status: response.status }).toEqual({ input, status: 400 });
        expect(await response.json()).toMatchObject({ code: 'DestinationUnrecognized' });
      }
      // Beside an address in a BIP-21 URI it is no lookup: the URI's address is answered instead, as the fallback of an
      // unrecognised Lightning value.
      const plain = await (await post({ input: `bitcoin:${ADDRESS}` })).json();
      const beside = await post({ input: `bitcoin:${ADDRESS}?lightning=a%40b.7` });
      expect(beside.status).toBe(200);
      expect(await beside.json()).toEqual({ ...plain, fallback: { from: 'lightning', reason: 'unrecognized' } });
    } finally {
      await app.close();
    }
  });

  it('answers a listed host named with its trailing dot as the listed host, never as a third-party server', async () => {
    const { app, post } = await start({ environment: 'prd', lnurl: true });
    try {
      const link = 'https://api.dfx.swiss./v1/lnurlp/pl_abc';
      const response = await post({ input: link });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        kind: 'lnurlPay',
        family: 'spark',
        normalized: link,
        resolver: 'service',
        openCryptoPay: true,
      });
      // Another path of the listed host stays refused with its trailing dot as well: it is no third-party server.
      for (const input of [encodeLnurl('https://api.dfx.swiss./v1/auth'), 'lnurlp://api.dfx.swiss./v1/auth']) {
        expect(await (await post({ input })).json()).toMatchObject({
          code: 'DestinationUnsupported',
          reason: 'hostNotAllowed',
        });
      }
    } finally {
      await app.close();
    }
  });

  it('takes an input of 2048 characters', async () => {
    const { app, post } = await start();
    try {
      const response = await post({ input: 'x'.repeat(2048) });
      expect(await response.json()).toMatchObject({ code: 'DestinationUnrecognized' });
    } finally {
      await app.close();
    }
  });

  it('answers 429 DestinationRateLimited once the account used its budget, refusals included', async () => {
    const { app, post, limiter } = await start();
    try {
      expect([DESTINATION_REQUESTS_PER_WINDOW, DESTINATION_WINDOW_MS, DESTINATION_LIMITER_MAX_ACCOUNTS]).toEqual([
        60, 60_000, 100_000,
      ]);
      expect(limiter.limiter.limit).toBe(DESTINATION_REQUESTS_PER_WINDOW);
      for (let request = 1; request < DESTINATION_REQUESTS_PER_WINDOW; request++) {
        limiter.take(ACCOUNT);
      }
      // The last request of the budget is a refusal: it counts as well.
      expect((await post({ input: 'hello' })).status).toBe(400);
      const response = await post({ input: ADDRESS });
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({
        statusCode: 429,
        code: 'DestinationRateLimited',
        message: 'DestinationRateLimited',
        userMessage: WALLET_ERROR_CATALOG.DestinationRateLimited.userMessage,
        retryable: true,
      });
      // The budget is per account.
      expect(() => limiter.take('00000000-0000-4000-8000-0000000000d2')).not.toThrow();
    } finally {
      await app.close();
    }
  });
});
