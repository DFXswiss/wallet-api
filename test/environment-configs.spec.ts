import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { WALLET_ENVIRONMENTS } from '../src/config/environment';
import { ENVIRONMENT_CONFIGS, EnvironmentConfig } from '../src/config/environments';
import { PrdEnvironment } from '../src/config/environments/prd';
import { StgEnvironment } from '../src/config/environments/stg';

// No missing configuration (CONTRIBUTING.md, "Development and release workflow"): every environment file sets every
// key of EnvironmentConfig. The compiler alone does not ensure it, since tsconfig.json is not strict: an optional key
// may be left out, and `undefined` or `null` passes as a value.

// Fails to compile while EnvironmentConfig or one of its sections has an optional key.
type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false;
type RequiredSections<T> = { [K in keyof T]-?: Required<T[K]> };
const NO_OPTIONAL_KEY: Equal<EnvironmentConfig, RequiredSections<EnvironmentConfig>> = true;

// Fails to compile while a section of EnvironmentConfig is missing here or this list names one it does not have.
const SECTIONS = {
  walletFamilies: true,
  walletFeatures: true,
  walletLifetimes: true,
  walletLookups: true,
  walletNetworks: true,
} satisfies Record<keyof EnvironmentConfig, true>;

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

const MISSING = Symbol('missing');

function describeValue(value: unknown): string {
  if (value === MISSING) {
    return 'missing';
  }
  return value === undefined ? 'undefined' : JSON.stringify(value);
}

// Every key path whose value differs between the Staging and the Production configuration, with both values, e.g.
// "walletFeatures.ultra: stg=true, prd=false". It walks the union of the keys at every level, so a key that only one
// side has is a difference as well.
function differingSwitches(stg: object, prd: object, prefix = ''): string[] {
  const stgRecord = stg as Record<string, unknown>;
  const prdRecord = prd as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(stgRecord), ...Object.keys(prdRecord)])].sort();
  return keys.flatMap((key) => {
    const path = `${prefix}${key}`;
    const stgValue = Object.prototype.hasOwnProperty.call(stgRecord, key) ? stgRecord[key] : MISSING;
    const prdValue = Object.prototype.hasOwnProperty.call(prdRecord, key) ? prdRecord[key] : MISSING;
    // A section that only one side has lists each of its switches.
    const stgSection = stgValue === MISSING && isPlainObject(prdValue) ? {} : stgValue;
    const prdSection = prdValue === MISSING && isPlainObject(stgValue) ? {} : prdValue;
    if (isPlainObject(stgSection) && isPlainObject(prdSection)) {
      return differingSwitches(stgSection, prdSection, `${path}.`);
    }
    if (Object.is(stgValue, prdValue)) {
      return [];
    }
    return [`${path}: stg=${describeValue(stgValue)}, prd=${describeValue(prdValue)}`];
  });
}

const ROOT = resolve(__dirname, '..');
const CONFIG_DIRECTORY = join(ROOT, 'src/config/environments');

// The only modules that read the environment files; everything else asks them (CONTRIBUTING.md, "Feature
// configuration", point 4).
const ACCESSORS = [
  'src/config/wallet-families.ts',
  'src/config/wallet-features.ts',
  'src/config/wallet-lifetimes.ts',
  'src/config/wallet-lookups.ts',
  'src/config/wallet-networks.ts',
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

function isInside(path: string, directory: string): boolean {
  const rel = relative(directory, path);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

// The files a module specifier of a file names: imports, re-exports, `import()` and `require` with a literal path,
// relative or from the repository root (tsconfig.json sets `baseUrl` to it, so `src/...` compiles).
function importedPaths(path: string, text: string): string[] {
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"`]((?:\.|src\/)[^'"`$]*)['"`]/gm;
  return [...text.matchAll(pattern)].map(([, specifier]) =>
    specifier.startsWith('.') ? resolve(dirname(path), specifier) : resolve(ROOT, specifier),
  );
}

// The files outside src/config/environments/ that import a module inside it.
function configReaders(files: { path: string; text: string }[]): string[] {
  return files
    .filter(({ path }) => !isInside(path, CONFIG_DIRECTORY))
    .filter(({ path, text }) => importedPaths(path, text).some((imported) => isInside(imported, CONFIG_DIRECTORY)))
    .map(({ path }) => relative(ROOT, path))
    .sort();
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

  // The lifetimes are settings in seconds, not switches (CONTRIBUTING.md, "Feature configuration").
  it.each(WALLET_ENVIRONMENTS)('sets only boolean switches and lifetimes in seconds in %s', (environment) => {
    const { walletLifetimes, ...switches } = ENVIRONMENT_CONFIGS[environment];
    expect(keyPaths({ ...walletLifetimes })).toEqual([
      'keyProofChallengeSeconds: number',
      'keySetPaymentSeconds: number',
      'transactionConfirmationSeconds: number',
    ]);
    const paths = keyPaths(switches as unknown as Record<string, unknown>);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => !path.endsWith(': boolean'))).toEqual([]);
  });

  it('finds a switch that is not a boolean', () => {
    expect(keyPaths({ walletFamilies: { bitcoin: 'true' } })).toEqual(['walletFamilies.bitcoin: string']);
  });

  // That Staging and Production set every switch alike is defined in the A38 method:
  // https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches
  // Here (CONTRIBUTING.md, "Staging equals Production") the whole configuration objects are compared, so a switch or a
  // section added later is covered without a change here. There is no exception.
  it('sets every switch of stg to the value it has in prd', () => {
    expect(differingSwitches(StgEnvironment, PrdEnvironment)).toEqual([]);
  });

  it('selects the files stg.ts and prd.ts for stg and prd', () => {
    expect(ENVIRONMENT_CONFIGS.stg).toBe(StgEnvironment);
    expect(ENVIRONMENT_CONFIGS.prd).toBe(PrdEnvironment);
  });

  it('lists every switch that differs, with both values', () => {
    expect(
      differingSwitches(
        { walletFamilies: { bitcoin: true, spark: false }, walletFeatures: { ultra: true }, extra: { a: true } },
        { walletFamilies: { bitcoin: true, spark: true }, walletFeatures: { ultra: true, newOne: false } },
      ),
    ).toEqual([
      'extra.a: stg=true, prd=missing',
      'walletFamilies.spark: stg=false, prd=true',
      'walletFeatures.newOne: stg=missing, prd=false',
    ]);
    expect(differingSwitches({ walletLookups: { ens: false } }, { walletLookups: { ens: undefined } })).toEqual([
      'walletLookups.ens: stg=false, prd=undefined',
    ]);
    expect(differingSwitches({ walletFeatures: { ultra: true } }, { walletFeatures: true })).toEqual([
      'walletFeatures: stg={"ultra":true}, prd=true',
    ]);
    expect(differingSwitches(PrdEnvironment, PrdEnvironment)).toEqual([]);
  });

  it('reads the environment files only through the accessors', () => {
    const files = sourceFiles(join(ROOT, 'src')).map((path) => ({ path, text: readFileSync(path, 'utf8') }));
    expect(configReaders(files)).toEqual(ACCESSORS);
  });

  it('finds every kind of import of an environment file', () => {
    const at = (path: string, text: string) => ({ path: join(ROOT, path), text });
    expect(
      configReaders([
        at('src/a.ts', "import { ENVIRONMENT_CONFIGS } from './config/environments';"),
        at('src/b/b.ts', "export { PrdEnvironment } from '../config/environments/prd';"),
        at('src/c.ts', "const config = require('./config/environments/dev');"),
        at('src/d.ts', "const config = await import('./config/environments/stg');"),
        at('src/e.ts', "import './config/environments/loc';"),
        at('src/f/f.ts', "import { ENVIRONMENT_CONFIGS } from 'src/config/environments';"),
        at('src/g.ts', "import { readWalletFamilies } from './config/wallet-families';"),
        at('src/h.ts', "import { parseEnvironment } from 'src/config/environment';"),
        at('src/i.ts', 'const config = require(`./config/environments/prd`);'),
        at('src/config/environments/prd.ts', "import { EnvironmentConfig } from './environment-config';"),
      ]),
    ).toEqual(['src/a.ts', 'src/b/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f/f.ts', 'src/i.ts']);
  });
});
