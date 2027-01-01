import { INestApplication, LoggerService, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { configureWalletApp } from '../../src/app-setup';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { walletError } from '../../src/common/wallet-error';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletLookups } from '../../src/config/wallet-lookups';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { ContactAddresses } from '../../src/contacts/contact-addresses';
import { ContactsController } from '../../src/contacts/contacts.controller';
import { ContactsLimiter } from '../../src/contacts/contacts.limiter';
import { ContactsService } from '../../src/contacts/contacts.service';
import { ContactsStore } from '../../src/contacts/contacts.store';
import { WalletSettingsService } from '../../src/wallet-settings/wallet-settings.service';
import { allFeaturesOn } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

export type ContactsAppOptions = {
  /** The account of each session token; any other token is no live session. */
  sessions: Record<string, string>;
  dataSource: unknown;
  /** Replaces the store over `dataSource`. */
  store?: Partial<Record<keyof ContactsStore, unknown>>;
  features?: WalletFeatures;
  networks?: WalletNetworks;
  lnurl?: boolean;
  logger?: LoggerService;
  /** Replaces the controller of the routes, for a test of what another version of the service answers. */
  controller?: Type<unknown>;
};

/** What the contact book takes with these switches: every network of `loc` and the lookup `lnurl` on by default. */
export function contactAddresses(networks: WalletNetworks = networksWith(), lnurl = true): ContactAddresses {
  return new ContactAddresses(
    networks,
    new WalletLookups({ lnurl, ens: false }),
    LnurlHostList.forEnvironment('loc', undefined),
  );
}

/** The routes of the contact book with their real guards, service and limiter behind the pipeline of production. */
export async function contactsApp(options: ContactsAppOptions): Promise<{ app: INestApplication; baseUrl: string }> {
  const moduleRef = await Test.createTestingModule({
    controllers: [options.controller ?? ContactsController],
    providers: [
      {
        provide: SessionAccountService,
        useValue: {
          requireAccountId: async (token: string) => {
            if (!Object.hasOwn(options.sessions, token)) {
              throw walletError(401, 'SessionInvalid');
            }
            return options.sessions[token];
          },
        },
      },
      { provide: DataSource, useValue: options.dataSource },
      { provide: WalletFeatures, useValue: options.features ?? allFeaturesOn() },
      { provide: ContactAddresses, useValue: contactAddresses(options.networks, options.lnurl) },
      options.store ? { provide: ContactsStore, useValue: options.store } : ContactsStore,
      ContactsService,
      ContactsLimiter,
      WalletSettingsService,
      SessionGuard,
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, logger: options.logger ?? false });
  configureWalletApp(app, 'loc', undefined);
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

export type Answer = { status: number; cache: string | null; retryAfter: string | null; body: any };

/** One request to a route of the contact book: `path` follows `/v1/wallet/contacts`. */
export async function request(
  baseUrl: string,
  method: 'GET' | 'POST',
  path = '',
  body?: unknown,
  token: string | undefined = 'one',
): Promise<Answer> {
  const response = await fetch(`${baseUrl}/v1/wallet/contacts${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    retryAfter: response.headers.get('retry-after'),
    body: text ? JSON.parse(text) : undefined,
  };
}
