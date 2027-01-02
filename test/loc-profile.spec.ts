import { ConfigService } from '@nestjs/config';
import { bitcoinBlockchainsOf, chainNetwork } from '../src/bitcoin/chain/chain-networks';
import { createWalletFamilies, createWalletFeatures, createWalletLookups } from '../src/config/config.module';
import {
  LOC_PROFILES,
  LOC_PROFILE_VARIABLE,
  WALLET_ENVIRONMENTS,
  WalletEnvironment,
  profileEnvironment,
  profileEnvironmentOf,
  readWalletRuntimeConfig,
  validateEnvironment,
} from '../src/config/environment';
import { RelyingPartyService } from '../src/config/relying-party.service';
import { readWalletFamilies } from '../src/config/wallet-families';
import { WalletFeatures, readWalletFeatures } from '../src/config/wallet-features';
import { readWalletLookups } from '../src/config/wallet-lookups';
import { readBitcoinSyncConfig } from '../src/sync/bitcoin/bitcoin-config';
import { readSyncConfig, switchesOf } from '../src/sync/config';
import { readDfxSyncConfig } from '../src/sync/dfx/dfx-config';
import { readDfxFiatSyncConfig } from '../src/sync/dfx/dfx-fiat-config';
import { dfxFiatModule } from '../src/sync/dfx/dfx-fiat.module';
import { dfxModule } from '../src/sync/dfx/dfx-module';
import { evmModule } from '../src/sync/evm/evm-module';
import { lnurlModule } from '../src/sync/lnurl/lnurl-module';
import { portfolioModule, readPortfolioSyncConfig } from '../src/sync/portfolio/portfolio.module';
import type { SparkSdkLoader } from '../src/sync/spark/sdk-port';
import { sparkModule } from '../src/sync/spark/spark-module';
import type { SyncContext } from '../src/sync/sync-app';
import { waystoneModule } from '../src/sync/waystone/waystone.module';
import { withSwitchesAsync } from './environment-switches.fixtures';
import { MemoryLogger, RecordingDb } from './sync/support/fakes';

const BASE = { DATABASE_URL: 'postgres://wallet@127.0.0.1/wallet', WALLET_SESSION_SECRET: 'x'.repeat(32) };
const HOSTED: WalletEnvironment[] = ['prd', 'stg', 'dev'];

/** A `ConfigService` stand-in of exactly these values (ConfigService itself prefers process.env). */
const configOf = (values: Record<string, string | undefined>) =>
  ({ get: (name: string) => values[name] }) as unknown as ConfigService;

function syncContext(env: Record<string, string>): SyncContext {
  const base = { SYNC_DATABASE_URL: 'postgres://sync@127.0.0.1/none', ...env };
  return {
    env: base,
    config: readSyncConfig(base),
    db: Object.assign(new RecordingDb(), { transaction: jest.fn() }),
    metrics: {},
    log: new MemoryLogger(),
    trigger: jest.fn(),
  } as unknown as SyncContext;
}

describe(`the test profile of a local run (${LOC_PROFILE_VARIABLE})`, () => {
  it('is dev or stg on loc, and nothing without a value', () => {
    expect(LOC_PROFILE_VARIABLE).toBe('WALLET_LOC_PROFILE');
    expect(LOC_PROFILES).toEqual(['dev', 'stg']);
    for (const profile of LOC_PROFILES) {
      expect(profileEnvironment({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: profile })).toBe(profile);
    }
    for (const environment of WALLET_ENVIRONMENTS) {
      expect(profileEnvironment({ ENVIRONMENT: environment })).toBe(environment);
      expect(profileEnvironment({ ENVIRONMENT: environment, WALLET_LOC_PROFILE: '' })).toBe(environment);
    }
  });

  it('stops boot on a hosted environment whatever its value, never naming the value', () => {
    for (const environment of HOSTED) {
      for (const value of ['dev', 'stg', 'prd', 'secret-value']) {
        expect(() => profileEnvironment({ ENVIRONMENT: environment, WALLET_LOC_PROFILE: value })).toThrow(
          new Error('WALLET_LOC_PROFILE is allowed only when ENVIRONMENT is loc'),
        );
      }
    }
  });

  it.each(['prd', 'loc', 'DEV', ' dev', 'dev ', 'staging', 'secret-value'])(
    'refuses %j on loc without naming it',
    (value) => {
      expect(() => profileEnvironment({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: value })).toThrow(
        new Error('WALLET_LOC_PROFILE must be dev or stg'),
      );
    },
  );

  it('refuses a value that is no text and an unknown ENVIRONMENT', () => {
    expect(() => profileEnvironment({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: 1 })).toThrow('must be dev or stg');
    expect(() => profileEnvironment({ ENVIRONMENT: 'test', WALLET_LOC_PROFILE: 'dev' })).toThrow(
      'ENVIRONMENT must be one of',
    );
  });

  it('reads the profile through a getter such as ConfigService', () => {
    expect(profileEnvironmentOf(configOf({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: 'stg' }))).toBe('stg');
    expect(profileEnvironmentOf(configOf({ ENVIRONMENT: 'dev' }))).toBe('dev');
  });

  describe('wallet-api', () => {
    it('boots a local run with the switch file of the profile, and refuses a profile elsewhere', () => {
      for (const profile of LOC_PROFILES) {
        const runtime = readWalletRuntimeConfig({ ...BASE, ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: profile });
        expect(runtime).toMatchObject({ environment: 'loc', profile });
        expect(runtime.walletFamilies).toEqual(readWalletFamilies(profile));
        expect(validateEnvironment({ ...BASE, ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: profile })).toMatchObject({
          WALLET_LOC_PROFILE: profile,
        });
      }
      expect(readWalletRuntimeConfig({ ...BASE, ENVIRONMENT: 'loc' })).toMatchObject({
        environment: 'loc',
        profile: 'loc',
        walletFamilies: readWalletFamilies('loc'),
      });
      for (const environment of HOSTED) {
        // Without the variable a hosted environment is exactly as before.
        expect(readWalletRuntimeConfig({ ...BASE, ENVIRONMENT: environment })).toMatchObject({
          environment,
          profile: environment,
        });
        expect(() => readWalletRuntimeConfig({ ...BASE, ENVIRONMENT: environment, WALLET_LOC_PROFILE: 'dev' })).toThrow(
          'WALLET_LOC_PROFILE is allowed only when ENVIRONMENT is loc',
        );
        expect(() => validateEnvironment({ ...BASE, ENVIRONMENT: environment, WALLET_LOC_PROFILE: 'stg' })).toThrow(
          'WALLET_LOC_PROFILE is allowed only when ENVIRONMENT is loc',
        );
      }
      expect(() => validateEnvironment({ ...BASE, ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: 'prd' })).toThrow(
        'WALLET_LOC_PROFILE must be dev or stg',
      );
    });

    it('takes the families, lookups, and features of the profile, and those of loc without one', () => {
      for (const profile of LOC_PROFILES) {
        const config = configOf({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: profile });
        expect(createWalletFamilies(config)).toEqual(createWalletFamilies(configOf({ ENVIRONMENT: profile })));
        expect(createWalletLookups(config)).toEqual(createWalletLookups(configOf({ ENVIRONMENT: profile })));
        expect(createWalletFeatures(config)).toEqual(new WalletFeatures(readWalletFeatures(profile)));
      }
      const loc = configOf({ ENVIRONMENT: 'loc' });
      expect(createWalletFeatures(loc)).toEqual(new WalletFeatures(readWalletFeatures('loc')));
      expect(createWalletLookups(loc)).toEqual(createWalletLookups(configOf({ ENVIRONMENT: 'loc' })));
      expect(readWalletLookups('loc')).toBeDefined();
    });

    it('takes the relying parties of the profile, and keeps them refused on loc without it', () => {
      const relyingParty = (values: Record<string, string | undefined>) => new RelyingPartyService(configOf(values));
      for (const [profile, rpId, localOrigin] of [
        ['dev', 'dev-app.dfx.swiss', 'http://localhost:3003'],
        ['stg', 'stg-app.dfx.swiss', 'http://localhost:3002'],
      ] as const) {
        const values = {
          ENVIRONMENT: 'loc',
          PASSKEY_RP_ID: rpId,
          PASSKEY_ORIGIN: `https://${rpId}`,
          PASSKEY_LOCAL_ORIGIN: localOrigin,
        };
        const withProfile = relyingParty({ ...values, WALLET_LOC_PROFILE: profile });
        expect(withProfile.relyingParty).toEqual({ rpId, origin: `https://${rpId}` });
        expect(withProfile.assertConfigured(localOrigin)).toEqual({ rpId: 'localhost', origin: localOrigin });
        expect(withProfile.assertConfigured(`https://${rpId}`)).toEqual({ rpId, origin: `https://${rpId}` });
        // The same relying parties without the profile: loc refuses the hosted RP IDs and the local origin.
        expect(relyingParty(values).isConfigured).toBe(false);
        expect(relyingParty({ ...values, PASSKEY_LOCAL_ORIGIN: undefined }).isConfigured).toBe(false);
      }
      // An unknown ENVIRONMENT configures nothing, as before, and does not throw.
      expect(relyingParty({ PASSKEY_RP_ID: 'localhost', PASSKEY_ORIGIN: 'http://localhost:3000' }).isConfigured).toBe(
        false,
      );
    });

    it('keeps the Bitcoin networks of loc: regtest and testnet4 stay answered', () => {
      const config = configOf({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: 'dev' });
      // The routes read ENVIRONMENT itself, never the profile.
      expect(bitcoinBlockchainsOf(config.get<string>('ENVIRONMENT'))).toEqual(bitcoinBlockchainsOf('loc'));
      expect(chainNetwork(config.get<string>('ENVIRONMENT'), 'BitcoinRegtest').blockchain).toBe('BitcoinRegtest');
      expect(() => chainNetwork('dev', 'BitcoinRegtest')).toThrow();
    });
  });

  describe('sync service', () => {
    const sync = { SYNC_DATABASE_URL: 'postgres://sync@127.0.0.1/none' };

    it('keeps ENVIRONMENT for the networks and takes the profile for the switches', () => {
      const env = {
        ...sync,
        ENVIRONMENT: 'loc',
        WALLET_LOC_PROFILE: 'dev',
        SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
        SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://electrs:60401',
      };
      const config = readSyncConfig(env);
      expect(config).toMatchObject({ environment: 'loc', switches: 'dev' });
      expect(switchesOf(config)).toBe('dev');
      expect(readBitcoinSyncConfig(env, config.environment).chains.map((chain) => chain.network.blockchain)).toEqual([
        'BitcoinRegtest',
      ]);
      expect(readSyncConfig({ ...sync, ENVIRONMENT: 'loc' })).toMatchObject({ environment: 'loc', switches: 'loc' });
      // A config without `switches` (older callers) takes its environment.
      expect(switchesOf({ environment: 'stg' })).toBe('stg');
    });

    it.each(HOSTED)('refuses a profile on %s at the start', (environment) => {
      expect(() => readSyncConfig({ ...sync, ENVIRONMENT: environment, WALLET_LOC_PROFILE: 'dev' })).toThrow(
        'WALLET_LOC_PROFILE is allowed only when ENVIRONMENT is loc',
      );
      expect(readSyncConfig({ ...sync, ENVIRONMENT: environment })).toMatchObject({
        environment,
        switches: environment,
      });
    });

    it('asks the switches of the profile in every feature module, the networks still of loc', async () => {
      const seen: string[] = [];
      const off = (name: string) => (environment: WalletEnvironment) => {
        seen.push(`${name}:${environment}`);
        return false;
      };
      const ctx = syncContext({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: 'stg' });
      expect((await dfxModule(off('dfx'))(ctx)).jobs).toEqual([]);
      expect((await dfxFiatModule({ enabled: off('fiat') })(ctx)).jobs).toEqual([]);
      expect(
        (
          await sparkModule({ loader: { load: jest.fn() } as unknown as SparkSdkLoader, sparkEnabled: off('spark') })(
            ctx,
          )
        ).jobs,
      ).toEqual([]);
      expect((await waystoneModule({ enabled: off('waystone') })(ctx)).jobs).toEqual([]);
      const lnurl = off('lnurl');
      const switches = (environment: WalletEnvironment) => ({ lnurl: lnurl(environment), openCryptoPay: false });
      expect((await lnurlModule({ switches })(ctx)).jobs).toEqual([]);
      expect(seen).toEqual(['dfx:stg', 'fiat:stg', 'spark:stg', 'waystone:stg', 'lnurl:stg']);
    });

    it('starts the LNURL lookup with the switches of the profile, whatever loc says', async () => {
      const ctx = syncContext({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: 'stg' });
      // The profile's file has the lookup and OpenCryptoPay off, loc's has them on: the module follows the profile.
      const all = (on: boolean) => ({
        walletFamilies: { spark: on },
        walletLookups: { lnurl: on },
        walletFeatures: { openCryptoPay: on },
      });
      await withSwitchesAsync('loc', all(true), () =>
        withSwitchesAsync('stg', all(false), async () => {
          expect((await lnurlModule()(ctx)).jobs).toEqual([]);
        }),
      );
    });

    it('starts the EVM sync with the family and feature switches of the profile and the networks of loc', async () => {
      const ctx = syncContext({
        ENVIRONMENT: 'loc',
        WALLET_LOC_PROFILE: 'dev',
        SYNC_EVM_SIMULATOR_ORIGIN: 'http://sim',
      });
      const networks = { Ethereum: true, BinanceSmartChain: false, Polygon: false, Arbitrum: false, Optimism: false };
      const switches = (evm: boolean, dEUROFrankencoin: boolean) => ({
        walletFamilies: { evm },
        walletFeatures: { dEUROFrankencoin },
      });
      const jobs = (loc: [boolean, boolean], dev: [boolean, boolean]) =>
        withSwitchesAsync('loc', { ...switches(...loc), walletNetworks: { ...networks, Base: false } }, () =>
          withSwitchesAsync('dev', { ...switches(...dev), walletNetworks: { Ethereum: false } }, async () =>
            (await evmModule()(ctx)).jobs.map((job) => job.name),
          ),
        );
      const evmJobs = ['head', 'changes', 'addresses', 'index', 'history', 'estimates', 'broadcast', 'follow'].map(
        (job) => `evm.Ethereum.${job}`,
      );
      expect(await jobs([true, true], [false, true])).toEqual([]);
      expect(await jobs([false, true], [true, false])).toEqual(evmJobs);
      expect(await jobs([false, false], [true, true])).toEqual([
        ...evmJobs,
        'evm.Ethereum.deuro-frankencoin',
        'evm.Ethereum.deuro-frankencoin-accounts',
        'evm.Ethereum.deuro-frankencoin-accounts-changed',
        'evm.Ethereum.deuro-frankencoin-accounts-closed',
        'evm.Ethereum.deuro-frankencoin-accounts-reload',
      ]);
    });

    it('runs the matching job with the spark switch of the profile', async () => {
      const spark: string[] = [];
      const ctx = syncContext({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: 'dev' });
      const module = await dfxModule(
        () => true,
        () => false,
        (environment) => {
          spark.push(environment);
          return false;
        },
      )(ctx);
      expect(module.jobs.length).toBe(1);
      expect(spark).toEqual(['dev']);
    });

    it('runs the matching job with the fiat switch of the profile', async () => {
      const fiat: string[] = [];
      const ctx = syncContext({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: 'dev' });
      const module = await dfxModule(
        () => true,
        (environment) => {
          fiat.push(environment);
          return false;
        },
      )(ctx);
      expect(module.jobs.length).toBe(1);
      expect(fiat).toEqual(['dev']);
    });

    it('reads the portfolio switch of the profile and the blockchains of loc', async () => {
      const env = { SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest', SYNC_BITCOINREGTEST_ELECTRUM_URL: 'tcp://e:1' };
      const asked: string[] = [];
      const enabled = (environment: WalletEnvironment) => {
        asked.push(environment);
        return true;
      };
      expect(readPortfolioSyncConfig(env, 'loc', enabled, enabled, 'dev', enabled)).toMatchObject({
        enabled: true,
        blockchains: ['BitcoinRegtest'],
        fiat: true,
        spark: true,
      });
      expect(asked).toEqual(['dev', 'dev', 'dev']);
      // The spark family of the profile's file decides, whatever loc's file says.
      await withSwitchesAsync('loc', { walletFamilies: { spark: false } }, () =>
        withSwitchesAsync('dev', { walletFamilies: { spark: true } }, async () => {
          expect(
            readPortfolioSyncConfig(
              env,
              'loc',
              () => true,
              () => false,
              'dev',
            ),
          ).toMatchObject({ spark: true });
        }),
      );
      expect(() => readPortfolioSyncConfig(env, 'dev', enabled, enabled, 'dev')).toThrow('is not synced');
      // The module itself: the switch of the profile decides, whatever loc says.
      await withSwitchesAsync('loc', { walletFeatures: { portfolioHistory: true } }, () =>
        withSwitchesAsync('stg', { walletFeatures: { portfolioHistory: false } }, async () => {
          const ctx = syncContext({ ENVIRONMENT: 'loc', WALLET_LOC_PROFILE: 'stg', ...env });
          expect((await portfolioModule(ctx)).jobs).toEqual([]);
        }),
      );
    });

    it('reads the DFX switches of the profile and keeps the URL rule of the environment', () => {
      const asked: string[] = [];
      const on = (environment: WalletEnvironment) => {
        asked.push(environment);
        return true;
      };
      expect(readDfxSyncConfig({}, 'loc', on, 'stg')).toEqual({ enabled: true, link: null });
      expect(readDfxFiatSyncConfig({}, 'loc', on, 'dev')).toEqual({ enabled: true, configured: false });
      expect(readDfxSyncConfig({}, 'prd', on)).toEqual({ enabled: true, link: null });
      expect(asked).toEqual(['stg', 'dev', 'prd']);
    });
  });
});
