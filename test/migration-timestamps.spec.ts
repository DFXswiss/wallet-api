import { readdirSync } from 'fs';
import { join } from 'path';
import { DataSource, MigrationInterface } from 'typeorm';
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

type MigrationClass = new () => MigrationInterface;

/** The name TypeORM 0.3 orders and records a migration by: the `name` of its instance, else the name of its class. */
function typeormName(migration: MigrationClass): string {
  return new migration().name || migration.name;
}

/** The migrations whose TypeORM name is not the name of their class. */
function renamed(migrations: readonly MigrationClass[]): string[] {
  return migrations
    .filter((migration) => typeormName(migration) !== migration.name)
    .map((migration) => `${migration.name}: ${typeormName(migration)}`);
}

/** A migration's name: its title, then its 13-digit timestamp. */
const CLASS_NAME = /^(?<title>[A-Za-z0-9]+?)(?<timestamp>\d{13})$/;

const registered = WALLET_MIGRATIONS.map((migration) => parse(typeormName(migration), CLASS_NAME));
const files = readdirSync(join(__dirname, '..', 'src', 'migrations'))
  .filter((file) => file.endsWith('.ts'))
  .map((file) => parse(file, /^(?<timestamp>\d{13})-(?<title>[A-Za-z0-9]+)\.ts$/));

describe('migration timestamps', () => {
  it('gives every registered migration the name of its class', () => {
    expect(renamed(WALLET_MIGRATIONS)).toEqual([]);
  });

  it('gives every registered migration its own timestamp, apart from the deployed pairs', () => {
    expect(shared(registered)).toEqual([]);
  });

  it('gives every file in src/migrations its own timestamp, apart from the deployed pairs', () => {
    expect(shared(files)).toEqual([]);
  });

  it('registers the migrations in ascending timestamp order', () => {
    const timestamps = registered.map(({ timestamp }) => timestamp);
    expect(timestamps).toEqual([...timestamps].sort());
  });

  // wallet-api loads the folder (`src/app.module.ts`), and TypeORM calls every function its files export with `new`. One
  // that cannot be called so, as an async function, keeps the service from starting.
  it('lets TypeORM load every file in src/migrations, as the start of wallet-api does', async () => {
    const source = new DataSource({
      type: 'postgres',
      migrations: [join(__dirname, '..', 'src', 'migrations', '*{.ts,.js}')],
    });
    // What `initialize` does before it uses the connection.
    await source['buildMetadatas']();
    const loaded = source.migrations.map(({ name }) => name);
    expect(loaded).toEqual(expect.arrayContaining(WALLET_MIGRATIONS.map(typeormName)));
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

  it('finds a migration whose instance name carries another timestamp than its class', () => {
    class Other1799999999999 implements MigrationInterface {
      name = 'Other1799240000000';
      async up(): Promise<void> {
        // never run
      }
      async down(): Promise<void> {
        // never run
      }
    }
    expect(renamed([Other1799999999999])).toEqual(['Other1799999999999: Other1799240000000']);
    const withOther = [...registered, parse(typeormName(Other1799999999999), CLASS_NAME)];
    expect(shared(withOther)).toEqual(['1799240000000: Other, SparkLightningAddress, WaystoneRegtest']);
  });
});
