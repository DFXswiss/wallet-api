import { readdirSync } from 'fs';
import { join } from 'path';
import { WALLET_MIGRATIONS } from '../src/database/migrations';

// Timestamps that two released migrations already share (FractionalFeeRate and WalletSettingsNames); a released
// migration is never renamed, so only these may repeat. Every other timestamp belongs to exactly one migration.
const RELEASED_SHARED_TIMESTAMPS: ReadonlySet<string> = new Set(['1799170000000']);

function repeated(timestamps: string[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const timestamp of timestamps) {
    if (seen.has(timestamp) && !RELEASED_SHARED_TIMESTAMPS.has(timestamp)) twice.add(timestamp);
    seen.add(timestamp);
  }
  return [...twice].sort();
}

function timestampOf(text: string, pattern: RegExp): string {
  const match = pattern.exec(text);
  if (!match) throw new Error(`no timestamp in ${text}`);
  return match[1];
}

describe('migration timestamps', () => {
  const registered = WALLET_MIGRATIONS.map((migration) => timestampOf(migration.name, /(\d{13})$/));

  it('gives every registered migration its own timestamp', () => {
    expect(repeated(registered)).toEqual([]);
  });

  it('gives every file in src/migrations its own timestamp', () => {
    const files = readdirSync(join(__dirname, '..', 'src', 'migrations')).filter((file) => file.endsWith('.ts'));
    expect(repeated(files.map((file) => timestampOf(file, /^(\d{13})-/)))).toEqual([]);
  });

  it('registers the migrations in ascending timestamp order', () => {
    expect(registered).toEqual([...registered].sort());
  });
});
