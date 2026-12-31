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
    expect(connect(prd, 'https://api.dfx.swiss:443/v1/lnurlp/pl_1')).toBe('https://api.dfx.swiss/v1/lnurlp/pl_1');
    for (const refused of [
      'http://api.dfx.swiss/v1/lnurlp/pl_1',
      'https://api.dfx.swiss:8443/v1/lnurlp/pl_1',
      'https://user:pw@api.dfx.swiss/v1/lnurlp/pl_1',
      'https://user@api.dfx.swiss/v1/lnurlp/pl_1',
      'https://dev.api.dfx.swiss/v1/lnurlp/pl_1',
      'https://evil-api.dfx.swiss/v1/lnurlp/pl_1',
      'https://api.dfx.swiss.evil.example/v1/lnurlp/pl_1',
      'https://api.dfx.swiss../v1/lnurlp/pl_1',
      'https://dfx.swiss/v1/lnurlp/pl_1',
    ]) {
      expect(connect(prd, refused)).toBeUndefined();
    }
    expect(connect(LnurlHostList.forEnvironment('dev', undefined), 'https://dev.api.dfx.swiss/v1/lnurlp/pl_1')).toBe(
      'https://dev.api.dfx.swiss/v1/lnurlp/pl_1',
    );
    expect(connect(LnurlHostList.forEnvironment('stg', ''), 'https://api.dfx.swiss/v1/lnurlp/pl_1')).toBeUndefined();
    expect(
      connect(LnurlHostList.forEnvironment('loc', undefined), 'https://api.dfx.swiss/v1/lnurlp/pl_1'),
    ).toBeUndefined();
  });

  it('takes a listed host named with one trailing dot as the listed host, reached by its listed name', () => {
    const prd = LnurlHostList.forEnvironment('prd', undefined);
    const dotted = new URL('https://api.dfx.swiss./v1/lnurlp/pl_1?x=1');
    expect(prd.listed(dotted)).toEqual({ link: dotted, connect: new URL('https://api.dfx.swiss/v1/lnurlp/pl_1?x=1') });
    expect(prd.reachable(dotted)).toMatchObject({ dfx: true });
    expect(connect(prd, 'https://API.DFX.SWISS./v1/lnurlp/cb/pl_1')).toBe('https://api.dfx.swiss/v1/lnurlp/cb/pl_1');
    // Any other path of the dotted host is refused like that of the host itself: never a third-party server.
    for (const other of ['https://api.dfx.swiss./v1/auth', 'https://api.dfx.swiss./.well-known/lnurlp/alice']) {
      expect(prd.listed(new URL(other))).toBeUndefined();
      expect(prd.reachable(new URL(other))).toBeUndefined();
    }
    // A local origin named with the dot is the local origin (loc only).
    const loc = LnurlHostList.forEnvironment('loc', 'http://localhost:3000=http://api:3000');
    expect(connect(loc, 'http://localhost.:3000/v1/lnurlp/pl_1')).toBe('http://api:3000/v1/lnurlp/pl_1');
    expect(loc.reachable(new URL('https://localhost.:3000/v1/auth'))).toBeUndefined();
  });

  it('requests a listed host only on its public lnurlp routes: a pay request and its callback', () => {
    const prd = LnurlHostList.forEnvironment('prd', undefined);
    for (const path of [
      '/v1/lnurlp/pl_1',
      '/v1/lnurlp/plp_2?timeout=0',
      '/v1/lnurlp/cb/pl_1?amount=1000&quote=q',
      '/v1/plp?lightning=x',
      '/v1/paymentLink/payment?routeId=1&externalId=a',
    ]) {
      expect([path, connect(prd, `https://api.dfx.swiss${path}`)]).toEqual([path, `https://api.dfx.swiss${path}`]);
    }
    // Every other path of the same host is neither requested nor handed to the device as a third-party server: no API
    // route (with or without a login), no Lightning address (the DFX API has none), no wait route, no lookalike.
    for (const path of [
      '/',
      '/x',
      '/v1/auth',
      '/v1/user',
      '/v1/lnurlp/wait/pl_1',
      '/v1/lnurlp/cb/pl_1/x',
      '/v1/lnurlp/pl_1/x',
      '/v1/lnurlp/',
      '/v2/lnurlp/pl_1',
      '/v1/LNURLP/pl_1',
      '/v1/lnurlp/pl%2F1',
      '/.well-known/lnurlp/bob',
      '/v1/lnurlp/../auth',
    ]) {
      const url = new URL(`https://api.dfx.swiss${path}`);
      expect([path, prd.listed(url), prd.reachable(url)]).toEqual([path, undefined, undefined]);
    }
    // The same on a local origin of loc.
    const loc = LnurlHostList.forEnvironment('loc', 'http://localhost:3000=http://api:3000');
    expect(connect(loc, 'http://localhost:3000/v1/lnurlp/cb/pl_1?amount=1')).toBe(
      'http://api:3000/v1/lnurlp/cb/pl_1?amount=1',
    );
    for (const path of ['/v1/auth', '/.well-known/lnurlp/bob']) {
      const url = new URL(`http://localhost:3000${path}`);
      expect([path, loc.listed(url), loc.reachable(url)]).toEqual([path, undefined, undefined]);
    }
  });

  it('hands a transaction only to the transaction route of a listed host, which no link can name', () => {
    const prd = LnurlHostList.forEnvironment('prd', undefined);
    const url = new URL('https://api.dfx.swiss/v1/lnurlp/tx/pl_1?quote=q&hex=00');
    expect(prd.handover(url)).toEqual({ link: url, connect: url });
    expect([prd.listed(url), prd.reachable(url)]).toEqual([undefined, undefined]);
    for (const refused of [
      'https://api.dfx.swiss/v1/lnurlp/pl_1',
      'https://api.dfx.swiss/v1/lnurlp/cb/pl_1',
      'https://api.dfx.swiss/v1/lnurlp/tx/pl_1/x',
      'https://api.dfx.swiss/v1/lnurlp/tx/',
      'https://api.dfx.swiss/v1/auth',
      'http://api.dfx.swiss/v1/lnurlp/tx/pl_1',
      'https://api.dfx.swiss:8443/v1/lnurlp/tx/pl_1',
      'https://user@api.dfx.swiss/v1/lnurlp/tx/pl_1',
      'https://pay.example.com/v1/lnurlp/tx/pl_1',
    ]) {
      expect([refused, prd.handover(new URL(refused))]).toEqual([refused, undefined]);
    }
    const loc = LnurlHostList.forEnvironment('loc', 'http://localhost:3000=http://api:3000');
    expect(loc.handover(new URL('http://localhost:3000/v1/lnurlp/tx/pl_1?hex=00'))?.connect.toString()).toBe(
      'http://api:3000/v1/lnurlp/tx/pl_1?hex=00',
    );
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
    expect(connect(loc, 'https://a.test/v1/lnurlp/pl_1')).toBe('http://b/v1/lnurlp/pl_1');
    for (const refused of [
      'http://localhost:3001/v1/lnurlp/pl_1',
      'https://localhost:3000/v1/lnurlp/pl_1',
      'http://localhost/v1/lnurlp/pl_1',
      'http://u@localhost:3000/v1/lnurlp/pl_1',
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
    expect(connect(new LnurlHostList(['pay.example']), 'https://pay.example/v1/lnurlp/pl_1')).toBe(
      'https://pay.example/v1/lnurlp/pl_1',
    );
    expect(parseLocalOrigins('http://a/=http://b/', 'loc').get('http://a')?.toString()).toBe('http://b/');
  });
});
