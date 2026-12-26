import { readFileSync } from 'fs';
import { join } from 'path';
import { MAX_WALK_HEX_CHARS, MAX_WALK_LOOKUPS, MAX_WALK_UNCONFIRMED } from '../src/bitcoin/bitcoin-send.store';

// README.md, "Speed up a transaction": the bounds of the walk of `POST account` (feature `bitcoinSpeedUp`) are named
// with their values, and the sentence on when they are reached repeats them. Each number must be the constant's.
function boundsPassage(): string {
  const readme = readFileSync(join(__dirname, '..', 'README.md'), 'utf8');
  const start = readme.indexOf('`POST account` reads the ancestors of all these rows in one walk');
  if (start < 0) throw new Error('README.md, "Speed up a transaction": no passage on the bounds of the walk');
  return readme.slice(start, readme.indexOf('Figures: `test/send/bitcoin-speed-up-volume.db-spec.ts`', start));
}

/** The number of `pattern`'s first group in the passage, without its thousands separators. */
function numberOf(pattern: RegExp): number {
  const match = pattern.exec(boundsPassage().replace(/\s+/g, ' '));
  if (!match) throw new Error(`README.md, "Speed up a transaction": no ${pattern}`);
  return Number(match[1].replace(/,/g, ''));
}

describe('README passage on the bounds of the walk of POST account', () => {
  it('names MAX_WALK_UNCONFIRMED with its value, also where it says when the bound is reached', () => {
    expect([
      numberOf(/at most ([\d,]+) unconfirmed transactions read \(`MAX_WALK_UNCONFIRMED`\)/),
      numberOf(/more than ([\d,]+) unconfirmed ancestors/),
    ]).toEqual([MAX_WALK_UNCONFIRMED, MAX_WALK_UNCONFIRMED]);
  });

  it('names MAX_WALK_HEX_CHARS with its value and as kB, also where it says when the bound is reached', () => {
    expect([
      numberOf(/\(`MAX_WALK_HEX_CHARS`, ([\d,]+) hex characters\)/),
      numberOf(/([\d,]+) kB of them \(`MAX_WALK_HEX_CHARS`/) * 2_000,
      numberOf(/or ([\d,]+) kB of them together/) * 2_000,
    ]).toEqual([MAX_WALK_HEX_CHARS, MAX_WALK_HEX_CHARS, MAX_WALK_HEX_CHARS]);
  });

  it('names MAX_WALK_LOOKUPS with its value, also where it says when the bound is reached', () => {
    expect([
      numberOf(/at most ([\d,]+) transactions looked up \(`MAX_WALK_LOOKUPS`\)/),
      numberOf(/look up more than ([\d,]+) transactions/),
    ]).toEqual([MAX_WALK_LOOKUPS, MAX_WALK_LOOKUPS]);
  });
});
