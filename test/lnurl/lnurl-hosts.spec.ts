import { WALLET_ENVIRONMENTS } from '../../src/config/environment';
import { LNURL_HOSTS, LnurlHostList, parseLocalOrigins, publicLnurlHost } from '../../src/config/lnurl-hosts';

function connect(list: LnurlHostList, url: string): string | undefined {
  return list.listed(new URL(url))?.connect.toString();
}

describe('the LNURL host list', () => {
  it('names the DFX API of each environment and nothing on loc', () => {
    expect(LNURL_HOSTS).toEqual({
      prd: ['api.dfx.swiss'],
      stg: ['stg.api.dfx.swiss'],
      dev: ['dev.api.dfx.swiss'],
      loc: [],
    });
    expect(Object.keys(LNURL_HOSTS).sort()).toEqual([...WALLET_ENVIRONMENTS].sort());
    expect(Object.isFrozen(LNURL_HOSTS) && Object.isFrozen(LNURL_HOSTS.prd)).toBe(true);
  });

  it('lists exactly the host of its environment, on https and the default port', () => {
    const prd = LnurlHostList.forEnvironment('prd', undefined);
    const url = 'https://api.dfx.swiss/v1/lnurlp/pl_1?x=1';
    expect(prd.listed(new URL(url))).toEqual({ link: new URL(url), connect: new URL(url) });
    expect(connect(prd, 'https://API.DFX.SWISS/v1/lnurlp/pl_1')).toBe('https://api.dfx.swiss/v1/lnurlp/pl_1');
    expect(connect(prd, 'https://api.dfx.swiss:443/x')).toBe('https://api.dfx.swiss/x');
    for (const refused of [
      'http://api.dfx.swiss/x',
      'https://api.dfx.swiss:8443/x',
      'https://user:pw@api.dfx.swiss/x',
      'https://user@api.dfx.swiss/x',
      'https://dev.api.dfx.swiss/x',
      'https://evil-api.dfx.swiss/x',
      'https://api.dfx.swiss.evil.example/x',
      'https://api.dfx.swiss./x',
      'https://dfx.swiss/x',
    ]) {
      expect(connect(prd, refused)).toBeUndefined();
    }
    expect(connect(LnurlHostList.forEnvironment('dev', undefined), 'https://dev.api.dfx.swiss/x')).toBe(
      'https://dev.api.dfx.swiss/x',
    );
    expect(connect(LnurlHostList.forEnvironment('stg', ''), 'https://api.dfx.swiss/x')).toBeUndefined();
    expect(connect(LnurlHostList.forEnvironment('loc', undefined), 'https://api.dfx.swiss/x')).toBeUndefined();
  });

  // Owner decision D2: third-party LNURL servers are reached as well, by public name over https on the default port.
  it('reaches a listed host as DFX and a public third-party host as not DFX, nothing else', () => {
    const prd = LnurlHostList.forEnvironment('prd', undefined);
    const url = (text: string) => new URL(text);
    expect(prd.reachable(url('https://api.dfx.swiss/v1/lnurlp/pl_1'))).toEqual({
      link: url('https://api.dfx.swiss/v1/lnurlp/pl_1'),
      connect: url('https://api.dfx.swiss/v1/lnurlp/pl_1'),
      dfx: true,
    });
    for (const third of [
      'https://pay.example.com/.well-known/lnurlp/alice',
      'https://dev.api.dfx.swiss/v1/lnurlp/pl_1',
      'https://xn--bcher-kva.example/x',
      'https://a.b.c.example.org:443/x',
    ]) {
      expect(prd.reachable(url(third))).toEqual({ link: url(third), connect: url(third), dfx: false });
    }
    for (const refused of [
      'http://pay.example.com/x',
      'https://pay.example.com:8443/x',
      'https://u@pay.example.com/x',
      'https://u:p@pay.example.com/x',
      'https://1.1.1.1/x',
      'https://[2606:4700::1111]/x',
      'https://localhost/x',
      'https://wallet/x',
      'https://printer.local/x',
      'https://api.svc.internal/x',
      'https://a.localhost/x',
      'https://router.home.arpa/x',
      'https://nas.lan/x',
    ]) {
      expect([refused, prd.reachable(url(refused))]).toEqual([refused, undefined]);
    }
    const loc = LnurlHostList.forEnvironment('loc', 'http://localhost:3000=http://api:3000');
    expect(loc.reachable(url('http://localhost:3000/v1/lnurlp/pl_1'))).toMatchObject({ dfx: true });
  });

  it('takes a public name only: two labels at least, no number as the top label, no local name', () => {
    for (const name of ['pay.example.com', 'PAY.Example.COM', 'example.com.', 'a-b.example', 'xn--bcher-kva.ch']) {
      expect([name, publicLnurlHost(name)]).toEqual([name, true]);
    }
    for (const name of [
      'example',
      'localhost',
      'LOCALHOST.',
      'a.localhost',
      'printer.local',
      'svc.internal',
      'x.intranet',
      'nas.lan',
      'pc.home',
      'mail.corp',
      'router.home.arpa',
      '10.0.0.1',
      '1.2.3.4',
      '[::1]',
      '-a.example',
      'a-.example',
      'a..example',
      'a_b.example',
      `${'a'.repeat(64)}.example`,
      '',
    ]) {
      expect([name, publicLnurlHost(name)]).toEqual([name, false]);
    }
  });

  it('maps a local origin to the origin to connect to, only on loc', () => {
    const loc = LnurlHostList.forEnvironment(
      'loc',
      ' http://localhost:3000=http://api:3000 , https://a.test=http://b ',
    );
    expect(loc.listed(new URL('http://localhost:3000/v1/lnurlp/pl_1?timeout=0'))).toEqual({
      link: new URL('http://localhost:3000/v1/lnurlp/pl_1?timeout=0'),
      connect: new URL('http://api:3000/v1/lnurlp/pl_1?timeout=0'),
    });
    expect(connect(loc, 'https://a.test/x')).toBe('http://b/x');
    for (const refused of [
      'http://localhost:3001/x',
      'https://localhost:3000/x',
      'http://localhost/x',
      'http://u@localhost:3000/x',
    ]) {
      expect(connect(loc, refused)).toBeUndefined();
    }
    for (const environment of ['prd', 'stg', 'dev'] as const) {
      expect(() => LnurlHostList.forEnvironment(environment, 'http://localhost:3000=http://api:3000')).toThrow(
        'LNURL_LOCAL_ORIGINS is accepted only on loc',
      );
    }
  });

  it('stops the start for a malformed local pair', () => {
    for (const raw of [
      'http://localhost:3000',
      'http://localhost:3000=http://api:3000=x',
      'http://localhost:3000/v1=http://api:3000',
      'ftp://a=http://b',
      'http://a=ftp://b',
      'http://u:p@a=http://b',
      'not a url=http://b',
      'http://a=',
    ]) {
      expect(() => parseLocalOrigins(raw, 'loc')).toThrow('LNURL_LOCAL_ORIGINS must be pairs');
    }
    expect(parseLocalOrigins('   ', 'prd').size).toBe(0);
    expect(connect(new LnurlHostList(['pay.example']), 'https://pay.example/x')).toBe('https://pay.example/x');
    expect(parseLocalOrigins('http://a/=http://b/', 'loc').get('http://a')?.toString()).toBe('http://b/');
  });
});
