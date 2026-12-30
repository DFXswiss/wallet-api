import { createWalletLookups } from '../src/config/config.module';
import { WALLET_ENVIRONMENTS, readWalletRuntimeConfig, validateEnvironment } from '../src/config/environment';
import { ENVIRONMENT_CONFIGS } from '../src/config/environments';
import { PrdEnvironment } from '../src/config/environments/prd';
import {
  WALLET_LOOKUPS,
  WalletLookups,
  parseWalletLookupSwitches,
  readWalletLookups,
} from '../src/config/wallet-lookups';
import { EnsService } from '../src/ens/ens.service';
import { LnurlService } from '../src/lnurl/lnurl.service';
import { isolatedConfig } from './bitcoin-fixtures';
import { allFamiliesOn, launchFamilies } from './wallet-families.fixtures';

const BASE_ENV = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:5432/wallet',
  WALLET_SESSION_SECRET: 'a-session-secret-with-at-least-32-characters',
};

const OFF = { lnurl: false, ens: false } as const;

const lookups = () => new WalletLookups(OFF);

async function code(operation: Promise<unknown>) {
  try {
    await operation;
  } catch (error) {
    return { status: (error as any).getStatus(), code: (error as any).getResponse().code };
  }
  throw new Error('Expected a refusal');
}

describe('wallet lookup configuration', () => {
  it.each(WALLET_ENVIRONMENTS)('reads lnurl as a switch and ens as off in %s', (environment) => {
    const switches = readWalletLookups(environment);
    // Structural: the value of lnurl is the file's (CONTRIBUTING.md, "Switch changes"), ens is always off.
    expect(switches).toEqual({ lnurl: ENVIRONMENT_CONFIGS[environment].walletLookups.lnurl, ens: false });
    expect(typeof switches.lnurl).toBe('boolean');
    // Each environment's own file, whatever ENVIRONMENT the test runner has (CI runs with loc): `new ConfigService()`
    // would read process.env first.
    const config = isolatedConfig({ ENVIRONMENT: environment });
    expect(createWalletLookups(config).isEnabled('lnurl')).toBe(switches.lnurl);
    expect(createWalletLookups(config).isEnabled('ens')).toBe(false);
  });

  it('knows exactly lnurl and ens', () => {
    expect([...WALLET_LOOKUPS]).toEqual(['lnurl', 'ens']);
  });

  it('takes lnurl in both positions', () => {
    for (const lnurl of [true, false]) {
      expect(parseWalletLookupSwitches({ lnurl, ens: false }, 'test')).toEqual({ lnurl, ens: false });
      expect(new WalletLookups({ lnurl, ens: false }).isEnabled('lnurl')).toBe(lnurl);
    }
  });

  it.each([
    ['ens switched on', { lnurl: false, ens: true }, 'walletLookups.ens must be false until its sync exists'],
    ['a missing lnurl', { ens: false }, 'walletLookups.lnurl must be true or false'],
    ['a missing ens', { lnurl: true }, 'walletLookups.ens must be false'],
    ['a string', { lnurl: 'false', ens: false }, 'walletLookups.lnurl must be true or false'],
    ['an unknown lookup', { lnurl: false, ens: false, spark: false }, 'unknown wallet lookups spark'],
    ['an inherited key only', Object.create(OFF), 'walletLookups.lnurl must be true or false'],
    [
      'an inherited ens only',
      Object.assign(Object.create({ ens: false }), { lnurl: true }),
      'walletLookups.ens must be false',
    ],
    ['an array', [false, false], 'walletLookups must be an object'],
    ['null', null, 'walletLookups must be an object'],
  ])('refuses %s', (_case, value, message) => {
    expect(() => parseWalletLookupSwitches(value, 'test')).toThrow(message);
    expect(() => new WalletLookups(value as never)).toThrow(message);
  });

  it('refuses a lookup that is off with 403 LookupDisabled, and lets one that is on through', async () => {
    expect(() => new WalletLookups({ lnurl: true, ens: false }).assertEnabled('lnurl')).not.toThrow();
    await expect(code(Promise.resolve().then(() => new WalletLookups(OFF).assertEnabled('lnurl')))).resolves.toEqual({
      status: 403,
      code: 'LookupDisabled',
    });
  });

  it('stops boot when an environment file switches a lookup on', () => {
    const switches = PrdEnvironment.walletLookups as Record<string, boolean>;
    switches.ens = true;
    try {
      expect(() => readWalletRuntimeConfig({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow(
        'src/config/environments/prd.ts: walletLookups.ens must be false',
      );
      expect(() => validateEnvironment({ ...BASE_ENV, ENVIRONMENT: 'prd' })).toThrow('walletLookups.ens must be false');
    } finally {
      switches.ens = false;
    }
    expect(readWalletLookups('prd').ens).toBe(false);
  });

  it('has no configuration for an unknown environment', () => {
    expect(() => readWalletLookups('nope' as never)).toThrow('No environment configuration for nope');
  });
});

describe('lookup routes', () => {
  it('answer 403 WalletFamilyDisabled while their family is off (launch configuration)', async () => {
    await expect(code(new LnurlService(launchFamilies(), lookups()).lookup())).resolves.toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
    await expect(code(new EnsService(launchFamilies(), lookups()).lookup())).resolves.toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
  });

  it('answer 403 LookupDisabled with their family on, the first LNURL form also while lnurl is on', async () => {
    const on = new WalletLookups({ lnurl: true, ens: false });
    await expect(code(new LnurlService(allFamiliesOn(), on).lookup())).resolves.toEqual({
      status: 403,
      code: 'LookupDisabled',
    });
    await expect(code(new LnurlService(allFamiliesOn(), lookups()).lookup())).resolves.toEqual({
      status: 403,
      code: 'LookupDisabled',
    });
    await expect(code(new EnsService(allFamiliesOn(), lookups()).lookup())).resolves.toEqual({
      status: 403,
      code: 'LookupDisabled',
    });
  });
});
