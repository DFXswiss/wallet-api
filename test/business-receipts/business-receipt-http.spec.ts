import { Global, INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { json } from 'express';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { BitcoinReceiptService } from '../../src/bitcoin/receipt/bitcoin-receipt.service';
import { BitcoinReceiptStore } from '../../src/bitcoin/receipt/bitcoin-receipt.store';
import { RECEIPT_REQUESTS_PER_WINDOW, ReceiptLimiter } from '../../src/bitcoin/receipt/receipt-limiter';
import {
  BusinessReceiptController,
  HistoryFeatureGuard,
} from '../../src/business-receipts/business-receipt.controller';
import { BusinessReceiptModule } from '../../src/business-receipts/business-receipt.module';
import { BusinessReceiptService } from '../../src/business-receipts/business-receipt.service';
import { BusinessReceiptRows, BusinessReceiptStore } from '../../src/business-receipts/business-receipt.store';
import { COINTRACKING_COLUMNS, ExportEntry } from '../../src/business-receipts/cointracking-export';
import { walletError } from '../../src/common/wallet-error';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFamilies } from '../../src/config/wallet-families';
import { ENVIRONMENT_CONFIGS } from '../../src/config/environments';
import { WalletFeature, WalletFeatures } from '../../src/config/wallet-features';
import { HistoryIds } from '../../src/dfx-history/history-ids';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { isolatedConfig } from '../bitcoin-fixtures';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { allFeaturesOn, featuresWith } from '../wallet-features.fixtures';
import { BUY, RECEIVE, SEND, SWAP } from './business-receipt.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn, networksWith } from '../wallet-networks.fixtures';

const VALID_TOKEN = 'valid-session-token';
const SAME_ACCOUNT_TOKEN = 'same-account-token';
const SAME_ACCOUNT = '00000000-0000-4000-8000-00000000e0c1';
const IMPORT_ID = '00000000-0000-4000-8000-00000000a0d1';
const error = (statusCode: number, code: string) => ({ statusCode, code, message: code });

const featuresOff = (off: WalletFeature[]) => featuresWith(Object.fromEntries(off.map((feature) => [feature, false])));

type Mocks = {
  store: { read: jest.Mock; completed: jest.Mock };
  chain: { receipt: jest.Mock };
  accounts: { requireAccountId: jest.Mock };
};

async function launch(
  mocks: Mocks,
  features: WalletFeatures = allFeaturesOn(),
  families: WalletFamilies = allFamiliesOn(),
  historyIds?: unknown,
  networks: WalletNetworks = allNetworksOn(),
): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [BusinessReceiptController],
    providers: [
      { provide: WalletNetworks, useValue: networks },
      ...(historyIds ? [{ provide: HistoryIds, useValue: historyIds }] : []),
      { provide: WalletFeatures, useValue: features },
      { provide: WalletFamilies, useValue: families },
      { provide: SessionAccountService, useValue: mocks.accounts },
      { provide: BusinessReceiptStore, useValue: mocks.store },
      { provide: BitcoinReceiptService, useValue: mocks.chain },
      BusinessReceiptService,
      ReceiptLimiter,
      SessionGuard,
      WalletFeatureGuard,
      HistoryFeatureGuard,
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

async function get(app: INestApplication, path: string, token: string | null = VALID_TOKEN) {
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const headers: Record<string, string> = token === null ? {} : { authorization: `Bearer ${token}` };
  const response = await fetch(`${baseUrl}/v1/wallet/history/${path}`, { method: 'GET', headers });
  const bytes = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get('content-type');
  return {
    status: response.status,
    type,
    disposition: response.headers.get('content-disposition'),
    cacheControl: response.headers.get('cache-control'),
    bytes,
    body: type?.startsWith('application/json') ? JSON.parse(bytes.toString()) : null,
  };
}

function mocks(): Mocks {
  let sessions = 0;
  return {
    store: {
      read: jest.fn(async (): Promise<BusinessReceiptRows | null> => ({
        entry: BUY,
        storedPrice: null,
        importId: null,
      })),
      completed: jest.fn(async (): Promise<ExportEntry[]> => [
        { entry: BUY, eurPrice: null },
        { entry: SEND, eurPrice: null },
      ]),
    },
    chain: {
      receipt: jest.fn(async () => ({
        fileName: 'transaction-receipt.pdf',
        language: 'en',
        pdf: Buffer.from('%PDF-chain'),
      })),
    },
    // Every request with VALID_TOKEN comes from another account, so the per-account budget never answers here.
    accounts: {
      requireAccountId: jest.fn(async (token: string) => {
        if (token === SAME_ACCOUNT_TOKEN) {
          return SAME_ACCOUNT;
        }
        if (token !== VALID_TOKEN) {
          throw walletError(401, 'SessionInvalid');
        }
        sessions += 1;
        return `00000000-0000-4000-8000-${String(sessions).padStart(12, '0')}`;
      }),
    },
  };
}

describe('GET /v1/wallet/history/:id/receipt and /v1/wallet/history/export/cointracking', () => {
  let app: INestApplication;
  let m: Mocks;

  beforeEach(async () => {
    m = mocks();
    app = await launch(m);
  });

  afterEach(() => app.close());

  it('answers the PDF receipt of a business transaction as a download that no cache keeps', async () => {
    const response = await get(app, 'd-B1/receipt?currency=chf&language=de');
    expect(response.status).toBe(200);
    expect(response.type).toBe('application/pdf');
    expect(response.disposition).toBe('attachment; filename="receipt-d-B1-de.pdf"');
    expect(response.cacheControl).toBe('no-store');
    expect(response.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(m.store.read).toHaveBeenCalledWith(expect.any(String), 'd-B1', 'chf');
    expect(m.chain.receipt).not.toHaveBeenCalled();
  });

  it('answers the chain receipt for a chain transaction of the wallet, of the wallet that holds it', async () => {
    m.store.read.mockResolvedValueOnce({ entry: RECEIVE, storedPrice: null, importId: null });
    const response = await get(app, `${RECEIVE.id}/receipt?currency=eur`);
    expect(response.status).toBe(200);
    expect(response.disposition).toBe('attachment; filename="transaction-receipt.pdf"');
    expect(response.bytes.toString()).toBe('%PDF-chain');
    expect(m.chain.receipt).toHaveBeenCalledWith(
      expect.any(String),
      'Bitcoin',
      { txid: RECEIVE.chainTxIds[0].txId, currency: 'eur', language: 'en', importId: undefined },
      expect.any(Number),
    );
    m.store.read.mockResolvedValueOnce({ entry: SEND, storedPrice: null, importId: IMPORT_ID });
    await get(app, `${SEND.id}/receipt?currency=eur`);
    expect(m.chain.receipt).toHaveBeenLastCalledWith(
      expect.any(String),
      'Bitcoin',
      expect.objectContaining({ importId: IMPORT_ID }),
      expect.any(Number),
    );
    m.chain.receipt.mockRejectedValueOnce(walletError(409, 'TransactionDropped'));
    m.store.read.mockResolvedValueOnce({ entry: SEND, storedPrice: null, importId: null });
    const dropped = await get(app, `${SEND.id}/receipt?currency=eur`);
    expect(dropped.status).toBe(409);
    expect(dropped.body).toEqual(error(409, 'TransactionDropped'));
  });

  it('gives a chain entry its receipt only under the switches of the chain receipt route', async () => {
    for (const [features, families, code] of [
      [featuresOff(['chainReceipts']), allFamiliesOn(), 'WalletFeatureDisabled'],
      [allFeaturesOn(), new WalletFamilies({ bitcoin: false, spark: true, evm: true }), 'WalletFamilyDisabled'],
    ] as const) {
      await app.close();
      m = mocks();
      app = await launch(m, features, families);
      m.store.read.mockResolvedValueOnce({ entry: RECEIVE, storedPrice: null, importId: null });
      expect((await get(app, `${RECEIVE.id}/receipt?currency=chf`)).body).toEqual(error(403, code));
      expect(m.chain.receipt).not.toHaveBeenCalled();
      // A business transaction of DFX needs neither.
      expect((await get(app, 'd-B1/receipt?currency=chf')).status).toBe(200);
    }
  });

  it('answers receipt and export of an entry whose production networks are off, and none of a test network that is off', async () => {
    const test = {
      ...RECEIVE,
      legs: [{ ...RECEIVE.legs[0], assetId: 'BitcoinMutinynet:BTC' }],
      chainTxIds: [{ ...RECEIVE.chainTxIds[0], networkId: 'BitcoinMutinynet' }],
    };
    await app.close();
    m = mocks();
    app = await launch(
      m,
      allFeaturesOn(),
      allFamiliesOn(),
      undefined,
      networksWith({ Bitcoin: false, Ethereum: false, BitcoinMutinynet: false }),
    );
    m.store.read.mockResolvedValueOnce({ entry: SWAP, storedPrice: null, importId: null });
    const swap = await get(app, `${SWAP.id}/receipt?currency=chf`);
    expect(swap.status).toBe(200);
    expect(swap.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    // A chain entry of the wallet's own Bitcoin: the chain receipt.
    m.store.read.mockResolvedValueOnce({ entry: RECEIVE, storedPrice: null, importId: null });
    expect((await get(app, `${RECEIVE.id}/receipt?currency=chf`)).bytes.toString()).toBe('%PDF-chain');
    m.store.read.mockResolvedValueOnce({ entry: test, storedPrice: null, importId: null });
    expect((await get(app, `${RECEIVE.id}/receipt?currency=chf`)).body).toEqual(error(403, 'WalletNetworkDisabled'));
    expect(m.chain.receipt).toHaveBeenCalledTimes(1);

    m.store.completed.mockResolvedValueOnce([
      { entry: SWAP, eurPrice: null },
      { entry: test, eurPrice: null },
    ]);
    const lines = (await get(app, 'export/cointracking')).bytes.toString().trim().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^Trade,0\.30125,ETH,0\.01,BTC,0\.0001,BTC,DFX Wallet,,DFX W1,/);
  });

  it('takes only an opaque id of the account while opaqueHistoryIds is on, and names the file by it', async () => {
    const BUY_ID = 'h-BUYBUYBUYBUYBUYBUYBUY0';
    const RECEIVE_ID = 'h-RECEIVERECEIVERECEIV0';
    const ids = {
      enabled: true,
      entryId: jest.fn(async (_account: string, id: string) =>
        id === BUY_ID ? BUY.id : id === RECEIVE_ID ? RECEIVE.id : undefined,
      ),
    };
    await app.close();
    m = mocks();
    app = await launch(m, allFeaturesOn(), allFamiliesOn(), ids);
    const business = await get(app, `${BUY_ID}/receipt?currency=chf`);
    expect(business.status).toBe(200);
    expect(business.disposition).toBe(`attachment; filename="receipt-${BUY_ID}-en.pdf"`);
    expect(m.store.read).toHaveBeenLastCalledWith(expect.any(String), BUY.id, 'chf');
    // A chain entry: the chain receipt, under the opaque id instead of the start of its txid.
    m.store.read.mockResolvedValueOnce({ entry: RECEIVE, storedPrice: null, importId: null });
    const chain = await get(app, `${RECEIVE_ID}/receipt?currency=eur`);
    expect(chain.disposition).toBe(`attachment; filename="receipt-${RECEIVE_ID}-en.pdf"`);
    expect(m.chain.receipt).toHaveBeenCalledTimes(1);
    // The old id form answers like an unknown id, without reading the entry.
    m.store.read.mockClear();
    expect((await get(app, 'd-B1/receipt?currency=chf')).body).toEqual(error(404, 'HistoryEntryNotFound'));
    expect(m.store.read).not.toHaveBeenCalled();
    expect(ids.entryId).toHaveBeenLastCalledWith(expect.any(String), 'd-B1');
  });

  it('keeps the old ids while opaqueHistoryIds is off', async () => {
    const ids = { enabled: false, entryId: jest.fn() };
    await app.close();
    m = mocks();
    app = await launch(m, allFeaturesOn(), allFamiliesOn(), ids);
    const response = await get(app, 'd-B1/receipt?currency=chf');
    expect(response.disposition).toBe('attachment; filename="receipt-d-B1-en.pdf"');
    expect(ids.entryId).not.toHaveBeenCalled();
  });

  it('checks the currency and the language before the database', async () => {
    for (const [query, code] of [
      ['', 'CurrencyInvalid'],
      ['currency=CHF', 'CurrencyInvalid'],
      ['currency=chf&currency=eur', 'CurrencyInvalid'],
      ['currency=chf&language=es', 'LanguageInvalid'],
    ]) {
      const response = await get(app, `d-B1/receipt?${query}`);
      expect(response.status).toBe(400);
      expect(response.body).toEqual(error(400, code));
    }
    expect(m.store.read).not.toHaveBeenCalled();
  });

  it('answers 404 HistoryEntryNotFound for an entry the account does not have, a malformed id, or a chain entry without its transaction', async () => {
    m.store.read.mockResolvedValueOnce(null);
    expect((await get(app, 'd-OTHER/receipt?currency=chf')).body).toEqual(error(404, 'HistoryEntryNotFound'));
    expect((await get(app, `X-1/receipt?currency=chf`)).body).toEqual(error(404, 'HistoryEntryNotFound'));
    expect((await get(app, `d-${'a'.repeat(201)}/receipt?currency=chf`)).status).toBe(404);
    expect(m.store.read).toHaveBeenCalledTimes(1);
    m.store.read.mockResolvedValueOnce({ entry: { ...RECEIVE, chainTxIds: [] }, storedPrice: null, importId: null });
    expect((await get(app, `${RECEIVE.id}/receipt?currency=chf`)).body).toEqual(error(404, 'HistoryEntryNotFound'));
  });

  it('answers the CoinTracking CSV as a download, by scope', async () => {
    const response = await get(app, 'export/cointracking');
    expect(response.status).toBe(200);
    expect(response.type).toBe('text/csv; charset=utf-8');
    expect(response.disposition).toMatch(/^attachment; filename="cointracking-dfx-wallet-all-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(response.cacheControl).toBe('no-store');
    const lines = response.bytes.toString().split('\r\n');
    expect(lines[0]).toBe(COINTRACKING_COLUMNS.join(','));
    expect(lines).toHaveLength(4);
    const without = await get(app, 'export/cointracking?scope=withoutDfxExport');
    expect(without.disposition).toContain('cointracking-dfx-wallet-withoutDfxExport-');
    expect(without.bytes.toString().split('\r\n')).toHaveLength(3);
    const invalid = await get(app, 'export/cointracking?scope=dfx');
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual(error(400, 'ScopeInvalid'));
    expect(m.store.completed).toHaveBeenCalledTimes(2);
  });

  it('shares one budget per account with the chain receipt, across both routes', async () => {
    for (let index = 0; index < RECEIPT_REQUESTS_PER_WINDOW; index++) {
      const path = index % 2 === 0 ? 'd-B1/receipt?currency=chf' : 'export/cointracking';
      expect((await get(app, path, SAME_ACCOUNT_TOKEN)).status).toBe(200);
    }
    for (const path of ['d-B1/receipt?currency=chf', 'export/cointracking', 'd-B1/receipt']) {
      const refused = await get(app, path, SAME_ACCOUNT_TOKEN);
      expect(refused.status).toBe(429);
      expect(refused.body).toEqual(error(429, 'ReceiptRateLimited'));
    }
  });

  it('needs a session', async () => {
    for (const path of ['d-B1/receipt?currency=chf', 'export/cointracking']) {
      expect((await get(app, path, null)).status).toBe(401);
      expect((await get(app, path, 'wrong')).body).toEqual(error(401, 'SessionInvalid'));
    }
  });

  it('answers 403 WalletFeatureDisabled while businessReceipts or dfxHistory is off, before the session and every check', async () => {
    for (const off of [['businessReceipts'], ['dfxHistory'], ['businessReceipts', 'dfxHistory']] as WalletFeature[][]) {
      await app.close();
      m = mocks();
      app = await launch(m, featuresOff(off));
      for (const path of ['d-B1/receipt?currency=chf', 'd-B1/receipt?currency=nope', 'export/cointracking?scope=x']) {
        for (const token of [null, 'wrong', VALID_TOKEN]) {
          const response = await get(app, path, token);
          expect(response.status).toBe(403);
          expect(response.body).toEqual(error(403, 'WalletFeatureDisabled'));
        }
      }
      expect(m.accounts.requireAccountId).not.toHaveBeenCalled();
      expect(m.store.read).not.toHaveBeenCalled();
      expect(m.store.completed).not.toHaveBeenCalled();
    }
  });
});

// The application's ConfigService without process.env, and a DataSource that is never queried here.
@Global()
@Module({
  providers: [
    { provide: WalletNetworks, useValue: allNetworksOn() },
    { provide: ConfigService, useValue: isolatedConfig({ ENVIRONMENT: 'dev' }) },
    { provide: DataSource, useValue: {} },
  ],
  exports: [ConfigService, DataSource],
})
class IsolatedModule {}

describe('the module of the business receipts', () => {
  it('wires the routes with their guards, the switches of the environment, the chain receipt, and the shared budget', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [IsolatedModule, BusinessReceiptModule] })
      .overrideProvider(getRepositoryToken(WalletAccount))
      .useValue({})
      .compile();
    expect(moduleRef.get(BusinessReceiptController)).toBeInstanceOf(BusinessReceiptController);
    expect(moduleRef.get(BusinessReceiptService)).toBeInstanceOf(BusinessReceiptService);
    expect(moduleRef.get(BusinessReceiptStore)).toBeInstanceOf(BusinessReceiptStore);
    expect(moduleRef.get(HistoryFeatureGuard)).toBeInstanceOf(HistoryFeatureGuard);
    expect(moduleRef.get(BitcoinReceiptStore, { strict: false })).toBeInstanceOf(BitcoinReceiptStore);
    // One budget: the limiter of the business receipts is the chain receipt's.
    expect(moduleRef.get(ReceiptLimiter, { strict: false })).toBeInstanceOf(ReceiptLimiter);
    // The switches come from the environment file (compared with the file, not with a shipped value).
    expect(moduleRef.get(WalletFeatures).isEnabled('businessReceipts')).toBe(
      ENVIRONMENT_CONFIGS.dev.walletFeatures.businessReceipts,
    );
    await moduleRef.close();
  });
});
