import { LNURL_TARGET_MAX_LENGTH, lnurlTargetFits, readLnurlTarget } from '../../src/lnurl/lnurl-target';
import { LINK, encodeLnurl } from './lnurl.fixtures';

describe('an LNURL target the wallet cannot hold', () => {
  it('reads a Lightning address whose last label is a number as malformed, never throwing', () => {
    for (const raw of ['a@b.7', 'user@example.999', 'lightning:x@y.0x1', 'shop@merchant.0x10']) {
      expect([raw, readLnurlTarget(raw)]).toEqual([raw, { refused: 'malformed' }]);
    }
    // A last label with a letter is a name, as before.
    expect(readLnurlTarget('a@b.7a')).toMatchObject({ target: { kind: 'lightningAddress', address: 'a@b.7a' } });
  });

  it('reads a target whose stored form, the percent-encoded URL, is longer than a lookup holds as malformed', () => {
    const long = `${LINK}?x=${'ä'.repeat(700)}`;
    expect(long.length).toBeLessThan(LNURL_TARGET_MAX_LENGTH);
    for (const raw of [long, encodeLnurl(long), long.replace('https://', 'lnurlp://')]) {
      expect(readLnurlTarget(raw)).toEqual({ refused: 'malformed' });
    }
    const fits = `${LINK}?x=${'a'.repeat(LNURL_TARGET_MAX_LENGTH - LINK.length - 3)}`;
    expect(readLnurlTarget(fits)).toMatchObject({ target: { kind: 'lnurlPay' } });
    expect(readLnurlTarget(`${fits}a`)).toEqual({ refused: 'malformed' });
    expect(lnurlTargetFits({ kind: 'lnurlPay', url: new URL(fits) })).toBe(true);
    expect(
      lnurlTargetFits({
        kind: 'lightningAddress',
        url: new URL('https://example.com/.well-known/lnurlp/a'),
        address: 'a'.repeat(LNURL_TARGET_MAX_LENGTH + 1),
      }),
    ).toBe(false);
  });
});
