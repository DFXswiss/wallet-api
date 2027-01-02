import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { configureWalletApp } from '../src/app-setup';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { BalanceHistoryLimiter } from '../src/bitcoin/balance-history-limiter';
import { BitcoinBalanceHistoryController } from '../src/bitcoin/bitcoin-balance-history.controller';
import { BitcoinFamilyGuard } from '../src/bitcoin/bitcoin-family.guard';
import { ChainBalanceHistoryService } from '../src/bitcoin/chain/chain-balance-history.service';
import { BitcoinReceiptController } from '../src/bitcoin/receipt/bitcoin-receipt.controller';
import { BitcoinReceiptService } from '../src/bitcoin/receipt/bitcoin-receipt.service';
import { ReceiptLimiter } from '../src/bitcoin/receipt/receipt-limiter';
import { BusinessReceiptController, HistoryFeatureGuard } from '../src/business-receipts/business-receipt.controller';
import { BusinessReceiptService } from '../src/business-receipts/business-receipt.service';
import { ClientKeyService } from '../src/common/client-key.service';
import { walletError } from '../src/common/wallet-error';
import { WalletFeatureGuard } from '../src/config/wallet-feature.guard';
import { WalletFamilies } from '../src/config/wallet-families';
import { WALLET_FEATURES, WalletFeatures } from '../src/config/wallet-features';
import { ContactsController } from '../src/contacts/contacts.controller';
import { ContactsLimiter } from '../src/contacts/contacts.limiter';
import { ContactsService } from '../src/contacts/contacts.service';
import { DfxProofController } from '../src/dfx-proof/dfx-proof.controller';
import { DfxProofLimiter } from '../src/dfx-proof/dfx-proof.limiter';
import { DfxProofService } from '../src/dfx-proof/dfx-proof.service';
import { EvmAddressRequests } from '../src/evm/evm-address-requests';
import { PortfolioLimiter } from '../src/portfolio/portfolio-limiter';
import { PortfolioController } from '../src/portfolio/portfolio.controller';
import { PortfolioService } from '../src/portfolio/portfolio.service';
import { SessionReloadController } from '../src/session-reload/session-reload.controller';
import { SessionReloadService } from '../src/session-reload/session-reload.service';
import { WalletSettingsController } from '../src/wallet-settings/wallet-settings.controller';
import { WalletSettingsLimiter } from '../src/wallet-settings/wallet-settings.limiter';
import { WalletSettingsService } from '../src/wallet-settings/wallet-settings.service';
import { allFamiliesOff, allFamiliesOn } from './wallet-families.fixtures';
import { featuresWith } from './wallet-features.fixtures';
import { WalletNetworks } from '../src/config/wallet-networks';
import { allNetworksOn } from './wallet-networks.fixtures';

// The routes whose answer is `Cache-Control: no-store` (a static `@Header`). Nest sets that header only after the
// guards pass, so their refusals get it from the exception filter, which sets it on every error answer (README.md,
// "Wallet families"). Each route runs through the production pipeline (`configureWalletApp`) with its real guards;
// the services behind them are never reached by a refusal.
const TXID = 'ab'.repeat(32);
const ROUTES: { name: string; method: 'GET' | 'POST'; path: string; off: string }[] = [
  { name: 'GET portfolio', method: 'GET', path: '/v1/wallet/portfolio?currency=CHF', off: 'WalletFeatureDisabled' },
  {
    name: 'GET portfolio/history',
    method: 'GET',
    path: '/v1/wallet/portfolio/history?currency=CHF&period=week',
    off: 'WalletFeatureDisabled',
  },
  {
    name: 'POST balance-history',
    method: 'POST',
    path: '/v1/wallet/bitcoin/BitcoinRegtest/balance-history',
    off: 'WalletFamilyDisabled',
  },
  {
    name: 'GET transactions/:txid/receipt',
    method: 'GET',
    path: `/v1/wallet/bitcoin/BitcoinRegtest/transactions/${TXID}/receipt?currency=CHF`,
    off: 'WalletFamilyDisabled',
  },
  {
    name: 'GET history/export/cointracking',
    method: 'GET',
    path: '/v1/wallet/history/export/cointracking',
    off: 'WalletFeatureDisabled',
  },
  {
    name: 'GET history/:id/receipt',
    method: 'GET',
    path: '/v1/wallet/history/entry-1/receipt?currency=CHF',
    off: 'WalletFeatureDisabled',
  },
  {
    name: 'POST session/reload-secret',
    method: 'POST',
    path: '/v1/wallet/session/reload-secret',
    off: 'WalletFeatureDisabled',
  },
  { name: 'GET settings', method: 'GET', path: '/v1/wallet/settings', off: 'WalletFeatureDisabled' },
  { name: 'POST settings', method: 'POST', path: '/v1/wallet/settings', off: 'WalletFeatureDisabled' },
];
// The activity signal belongs to no switch (SEC-260): its refusals are the session's only.
const ACTIVITY = { method: 'POST', path: '/v1/wallet/session/activity' };
// Nor do the contact book and the statement for the DFX login.
const NO_SWITCH = [
  { method: 'POST', path: '/v1/wallet/dfx-proof' },
  { method: 'POST', path: '/v1/wallet/dfx-proof/challenge' },
  { method: 'GET', path: '/v1/wallet/contacts' },
  { method: 'POST', path: '/v1/wallet/contacts' },
  { method: 'POST', path: '/v1/wallet/contacts/00000000-0000-4000-8000-0000000000c1' },
  { method: 'POST', path: '/v1/wallet/contacts/00000000-0000-4000-8000-0000000000c1/delete' },
  { method: 'POST', path: '/v1/wallet/contacts/00000000-0000-4000-8000-0000000000c1/delete-unchanged' },
];

type Setup = {
  families: WalletFamilies;
  features: WalletFeatures;
  accounts?: Partial<SessionAccountService>;
  portfolioLimiter?: Partial<PortfolioLimiter>;
};

async function start(setup: Setup): Promise<{ app: INestApplication; baseUrl: string }> {
  const moduleRef = await Test.createTestingModule({
    controllers: [
      PortfolioController,
      BitcoinBalanceHistoryController,
      BitcoinReceiptController,
      BusinessReceiptController,
      SessionReloadController,
      WalletSettingsController,
      ContactsController,
      DfxProofController,
    ],
    providers: [
      { provide: WalletNetworks, useValue: allNetworksOn() },
      { provide: WalletFamilies, useValue: setup.families },
      { provide: WalletFeatures, useValue: setup.features },
      { provide: SessionAccountService, useValue: setup.accounts ?? {} },
      { provide: PortfolioService, useValue: {} },
      { provide: PortfolioLimiter, useValue: setup.portfolioLimiter ?? {} },
      { provide: EvmAddressRequests, useValue: {} },
      { provide: ChainBalanceHistoryService, useValue: {} },
      { provide: BalanceHistoryLimiter, useValue: {} },
      { provide: BitcoinReceiptService, useValue: {} },
      { provide: ReceiptLimiter, useValue: {} },
      { provide: BusinessReceiptService, useValue: {} },
      { provide: SessionReloadService, useValue: {} },
      { provide: WalletSettingsService, useValue: {} },
      { provide: WalletSettingsLimiter, useValue: {} },
      { provide: ContactsService, useValue: {} },
      { provide: ContactsLimiter, useValue: {} },
      { provide: DfxProofService, useValue: {} },
      { provide: DfxProofLimiter, useValue: {} },
      { provide: ClientKeyService, useValue: {} },
      WalletFeatureGuard,
      SessionGuard,
      BitcoinFamilyGuard,
      HistoryFeatureGuard,
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  configureWalletApp(app, 'prd', undefined);
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

async function withApp(setup: Setup, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const { app, baseUrl } = await start(setup);
  try {
    await run(baseUrl);
  } finally {
    await app.close();
  }
}

async function send(
  baseUrl: string,
  route: { method: string; path: string },
  init: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; code: string; cacheControl: string | null }> {
  const response = await fetch(`${baseUrl}${route.path}`, { method: route.method, ...init });
  const body = (await response.json()) as { code: string };
  return { status: response.status, code: body.code, cacheControl: response.headers.get('cache-control') };
}

describe('refusals of the no-store routes carry Cache-Control: no-store', () => {
  it.each(ROUTES)('$name: 403 while its family or feature is off', async (route) => {
    // The bitcoin family off decides for the two Bitcoin routes (it comes first); the five feature switches for the
    // others.
    const features = featuresWith({
      portfolioHistory: false,
      chainReceipts: false,
      businessReceipts: false,
      sessionReloadSecret: false,
      walletSettings: false,
    });
    await withApp({ families: allFamiliesOff(), features }, async (baseUrl) => {
      expect(await send(baseUrl, route)).toEqual({ status: 403, code: route.off, cacheControl: 'no-store' });
    });
  });

  it.each(ROUTES)('$name: 401 without a session and with one that is not live', async (route) => {
    const accounts = {
      requireAccountId: jest.fn(async () => {
        throw walletError(401, 'SessionInvalid');
      }),
    };
    await withApp({ families: allFamiliesOn(), features: featuresWith({}), accounts }, async (baseUrl) => {
      expect(await send(baseUrl, route)).toEqual({ status: 401, code: 'SessionRequired', cacheControl: 'no-store' });
      expect(await send(baseUrl, route, { headers: { authorization: 'Bearer not-live' } })).toEqual({
        status: 401,
        code: 'SessionInvalid',
        cacheControl: 'no-store',
      });
    });
  });

  it('POST session/activity: no switch, 401 without a session and with one that is not live, also with all off', async () => {
    const accounts = {
      requireAccountId: jest.fn(async () => {
        throw walletError(401, 'SessionInvalid');
      }),
    };
    const features = featuresWith({ sessionReloadSecret: false });
    await withApp({ families: allFamiliesOff(), features, accounts }, async (baseUrl) => {
      expect(await send(baseUrl, ACTIVITY)).toEqual({ status: 401, code: 'SessionRequired', cacheControl: 'no-store' });
      expect(await send(baseUrl, ACTIVITY, { headers: { authorization: 'Bearer not-live' } })).toEqual({
        status: 401,
        code: 'SessionInvalid',
        cacheControl: 'no-store',
      });
    });
  });

  it.each(NO_SWITCH)('$method $path: no switch, 401 only, also with all off', async (route) => {
    const accounts = {
      requireAccountId: jest.fn(async () => {
        throw walletError(401, 'SessionInvalid');
      }),
    };
    const off = Object.fromEntries(WALLET_FEATURES.map((feature) => [feature, false]));
    await withApp({ families: allFamiliesOff(), features: featuresWith(off), accounts }, async (baseUrl) => {
      expect(await send(baseUrl, route)).toEqual({ status: 401, code: 'SessionRequired', cacheControl: 'no-store' });
      expect(await send(baseUrl, route, { headers: { authorization: 'Bearer not-live' } })).toEqual({
        status: 401,
        code: 'SessionInvalid',
        cacheControl: 'no-store',
      });
    });
  });

  it('business receipts: 403 while dfxHistory is off and businessReceipts is on', async () => {
    await withApp({ families: allFamiliesOn(), features: featuresWith({ dfxHistory: false }) }, async (baseUrl) => {
      for (const route of ROUTES.filter((entry) => entry.path.startsWith('/v1/wallet/history/'))) {
        expect(await send(baseUrl, route)).toEqual({
          status: 403,
          code: 'WalletFeatureDisabled',
          cacheControl: 'no-store',
        });
      }
    });
  });

  it('a refusal of the route itself after the guards (the rate limit of GET portfolio)', async () => {
    const accounts = { requireAccountId: jest.fn(async () => '00000000-0000-4000-8000-0000000000e1') };
    const portfolioLimiter = {
      take: jest.fn(() => {
        throw walletError(429, 'PortfolioRateLimited');
      }),
    };
    await withApp(
      { families: allFamiliesOn(), features: featuresWith({}), accounts, portfolioLimiter },
      async (baseUrl) => {
        expect(await send(baseUrl, ROUTES[0], { headers: { authorization: 'Bearer live' } })).toEqual({
          status: 429,
          code: 'PortfolioRateLimited',
          cacheControl: 'no-store',
        });
      },
    );
  });
});

describe('answers before routing carry Cache-Control: no-store on every path', () => {
  const json = { 'content-type': 'application/json' };

  it('400 BadRequest for a JSON body that cannot be parsed, 413 for one over 1 MB, 404 for an unknown path', async () => {
    await withApp({ families: allFamiliesOn(), features: featuresWith({}) }, async (baseUrl) => {
      const paths = [...ROUTES.map((route) => route.path), '/v1/wallet/no-such-route'];
      for (const path of paths) {
        expect(await send(baseUrl, { method: 'POST', path }, { headers: json, body: '{"broken":' })).toEqual({
          status: 400,
          code: 'BadRequest',
          cacheControl: 'no-store',
        });
      }
      const large = JSON.stringify({ padding: 'x'.repeat(1024 * 1024 + 1) });
      expect(await send(baseUrl, { method: 'POST', path: ROUTES[0].path }, { headers: json, body: large })).toEqual({
        status: 413,
        code: 'PayloadTooLarge',
        cacheControl: 'no-store',
      });
      expect(await send(baseUrl, { method: 'GET', path: '/v1/wallet/no-such-route' })).toEqual({
        status: 404,
        code: 'HttpError',
        cacheControl: 'no-store',
      });
    });
  });
});
