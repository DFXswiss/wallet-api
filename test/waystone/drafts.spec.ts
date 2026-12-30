import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WAYSTONE_DRAFTS, WAYSTONE_GENESIS_HASH, WAYSTONE_RULES_VERSION } from '../../src/waystone/drafts';

/** docs/waystone-rules.md pins the drafts and the generation for the reader, `drafts.ts` for the code: both the same. */
describe('the pinned drafts', () => {
  const document = readFileSync(join(__dirname, '../../docs/waystone-rules.md'), 'utf8');
  const rows = document
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim().replace(/`/g, '')),
    );

  it('are the four commits of the table "Sources", and no other', () => {
    const commits = rows.filter((row) => row.length === 4 && /^[0-9a-f]{40}$/.test(row[2]));
    expect(commits.map(([, repository, commit, file]) => ({ repository, commit, file }))).toEqual(
      Object.values(WAYSTONE_DRAFTS),
    );
  });

  it('are the rules of the last generation of the table "Generations", with its genesis block', () => {
    const generations = rows.filter((row) => row.length === 3 && /^[0-9]+$/.test(row[0]));
    expect(generations.map(([generation]) => Number(generation))).toEqual([1, 2, WAYSTONE_RULES_VERSION]);
    expect(generations[2][2]).toContain(WAYSTONE_GENESIS_HASH);
    expect(generations.slice(0, 2).join(' ')).not.toContain(WAYSTONE_GENESIS_HASH);
  });
});
