import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WAYSTONE_DRAFTS, WAYSTONE_GENESIS_HASH } from '../../src/waystone/drafts';

/** waystoneinfo/waystone.info alone defines the standard: the documents link to it and repeat none of its pins. */
describe('the documents of the Waystone experiment', () => {
  const pins = [...Object.values(WAYSTONE_DRAFTS).map((draft) => draft.commit), WAYSTONE_GENESIS_HASH];

  it.each(['README.md', 'docs/sync-service.md', 'docs/waystone-rules.md'])(
    '%s links to the standard and pins no draft and no chain',
    (path) => {
      const text = readFileSync(join(__dirname, '../..', path), 'utf8');
      expect(text).toContain('https://waystone.info/standard/');
      expect(pins.filter((pin) => text.includes(pin))).toEqual([]);
    },
  );
});
