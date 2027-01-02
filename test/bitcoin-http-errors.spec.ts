import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { randomUUID } from 'node:crypto';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { AccountLimiter } from '../src/bitcoin/account-limiter';
import { BitcoinFamilyGuard } from '../src/bitcoin/bitcoin-family.guard';
import { BitcoinSendController } from '../src/bitcoin/bitcoin-send.controller';
import { BitcoinSendService } from '../src/bitcoin/bitcoin-send.service';
import { BitcoinController } from '../src/bitcoin/bitcoin.controller';
import { ChainService } from '../src/bitcoin/chain/chain.service';
import { PrepareCheckLimiter } from '../src/bitcoin/prepare-check-limiter';
import { PrepareLimiter } from '../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../src/bitcoin/submit-limiter';
import { MAX_PSBT_BASE64_LENGTH } from '../src/bitcoin/raw-transaction';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { emptyChainService } from './bitcoin-fixtures';
import { ACCOUNT, CHANGE, DESTINATION, FOREIGN, RECEIVE, signedHex } from './bitcoin-service.fixtures';
import { sendSetup } from './send/send.fixtures';
import { allFamiliesOn } from './wallet-families.fixtures';
import { errorBody } from './wallet-error.fixtures';
import { WalletNetworks } from '../src/config/wallet-networks';
import { allNetworksOn } from './wallet-networks.fixtures';

const VALID_TOKEN = 'valid-session-token';

const error = errorBody;

// The /v1/wallet/bitcoin routes over HTTP with the real ChainService (empty database) and BitcoinSendService
// (memory store), and the same global ValidationPipe, filter, and 1 MB JSON body limit as src/main.ts. The DTOs check only
// JSON type and presence, so the services' own checks produce the documented error codes.
describe('/v1/wallet/bitcoin/:blockchain error codes over HTTP', () => {
  let app: INestApplication;
  let baseUrl: string;
  const send = sendSetup();
  send.store.fund(100_000, 'a');
  send.store.synced(CHANGE);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BitcoinController, BitcoinSendController],
      providers: [
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: WalletNetworks, useValue: allNetworksOn(allFamiliesOn()) },
        { provide: SessionAccountService, useValue: { requireAccountId: async () => ACCOUNT } },
        { provide: ChainService, useValue: emptyChainService() },
        // The per-account account budget has its own spec (account-limit-http); here it never answers.
        { provide: AccountLimiter, useValue: { take: () => undefined } },
        { provide: BitcoinSendService, useValue: send.service },
        // The per-account prepare budget has its own spec (prepare-limit-http); here it never answers.
        PrepareCheckLimiter,
        { provide: PrepareLimiter, useValue: { take: () => undefined } },
        { provide: SubmitLimiter, useValue: { take: () => undefined } },
        SessionGuard,
        BitcoinFamilyGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    const filter = new WalletExceptionFilter();
    app.use(json({ limit: '1mb' }));
    app.use(walletParserErrorMiddleware(filter));
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(filter);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    const headers: Record<string, string> = { authorization: `Bearer ${VALID_TOKEN}` };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  const prepareBody = (overrides: Record<string, unknown> = {}) => ({
    addresses: [RECEIVE, CHANGE],
    changeAddress: CHANGE,
    destination: DESTINATION,
    amount: '40000',
    feeRateSatPerVb: 2,
    ...overrides,
  });

  describe('POST account', () => {
    it.each<[string, unknown]>([
      ['no address', { addresses: [] }],
      ['51 addresses', { addresses: new Array(51).fill(RECEIVE) }],
      ['an address of the wrong length', { addresses: ['bcrt1q'] }],
      ['an address on another network', { addresses: ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'] }],
    ])('answers 400 AddressInvalid for %s', async (_case, body) => {
      await expect(call('POST', 'BitcoinRegtest/account', body)).resolves.toEqual({
        status: 400,
        body: error(400, 'AddressInvalid'),
      });
    });

    it.each([0, 101, 1.5])('answers 400 HistoryLimitInvalid for historyLimit %s', async (historyLimit) => {
      await expect(call('POST', 'BitcoinRegtest/account', { addresses: [RECEIVE], historyLimit })).resolves.toEqual({
        status: 400,
        body: error(400, 'HistoryLimitInvalid'),
      });
    });

    // Without addresses the account answers from the registered descriptors (step 3); here there is none.
    it('answers 404 DescriptorNotRegistered without addresses and without a descriptor', async () => {
      await expect(call('POST', 'BitcoinRegtest/account', {})).resolves.toEqual({
        status: 404,
        body: error(404, 'DescriptorNotRegistered'),
      });
    });

    it.each<[string, unknown]>([
      ['addresses that are no array', { addresses: RECEIVE }],
      ['a non-string address', { addresses: [42] }],
      ['a string historyLimit', { addresses: [RECEIVE], historyLimit: '5' }],
      ['a null historyLimit', { addresses: [RECEIVE], historyLimit: null }],
      ['null addresses', { addresses: null }],
    ])('answers 400 BadRequest for %s', async (_case, body) => {
      const response = await call('POST', 'BitcoinRegtest/account', body);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ statusCode: 400, code: 'BadRequest' });
      expect(Array.isArray((response.body as { message: unknown }).message)).toBe(true);
    });
  });

  describe('GET fees', () => {
    it.each(['Litecoin', '__proto__'])('answers 404 EsploraNotConfigured for %s', async (blockchain) => {
      await expect(call('GET', `${blockchain}/fees`)).resolves.toEqual({
        status: 404,
        body: error(404, 'EsploraNotConfigured'),
      });
    });
  });

  describe('POST prepare', () => {
    it.each(['0', '01', '1.5', '-1', 'MAX', ''])('answers 400 AmountInvalid for amount "%s"', async (amount) => {
      await expect(call('POST', 'BitcoinRegtest/prepare', prepareBody({ amount }))).resolves.toEqual({
        status: 400,
        body: error(400, 'AmountInvalid'),
      });
    });

    it.each<[string, Record<string, unknown>]>([
      ['feeRate "instant"', { feeRateSatPerVb: undefined, feeRate: 'instant' }],
      ['feeRateSatPerVb 0', { feeRateSatPerVb: 0 }],
      ['feeRateSatPerVb 1001', { feeRateSatPerVb: 1001 }],
      ['feeRateSatPerVb 1.55', { feeRateSatPerVb: 1.55 }],
      ['feeRateSatPerVb 0.05', { feeRateSatPerVb: 0.05 }],
      ['both fee fields', { feeRate: 'fast' }],
      ['no fee field', { feeRateSatPerVb: undefined }],
    ])('answers 400 FeeRateChoiceInvalid for %s', async (_case, overrides) => {
      await expect(call('POST', 'BitcoinRegtest/prepare', prepareBody(overrides))).resolves.toEqual({
        status: 400,
        body: error(400, 'FeeRateChoiceInvalid'),
      });
    });

    it('answers 400 AddressInvalid for an empty address list', async () => {
      await expect(call('POST', 'BitcoinRegtest/prepare', prepareBody({ addresses: [] }))).resolves.toEqual({
        status: 400,
        body: error(400, 'AddressInvalid'),
      });
    });

    it('answers 400 DestinationInvalid for an oversized destination', async () => {
      await expect(
        call('POST', 'BitcoinRegtest/prepare', prepareBody({ destination: 'b'.repeat(200) })),
      ).resolves.toEqual({ status: 400, body: error(400, 'DestinationInvalid') });
    });

    it('answers 400 BadRequest for a numeric amount', async () => {
      const response = await call('POST', 'BitcoinRegtest/prepare', prepareBody({ amount: 40000 }));
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ statusCode: 400, code: 'BadRequest' });
    });

    // JSON null is a wrong JSON type, not an absent field: it must not fall back to the default or count as "not given".
    it.each<[string, Record<string, unknown>]>([
      ['feeRate null next to feeRateSatPerVb', { feeRate: null }],
      ['feeRateSatPerVb null next to feeRate', { feeRateSatPerVb: null, feeRate: 'fast' }],
      ['rbf null', { rbf: null }],
      ['includeUnconfirmed null', { includeUnconfirmed: null }],
      ['allowOwnDestination null', { allowOwnDestination: null }],
      ['bip32Derivation null', { bip32Derivation: null }],
      ['bip32Derivation as a string', { bip32Derivation: 'true' }],
    ])('answers 400 BadRequest for %s', async (_case, overrides) => {
      const response = await call('POST', 'BitcoinRegtest/prepare', prepareBody(overrides));
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ statusCode: 400, code: 'BadRequest' });
      expect(Array.isArray((response.body as { message: unknown }).message)).toBe(true);
    });
  });

  describe('POST submit', () => {
    it.each<[string, Record<string, unknown>]>([
      ['transactionHex null next to psbt', { transactionHex: null, psbt: 'cHNidP8=' }],
      ['psbt null next to transactionHex', { transactionHex: '00', psbt: null }],
      ['transactionHex null alone', { transactionHex: null }],
      ['psbt null alone', { psbt: null }],
    ])('answers 400 BadRequest for %s', async (_case, overrides) => {
      const response = await call('POST', 'BitcoinRegtest/submit', { prepareId: randomUUID(), ...overrides });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ statusCode: 400, code: 'BadRequest' });
      expect(Array.isArray((response.body as { message: unknown }).message)).toBe(true);
    });

    it.each(['x', 'not-a-uuid', `${randomUUID()}0`])('answers 404 PrepareNotFound for prepareId "%s"', async (id) => {
      await expect(call('POST', 'BitcoinRegtest/submit', { prepareId: id, transactionHex: '00' })).resolves.toEqual({
        status: 404,
        body: error(404, 'PrepareNotFound'),
      });
    });

    it('answers 404 PrepareNotFound without transactionHex and psbt for an unknown payment', async () => {
      await expect(call('POST', 'BitcoinRegtest/submit', { prepareId: randomUUID() })).resolves.toEqual({
        status: 404,
        body: error(404, 'PrepareNotFound'),
      });
    });

    it('answers 400 SubmitPayloadInvalid with both transactionHex and psbt', async () => {
      await expect(
        call('POST', 'BitcoinRegtest/submit', { prepareId: randomUUID(), transactionHex: '00', psbt: 'AA==' }),
      ).resolves.toEqual({ status: 400, body: error(400, 'SubmitPayloadInvalid') });
    });

    it('answers 400 TransactionInvalid for a transactionHex that is not hex', async () => {
      await expect(
        call('POST', 'BitcoinRegtest/submit', { prepareId: randomUUID(), transactionHex: 'zz' }),
      ).resolves.toEqual({ status: 400, body: error(400, 'TransactionInvalid') });
    });

    it('answers 400 TransactionInvalid for a PSBT over the PSBT limit in a body under 1 MB', async () => {
      const body = { prepareId: randomUUID(), psbt: 'A'.repeat(MAX_PSBT_BASE64_LENGTH + 4) };
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(1024 * 1024);
      await expect(call('POST', 'BitcoinRegtest/submit', body)).resolves.toEqual({
        status: 400,
        body: error(400, 'TransactionInvalid'),
      });
    });

    it('answers 413 PayloadTooLarge for a body over 1 MB', async () => {
      const body = { prepareId: randomUUID(), psbt: 'A'.repeat(1024 * 1024) };
      expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(1024 * 1024);
      await expect(call('POST', 'BitcoinRegtest/submit', body)).resolves.toEqual({
        status: 413,
        body: error(413, 'PayloadTooLarge'),
      });
    });

    it('prepares and queues end to end: 202 while queued, then 200 with the broadcast, and in the account view', async () => {
      const prepared = await call('POST', 'BitcoinRegtest/prepare', prepareBody());
      expect(prepared.status).toBe(201);
      const payment = prepared.body as { prepareId: string; txid: string; psbt: string; inputs: { address: string }[] };
      const transactionHex = signedHex(payment);

      send.store.onQueue = () => undefined;
      await expect(
        call('POST', 'BitcoinRegtest/submit', { prepareId: payment.prepareId, transactionHex }),
      ).resolves.toEqual({
        status: 202,
        body: { txid: payment.txid, prepareId: payment.prepareId, status: 'queued', alreadySubmitted: false },
      });

      const row = send.store.rowOf(payment.prepareId);
      Object.assign(row as object, { status: 'broadcast', attempts: 1 });
      await expect(
        call('POST', 'BitcoinRegtest/submit', { prepareId: payment.prepareId, transactionHex }),
      ).resolves.toEqual({
        status: 200,
        body: { txid: payment.txid, prepareId: payment.prepareId, status: 'broadcast', alreadySubmitted: true },
      });

      // The account view reads the database (here empty); `outgoing` comes from the outbox.
      const account = await call('POST', 'BitcoinRegtest/account', { addresses: [RECEIVE] });
      expect(account.status).toBe(200);
      expect((account.body as { outgoing: unknown[] }).outgoing).toEqual([
        expect.objectContaining({ txid: payment.txid, status: 'broadcast', amount: 40_000, destination: DESTINATION }),
      ]);
    });

    it('answers 409 AccountSyncPending with Retry-After while an address is not synced', async () => {
      const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/BitcoinRegtest/prepare`, {
        method: 'POST',
        headers: { authorization: `Bearer ${VALID_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(prepareBody({ addresses: [RECEIVE, CHANGE, DESTINATION], destination: FOREIGN })),
      });
      expect(response.status).toBe(409);
      expect(response.headers.get('retry-after')).toBe('5');
      expect(await response.json()).toEqual(error(409, 'AccountSyncPending'));
    });

    it('answers check and submit of a payment 409 AccountSyncPending with Retry-After while its coin’s address is not synced', async () => {
      send.store.fund(100_000, 'b', CHANGE);
      const prepared = await call('POST', 'BitcoinRegtest/prepare', prepareBody({ addresses: [CHANGE] }));
      const payment = prepared.body as { prepareId: string; psbt: string; inputs: { address: string }[] };
      send.store.watched.delete(CHANGE);
      for (const [path, body] of [
        [`prepare/${payment.prepareId}/check`, undefined],
        ['submit', { prepareId: payment.prepareId, transactionHex: signedHex(payment) }],
      ] as const) {
        const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/BitcoinRegtest/${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${VALID_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect([response.status, response.headers.get('retry-after')]).toEqual([409, '5']);
        expect(await response.json()).toEqual(error(409, 'AccountSyncPending'));
      }
      send.store.synced(CHANGE);
    });

    it('answers other errors of prepare without Retry-After', async () => {
      const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/Litecoin/prepare`, {
        method: 'POST',
        headers: { authorization: `Bearer ${VALID_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(prepareBody()),
      });
      expect(response.status).toBe(404);
      expect(response.headers.get('retry-after')).toBeNull();
      expect(await response.json()).toEqual(error(404, 'EsploraNotConfigured'));
    });
  });
});
