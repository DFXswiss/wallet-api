import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { WAYSTONE_DRAFTS, WAYSTONE_GENESIS_HASH } from '../../src/waystone/drafts';

const ROOT = join(__dirname, '../..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const markdownBelow = (folder: string) =>
  readdirSync(join(ROOT, folder), { encoding: 'utf8', recursive: true })
    .filter((path) => path.endsWith('.md'))
    .map((path) => join(folder, path));

/** waystoneinfo/waystone.info alone defines the standard: the documents link to it and repeat none of its pins. */
describe('the documents of the Waystone experiment', () => {
  const pins = [...Object.values(WAYSTONE_DRAFTS).map((draft) => draft.commit), WAYSTONE_GENESIS_HASH];
  const documents = ['README.md', ...markdownBelow('docs'), ...markdownBelow('test/waystone')].filter((path) =>
    read(path).includes('Waystone'),
  );

  it('are found', () => {
    expect(documents).toEqual(
      expect.arrayContaining([
        'README.md',
        'docs/sync-service.md',
        'docs/waystone-rules.md',
        'test/waystone/vectors/README.md',
      ]),
    );
  });

  it.each(documents)('%s links to the standard and pins no draft and no chain', (path) => {
    const text = read(path);
    expect(text).toContain('https://waystone.info/standard/');
    expect(pins.filter((pin) => text.includes(pin))).toEqual([]);
  });
});
