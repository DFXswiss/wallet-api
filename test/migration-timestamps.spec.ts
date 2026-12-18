import { readdirSync } from 'fs';
import { join } from 'path';
import { WALLET_MIGRATIONS } from '../src/database/migrations';

// TypeORM orders migrations by the timestamp at the end of their name, so two migrations with one timestamp have no
// defined order. These pairs already share one and have run in a deployed environment; TypeORM knows a migration that
// ran by its name, so renaming one would run it again. They stay as they are, and no other migration may join them.
const DEPLOYED_SHARED_TIMESTAMPS: ReadonlyMap<string, readonly string[]> = new Map([
  ['1799170000000', ['FractionalFeeRate', 'WalletSettingsNames']],
  // Owner decision of 2026-12-18: SparkLightningAddress keeps its name, it already ran on DEV.
  ['1799240000000', ['SparkLightningAddress', 'WaystoneRegtest']],
]);

type Migration = { timestamp: string; title: string };

function parse(text: string, pattern: RegExp): Migration {
  const groups = pattern.exec(text)?.groups;
  if (!groups) throw new Error(`no migration timestamp in ${text}`);
  return { title: groups.title, timestamp: groups.timestamp };
}

/** The timestamps used by more than one migration, apart from the deployed pairs above. */
function shared(migrations: Migration[]): string[] {
  const byTimestamp = new Map<string, string[]>();
  for (const { timestamp, title } of migrations) {
    byTimestamp.set(timestamp, [...(byTimestamp.get(timestamp) ?? []), title]);
  }
  return [...byTimestamp]
    .filter(([timestamp, titles]) => {
      if (titles.length < 2) return false;
      const allowed = DEPLOYED_SHARED_TIMESTAMPS.get(timestamp);
      return !allowed || [...titles].sort().join() !== [...allowed].sort().join();
    })
    .map(([timestamp, titles]) => `${timestamp}: ${[...titles].sort().join(', ')}`)
    .sort();
}

const registered = WALLET_MIGRATIONS.map((migration) =>
  parse(migration.name, /^(?<title>[A-Za-z0-9]+?)(?<timestamp>\d{13})$/),
);
const files = readdirSync(join(__dirname, '..', 'src', 'migrations'))
  .filter((file) => file.endsWith('.ts'))
  .map((file) => parse(file, /^(?<timestamp>\d{13})-(?<title>[A-Za-z0-9]+)\.ts$/));

describe('migration timestamps', () => {
  it('gives every registered migration its own timestamp', () => {
    expect(shared(registered)).toEqual([]);
  });

  it('gives every file in src/migrations its own timestamp', () => {
    expect(shared(files)).toEqual([]);
  });

  it('registers the migrations in ascending timestamp order', () => {
    const timestamps = registered.map(({ timestamp }) => timestamp);
    expect(timestamps).toEqual([...timestamps].sort());
  });

  it('finds a timestamp that two migrations share', () => {
    const twice = [
      { timestamp: '1799999999999', title: 'One' },
      { timestamp: '1799999999999', title: 'Two' },
    ];
    expect(shared(twice)).toEqual(['1799999999999: One, Two']);
  });

  it('finds a third migration at a deployed shared timestamp', () => {
    const third = [
      { timestamp: '1799240000000', title: 'SparkLightningAddress' },
      { timestamp: '1799240000000', title: 'WaystoneRegtest' },
      { timestamp: '1799240000000', title: 'Other' },
    ];
    expect(shared(third)).toEqual(['1799240000000: Other, SparkLightningAddress, WaystoneRegtest']);
  });
});
