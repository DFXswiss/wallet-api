import {
  OPEN_CRYPTO_PAY_TARGET_PATTERN,
  decodeLnurl,
  dfxCallbackPath,
  dfxLnurlpPath,
  dfxTargetEnabled,
  lnurlpId,
  openCryptoPayTarget,
  readLnurlTarget,
} from '../../src/lnurl/lnurl-target';
import { bech32Encode } from '../spark/bolt11.fixtures';
import { LINK, LINK_ID, bytesToWords, encodeLnurl } from './lnurl.fixtures';

function target(raw: string) {
  const read = readLnurlTarget(raw);
  if (!read || !('target' in read)) {
    throw new Error(`no target: ${raw}`);
  }
  return { ...read.target, url: read.target.url.toString() };
}

describe('the LNURL decoder', () => {
  it('decodes the LNURL of a DFX payment link in upper and lower case', () => {
    const lnurl = encodeLnurl(LINK);
    expect(decodeLnurl(lnurl)?.toString()).toBe(LINK);
    expect(decodeLnurl(lnurl.toLowerCase())?.toString()).toBe(LINK);
  });

  it('decodes the example of LUD-01', () => {
    const example =
      'LNURL1DP68GURN8GHJ7UM9WFMXJCM99E3K7MF0V9CXJ0M385EKVCENXC6R2C35XVUKXEFCV5MKVV34X5EKZD3EV56NYD3HXQURZEPEXEJXXEPNXSCRVWFNV9NXZCN9XQ6XYEFHVGCXXCMYXYMNSERXFQ5FNS';
    expect(decodeLnurl(example)?.toString()).toBe(
      'https://service.com/api?q=3fc3645b439ce8e7f2553a69e5267081d96dcd340693afabe04be7b0ccd178df',
    );
  });

  it.each([
    ['mixed case', `${encodeLnurl(LINK).slice(0, 10)}${encodeLnurl(LINK).slice(10).toLowerCase()}`],
    ['a broken checksum', `${encodeLnurl(LINK).slice(0, -1)}Q`],
    ['another prefix', bech32Encode('lnurx', bytesToWords(new TextEncoder().encode(LINK)))],
    ['too short', bech32Encode('lnurl', [])],
    ['no URL inside', bech32Encode('lnurl', bytesToWords(new TextEncoder().encode('not a url')))],
    ['another scheme inside', bech32Encode('lnurl', bytesToWords(new TextEncoder().encode('ftp://api.dfx.swiss/x')))],
    // Five bits of padding: one word more than the bytes need.
    ['too much padding', bech32Encode('lnurl', [...bytesToWords(new TextEncoder().encode(LINK)), 0])],
    // The last word of `https://a.b/` carries padding bits; one of them set.
    [
      'padding bits set',
      bech32Encode(
        'lnurl',
        bytesToWords(new TextEncoder().encode('https://a.b/')).map((w, i, all) => (i === all.length - 1 ? w | 1 : w)),
      ),
    ],
  ])('refuses %s', (_name, lnurl) => {
    expect(decodeLnurl(lnurl)).toBeUndefined();
  });
});

describe('LNURL targets', () => {
  it('reads an LNURL, with or without lightning:, as an LNURL-pay of its URL', () => {
    const lnurl = encodeLnurl(LINK);
    for (const text of [lnurl, ` lightning:${lnurl}\n`, `LIGHTNING:${lnurl.toLowerCase()}`]) {
      expect(target(text)).toEqual({ kind: 'lnurlPay', url: LINK });
    }
  });

  it('reads the DFX payment page and any link with an LNURL in its lightning parameter', () => {
    const lnurl = encodeLnurl(LINK);
    expect(target(`https://app.dfx.swiss/pl?lightning=${lnurl}`)).toEqual({ kind: 'lnurlPay', url: LINK });
    expect(target(`https://example.org/redeem?id=1&lightning=${lnurl.toLowerCase()}`)).toEqual({
      kind: 'lnurlPay',
      url: LINK,
    });
    expect(readLnurlTarget('https://app.dfx.swiss/pl?lightning=lnurl1broken')).toEqual({ refused: 'malformed' });
    expect(readLnurlTarget('https://app.dfx.swiss/pl?lightning=lnbc1abc')).toEqual({ refused: 'malformed' });
  });

  it('reads the DFX API payment-link URLs and nothing else as a plain URL', () => {
    for (const url of [
      LINK,
      'https://api.dfx.swiss/v1/plp?r=Coffeeshop&a=4.50&m=INV-1001',
      'https://api.dfx.swiss/v1/paymentLink/payment?route=Coffeeshop&message=INV-1001&amount=4.50',
    ]) {
      expect(target(url)).toEqual({ kind: 'lnurlPay', url });
    }
    for (const url of [
      'https://api.dfx.swiss/v1/lnurlp/cb/pl_1',
      'https://api.dfx.swiss/v1/lnurlp/',
      'https://api.dfx.swiss/v2/plp',
      'https://api.dfx.swiss/v1/plp/x',
      'https://example.org/',
      'http//api.dfx.swiss/v1/plp',
      'https://',
    ]) {
      expect(readLnurlTarget(url)).toBeUndefined();
    }
  });

  it('reads an lnurlp:// URI as the https URL of LUD-17', () => {
    expect(target('lnurlp://api.dfx.swiss/v1/lnurlp/pl_1')).toEqual({
      kind: 'lnurlPay',
      url: 'https://api.dfx.swiss/v1/lnurlp/pl_1',
    });
    expect(target('LNURLP://api.dfx.swiss/x')).toEqual({ kind: 'lnurlPay', url: 'https://api.dfx.swiss/x' });
    expect(readLnurlTarget('lnurlp://')).toEqual({ refused: 'malformed' });
  });

  it('reads a Lightning address as the well-known URL of LUD-16, in lower case', () => {
    expect(target('Alice.B+tip@Pay.Example.COM')).toEqual({
      kind: 'lightningAddress',
      url: 'https://pay.example.com/.well-known/lnurlp/alice.b+tip',
      address: 'alice.b+tip@pay.example.com',
    });
    expect(target('lightning:bob@dfx.swiss').address).toBe('bob@dfx.swiss');
    for (const text of ['bob@localhost', 'b ob@dfx.swiss', '@dfx.swiss', 'bob@dfx..swiss']) {
      expect(readLnurlTarget(text)).toBeUndefined();
    }
  });

  it('refuses LNURL-withdraw, -auth and -channel as not payable', () => {
    for (const text of [
      'lnurlw://api.dfx.swiss/withdraw',
      'LNURLW://x.example/w',
      'keyauth://x.example/login?k1=00',
      'lnurlc://x.example/c',
      encodeLnurl('https://x.example/w?tag=withdrawRequest&k1=00'),
      encodeLnurl('https://x.example/l?tag=login&k1=00'),
      encodeLnurl('https://x.example/c?tag=channelRequest'),
      'lnurlp://x.example/w?tag=withdrawRequest',
      `https://app.dfx.swiss/pl?lightning=${encodeLnurl('https://x.example/w?tag=withdrawRequest')}`,
    ]) {
      expect(readLnurlTarget(text)).toEqual({ refused: 'notPay' });
    }
    // Another tag is no reason to refuse: the pay request's own tag decides later.
    expect(target(encodeLnurl('https://x.example/p?tag=payRequest'))).toMatchObject({ kind: 'lnurlPay' });
  });

  it('answers a broken LNURL as malformed and other text as no target', () => {
    expect(readLnurlTarget(`lnurl1${'dp68gurn8ghj7'.repeat(8)}`)).toEqual({ refused: 'malformed' });
    for (const text of ['', 'bc1qexample', 'lnbc1abc', 'hello world']) {
      expect(readLnurlTarget(text)).toBeUndefined();
    }
  });

  it('reads the DFX id of a pay request and of its callback', () => {
    expect(lnurlpId(new URL(LINK))).toBe(LINK_ID);
    expect(lnurlpId(new URL(`https://api.dfx.swiss/v1/lnurlp/cb/${LINK_ID}`))).toBe(LINK_ID);
    expect(lnurlpId(new URL('https://api.dfx.swiss/v1/lnurlp/cb/'))).toBeUndefined();
    expect(lnurlpId(new URL('https://api.dfx.swiss/v1/xlnurlp/pl_1'))).toBeUndefined();
    expect(lnurlpId(new URL('https://api.dfx.swiss/v1/plp?r=x'))).toBeUndefined();
    expect(lnurlpId(new URL('https://api.dfx.swiss/v1/lnurlp/a/b/c'))).toBeUndefined();
  });

  it('tells an OpenCryptoPay link from a Lightning deposit by the URL alone, and asks the switch of each', () => {
    for (const [path, openCryptoPay] of [
      [`/v1/lnurlp/${LINK_ID}`, true],
      ['/v1/lnurlp/plp_1', true],
      ['/v1/plp?r=1&a=2', true],
      ['/v1/paymentLink/payment?routeId=1', true],
      ['/v1/lnurlp/deposit1', false],
      // An id that only looks similar is a deposit id for the DFX API.
      ['/v1/lnurlp/pl_', false],
      ['/v1/lnurlp/pl1', false],
      ['/v1/lnurlp/plq_1', false],
      ['/v1/lnurlp/xpl_1', false],
      [`/v1/lnurlp/cb/${LINK_ID}`, false],
    ] as const) {
      const url = new URL(path, 'https://api.dfx.swiss');
      expect([path, openCryptoPayTarget(url)]).toEqual([path, openCryptoPay]);
      expect(dfxTargetEnabled(url, { openCryptoPay: true, lnurl: false })).toBe(openCryptoPay);
      expect(dfxTargetEnabled(url, { openCryptoPay: false, lnurl: true })).toBe(!openCryptoPay);
    }
  });

  it('has a pattern for the stored target that says the same as the URL', () => {
    const pattern = new RegExp(OPEN_CRYPTO_PAY_TARGET_PATTERN);
    for (const path of [
      `/v1/lnurlp/${LINK_ID}`,
      `/v1/lnurlp/${LINK_ID}?x=1#y`,
      '/v1/plp',
      '/v1/plp?r=1&a=2',
      '/v1/plp#x',
      '/v1/plp/x',
      '/v1/plpx',
      '/v1/paymentLink/payment?routeId=1',
      '/v1/lnurlp/deposit1',
      '/v1/lnurlp/deposit1?next=/v1/plp',
      '/x/v1/plp',
      '/?https://api.dfx.swiss/v1/plp',
      '/.well-known/lnurlp/pl_1',
      `/v1/lnurlp/cb/${LINK_ID}`,
    ]) {
      for (const origin of ['https://api.dfx.swiss', 'http://localhost:3000']) {
        const url = new URL(path, origin);
        expect([url.toString(), pattern.test(url.toString())]).toEqual([url.toString(), openCryptoPayTarget(url)]);
      }
    }
  });

  it('takes only /v1/lnurlp/cb/<id> as a callback path, while the public lnurlp routes also hold the pay requests', () => {
    expect(dfxCallbackPath(`/v1/lnurlp/cb/${LINK_ID}`)).toBe(true);
    for (const path of [
      `/v1/lnurlp/${LINK_ID}`,
      '/v1/plp',
      '/v1/paymentLink/payment',
      '/v1/lnurlp/cb/',
      '/v1/lnurlp/cb/pl_1/x',
      '/lnurlp/cb/pl_1',
      '/v1/lnurlp/wait/pl_1',
    ]) {
      expect([path, dfxCallbackPath(path)]).toEqual([path, false]);
    }
    for (const path of [`/v1/lnurlp/${LINK_ID}`, '/v1/plp', '/v1/paymentLink/payment', `/v1/lnurlp/cb/${LINK_ID}`]) {
      expect([path, dfxLnurlpPath(path)]).toEqual([path, true]);
    }
  });
});
