import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { BitcoinFamilyGuard } from '../../src/bitcoin/bitcoin-family.guard';
import { BitcoinReceiptController } from '../../src/bitcoin/receipt/bitcoin-receipt.controller';
import { BitcoinReceiptService } from '../../src/bitcoin/receipt/bitcoin-receipt.service';
import { BitcoinReceiptStore, ChainReceiptRows } from '../../src/bitcoin/receipt/bitcoin-receipt.store';
import { RECEIPT_REQUESTS_PER_WINDOW, ReceiptLimiter } from '../../src/bitcoin/receipt/receipt-limiter';
import { walletError } from '../../src/common/wallet-error';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { isolatedConfig } from '../bitcoin-fixtures';
import { allFamiliesOff, allFamiliesOn } from '../wallet-families.fixtures';
import { allFeaturesOn, featuresWith } from '../wallet-features.fixtures';
import { ISSUED_AT, OUTGOING_RAW, OWN_CHANGE, OWN_RECEIVE, SAMPLE_TXID } from './receipt.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn } from '../wallet-networks.fixtures';

const VALID_TOKEN = 'valid-session-token';
const SAME_ACCOUNT_TOKEN = 'same-account-token';
/** The id of an imported seed of the account (M-03 part B). */
const IMPORT_ID = '00000000-0000-4000-8000-00000000a0b1';
const error = (statusCode: number, code: string) => ({ statusCode, code, message: code });

/** The rows of the outgoing sample, as the store reads them. */
const ROWS: ChainReceiptRows = {
  transaction: {
    rawHex: OUTGOING_RAW,
    blockHeight: 870_000,
    blockHash: 'cd'.repeat(32),
    blockTime: new Date('2026-11-30T14:05:09Z'),
    fee: 1_000,
    status: 'confirmed',
  },
  addresses: [
    { address: OWN_RECEIVE, received: 0, sent: 150_000 },
    { address: OWN_CHANGE, received: 29_000, sent: 0 },
  ],
  tipHeight: 870_005,
  prices: { stored: true, price: { price: 72_000.5, time: new Date('2026-11-30T14:00:00Z'), source: '1w' } },
};

/** What looks like a key, a seed, or a password; none may reach the receipt. */
const SECRETS = {
  seed: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  password: 'correct-horse-battery-staple',
  privateKey: 'L1aW4aubDFB7yfras2S1mN3bqg9nwySY8nkoLmJebSLD5BWv3ENZ',
  xprv: 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi',
  encryptionPassword: 'my personal encryption password',
};

async function launch(options: {
  families?: WalletFamilies;
  features?: WalletFeatures;
  store: { read: jest.Mock };
  accounts: { requireAccountId: jest.Mock };
}): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [BitcoinReceiptController],
    providers: [
      { provide: WalletFamilies, useValue: options.families ?? allFamiliesOn() },
      { provide: WalletNetworks, useValue: allNetworksOn(options.families ?? allFamiliesOn()) },
      { provide: WalletFeatures, useValue: options.features ?? allFeaturesOn() },
      { provide: SessionAccountService, useValue: options.accounts },
      { provide: ConfigService, useValue: isolatedConfig({ ENVIRONMENT: 'loc' }) },
      { provide: BitcoinReceiptStore, useValue: options.store },
      BitcoinReceiptService,
      ReceiptLimiter,
      SessionGuard,
      BitcoinFamilyGuard,
      WalletFeatureGuard,
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ bodyParser: false });
  const filter = new WalletExceptionFilter();
  app.use(json({ limit: '1mb' }));
  app.use(walletParserErrorMiddleware(filter));
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.useGlobalFilters(filter);
  await app.listen(0, '127.0.0.1');
  return app;
}

async function get(
  app: INestApplication,
  path: string,
  token: string | null = VALID_TOKEN,
  extraHeaders: Record<string, string> = {},
) {
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const headers: Record<string, string> = { ...extraHeaders };
  if (token !== null) {
    headers.authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${baseUrl}/v1/wallet/bitcoin/${path}`, { method: 'GET', headers });
  const bytes = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    disposition: response.headers.get('content-disposition'),
    cacheControl: response.headers.get('cache-control'),
    length: response.headers.get('content-length'),
    bytes,
    body: response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(bytes.toString()) : null,
  };
}

const receiptPath = (query = 'currency=chf&language=fr', blockchain = 'Bitcoin', txid = SAMPLE_TXID) =>
  `${blockchain}/transactions/${txid}/receipt?${query}`;

describe('GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt', () => {
  let app: INestApplication;
  let sessions = 0;
  // Every request with VALID_TOKEN comes from another account, so the per-account limit (tested below) never answers
  // here; SAME_ACCOUNT_TOKEN is always one account, for comparing two answers.
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => {
      if (token === SAME_ACCOUNT_TOKEN) {
        return '00000000-0000-4000-8000-00000000e0b1';
      }
      if (token !== VALID_TOKEN) {
        throw walletError(401, 'SessionInvalid');
      }
      sessions += 1;
      return `00000000-0000-4000-8000-${String(sessions).padStart(12, '0')}`;
    }),
  };
  const store = { read: jest.fn(async (): Promise<ChainReceiptRows | null> => ROWS) };

  beforeAll(async () => {
    app = await launch({ store, accounts });
  });

  beforeEach(() => {
    // The time of issue is the time of the request: fixed, so two answers can be compared byte for byte.
    jest.spyOn(Date, 'now').mockReturnValue(ISSUED_AT.getTime());
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app?.close();
  });

  it('answers the PDF as a download that no cache stores', async () => {
    const response = await get(app, receiptPath());
    expect(response).toMatchObject({
      status: 200,
      type: 'application/pdf',
      disposition: `attachment; filename="transaction-receipt-Bitcoin-${SAMPLE_TXID.slice(0, 16)}-fr.pdf"`,
      cacheControl: 'no-store',
      length: String(response.bytes.length),
    });
    expect(response.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    // Without importId: the passkey wallet.
    expect(store.read).toHaveBeenCalledWith('Bitcoin', expect.any(String), SAMPLE_TXID, 'chf', null);
  });

  it('answers in English without a language', async () => {
    const response = await get(app, receiptPath('currency=eur'));
    expect(response.disposition).toContain('-en.pdf');
    expect(store.read).toHaveBeenLastCalledWith('Bitcoin', expect.any(String), SAMPLE_TXID, 'eur', null);
  });

  it('reads the wallet of the imported seed that importId names, with a wallet reference of its own', async () => {
    const passkey = await get(app, receiptPath(), SAME_ACCOUNT_TOKEN);
    const imported = await get(app, receiptPath(`currency=chf&language=fr&importId=${IMPORT_ID}`), SAME_ACCOUNT_TOKEN);
    expect(imported.status).toBe(200);
    expect(store.read).toHaveBeenLastCalledWith('Bitcoin', expect.any(String), SAMPLE_TXID, 'chf', IMPORT_ID);
    // The same rows, another wallet: only the wallet reference differs.
    expect(imported.bytes.equals(passkey.bytes)).toBe(false);
  });

  it('reads nothing of the request but the path, currency, language, and importId: no field carries a key, seed, or password', async () => {
    const clean = await get(app, receiptPath(), SAME_ACCOUNT_TOKEN);
    const query = new URLSearchParams({ currency: 'chf', language: 'fr', ...SECRETS }).toString();
    const headers = { 'x-wallet-seed': SECRETS.seed, 'x-wallet-password': SECRETS.password };
    const loaded = await get(app, receiptPath(query), SAME_ACCOUNT_TOKEN, headers);
    expect(loaded.status).toBe(200);
    // The same account, the same rows: the very same bytes, so nothing of the extra fields is in it.
    expect(loaded.bytes.equals(clean.bytes)).toBe(true);
    for (const secret of Object.values(SECRETS)) {
      expect(loaded.bytes.toString('latin1')).not.toContain(secret);
    }
    for (const call of store.read.mock.calls) {
      expect(JSON.stringify(call)).not.toMatch(/abandon|winner|horse|xprv|L1aW4|encryption/);
    }
  });

  it.each([
    ['a WIF private key', SECRETS.privateKey],
    ['an extended private key', SECRETS.xprv],
    ['a mnemonic', encodeURIComponent(SECRETS.mnemonic)],
  ])('refuses %s in place of the transaction id with 400 TxidInvalid, before any read', async (_case, value) => {
    const response = await get(app, receiptPath('currency=chf', 'Bitcoin', value));
    expect(response).toMatchObject({ status: 400, body: error(400, 'TxidInvalid') });
    expect(JSON.stringify(response.body)).not.toContain(value.slice(0, 12));
    expect(store.read).not.toHaveBeenCalled();
  });

  it('treats 64 hex digits as a transaction id to look up, never as a key: unknown, it answers 404', async () => {
    store.read.mockResolvedValueOnce(null);
    const response = await get(app, receiptPath('currency=chf', 'Bitcoin', '1'.repeat(64)));
    expect(response).toMatchObject({ status: 404, body: error(404, 'TransactionNotFound') });
  });

  it.each([
    ['no currency', 'language=de', 'CurrencyInvalid'],
    ['an upper-case currency', 'currency=CHF', 'CurrencyInvalid'],
    ['two currencies', 'currency=chf&currency=eur', 'CurrencyInvalid'],
    ['an unknown language', 'currency=chf&language=es', 'LanguageInvalid'],
    ['two languages', 'currency=chf&language=de&language=fr', 'LanguageInvalid'],
    ['an import id that is no UUID', 'currency=chf&importId=seed-1', 'ImportIdInvalid'],
    ['an import id in upper case', `currency=chf&importId=${IMPORT_ID.toUpperCase()}`, 'ImportIdInvalid'],
    ['two import ids', `currency=chf&importId=${IMPORT_ID}&importId=${IMPORT_ID}`, 'ImportIdInvalid'],
  ])('answers 400 for %s', async (_case, query, code) => {
    await expect(get(app, receiptPath(query))).resolves.toMatchObject({ status: 400, body: error(400, code) });
    expect(store.read).not.toHaveBeenCalled();
  });

  it('answers 404 EsploraNotConfigured for an unknown blockchain', async () => {
    await expect(get(app, receiptPath('currency=chf', 'Litecoin'))).resolves.toMatchObject({
      status: 404,
      body: error(404, 'EsploraNotConfigured'),
    });
  });

  it.each([
    [null, 'SessionRequired'],
    ['not-a-session', 'SessionInvalid'],
  ])('answers 401 without a valid session (%s)', async (token, code) => {
    await expect(get(app, receiptPath(), token)).resolves.toMatchObject({ status: 401, body: error(401, code) });
    expect(store.read).not.toHaveBeenCalled();
  });
});

describe('GET .../transactions/:txid/receipt per-account limit', () => {
  let app: INestApplication;
  const accounts = { requireAccountId: jest.fn(async (token: string) => token) };
  const store = { read: jest.fn(async () => null) };

  beforeAll(async () => {
    app = await launch({ store, accounts });
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers 429 ReceiptRateLimited to an account over its budget, before any read, and serves another account', async () => {
    for (let index = 0; index < RECEIPT_REQUESTS_PER_WINDOW; index += 1) {
      // Refused requests use the budget as well.
      await expect(get(app, receiptPath('currency=xyz'), 'account-a')).resolves.toMatchObject({ status: 400 });
    }
    await expect(get(app, receiptPath(), 'account-a')).resolves.toMatchObject({
      status: 429,
      body: error(429, 'ReceiptRateLimited'),
    });
    expect(store.read).not.toHaveBeenCalled();
    await expect(get(app, receiptPath(), 'account-b')).resolves.toMatchObject({
      status: 404,
      body: error(404, 'TransactionNotFound'),
    });
  });
});

describe('GET .../transactions/:txid/receipt while switched off', () => {
  const tokens = [VALID_TOKEN, null, 'not-a-session'];

  async function refusals(families: WalletFamilies, features: WalletFeatures, code: string) {
    const accounts = { requireAccountId: jest.fn(async () => 'account') };
    const store = { read: jest.fn(async () => ROWS) };
    const app = await launch({ families, features, store, accounts });
    try {
      for (const token of tokens) {
        await expect(get(app, receiptPath('currency=bad&language=bad', 'Unknown', 'x'), token)).resolves.toMatchObject({
          status: 403,
          body: error(403, code),
        });
      }
    } finally {
      await app.close();
    }
    expect(accounts.requireAccountId).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
  }

  it('answers 403 WalletFeatureDisabled while chainReceipts is off, before the session and every check', async () => {
    await refusals(allFamiliesOn(), featuresWith({ chainReceipts: false }), 'WalletFeatureDisabled');
  });

  it('answers 403 WalletFamilyDisabled while the bitcoin family is off, whether or not the feature is on', async () => {
    await refusals(allFamiliesOff(), allFeaturesOn(), 'WalletFamilyDisabled');
    await refusals(allFamiliesOff(), featuresWith({ chainReceipts: false }), 'WalletFamilyDisabled');
  });
});
