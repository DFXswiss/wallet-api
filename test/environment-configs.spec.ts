import { WALLET_ENVIRONMENTS } from '../src/config/environment';
import { ENVIRONMENT_CONFIGS, EnvironmentConfig } from '../src/config/environments';

// No missing configuration (CONTRIBUTING.md, "Development and release workflow"): every environment file sets every
// key of EnvironmentConfig. The compiler alone does not ensure it, since tsconfig.json is not strict: an optional key
// may be left out, and `undefined` or `null` passes as a value.

// Fails to compile while EnvironmentConfig or one of its sections has an optional key.
type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false;
type RequiredSections<T> = { [K in keyof T]-?: Required<T[K]> };
const NO_OPTIONAL_KEY: Equal<EnvironmentConfig, RequiredSections<EnvironmentConfig>> = true;

// Fails to compile while a section of EnvironmentConfig is missing here or this list names one it does not have.
const SECTIONS = { walletFamilies: true, walletLookups: true } satisfies Record<keyof EnvironmentConfig, true>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Every key path of a configuration with the type of its value, e.g. "walletFamilies.spark: boolean".
function keyPaths(value: Record<string, unknown>, prefix = ''): string[] {
  return Object.keys(value)
    .sort()
    .flatMap((key) => {
      const entry = value[key];
      const path = `${prefix}${key}`;
      if (isPlainObject(entry)) {
        return keyPaths(entry, `${path}.`);
      }
      return [`${path}: ${entry === null ? 'null' : typeof entry}`];
    });
}

describe('environment configuration files', () => {
  it('has no optional key in EnvironmentConfig', () => {
    expect(NO_OPTIONAL_KEY).toBe(true);
  });

  it('has a file for exactly the known environments', () => {
    expect(Object.keys(ENVIRONMENT_CONFIGS).sort()).toEqual([...WALLET_ENVIRONMENTS].sort());
  });

  it.each(WALLET_ENVIRONMENTS)('sets every section in %s', (environment) => {
    expect(Object.keys(ENVIRONMENT_CONFIGS[environment]).sort()).toEqual(Object.keys(SECTIONS).sort());
  });

  it.each(WALLET_ENVIRONMENTS)('sets no value of %s to undefined or null', (environment) => {
    const paths = keyPaths(ENVIRONMENT_CONFIGS[environment] as unknown as Record<string, unknown>);
    expect(paths.filter((path) => path.endsWith(': undefined') || path.endsWith(': null'))).toEqual([]);
  });

  it.each(WALLET_ENVIRONMENTS)('sets the same keys with the same types in %s as in prd', (environment) => {
    const paths = (name: keyof typeof ENVIRONMENT_CONFIGS) =>
      keyPaths(ENVIRONMENT_CONFIGS[name] as unknown as Record<string, unknown>);
    expect(paths(environment)).toEqual(paths('prd'));
  });

  it('finds a key that one file leaves out or sets to undefined', () => {
    const complete = { walletFamilies: { bitcoin: true, spark: false }, walletLookups: { ens: false } };
    expect(keyPaths({ walletFamilies: { bitcoin: true }, walletLookups: { ens: false } })).not.toEqual(
      keyPaths(complete),
    );
    expect(keyPaths({ walletFamilies: { bitcoin: true, spark: undefined }, walletLookups: { ens: false } })).toEqual([
      'walletFamilies.bitcoin: boolean',
      'walletFamilies.spark: undefined',
      'walletLookups.ens: boolean',
    ]);
    expect(keyPaths({ walletFamilies: { bitcoin: true, spark: null } })).toContain('walletFamilies.spark: null');
  });
});
