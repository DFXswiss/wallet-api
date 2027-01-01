import {
  BITCOIN_NETWORKS,
  MAINNET_PARAMS,
  REGTEST_PARAMS,
  TESTNET_PARAMS,
  decodeDestination,
} from '../../src/bitcoin/bitcoin-network';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { DestinationContext, classifyDestination } from '../../src/destination/destination';
import { classifySparkDestination } from '../../src/spark/spark-destination';
import { p2pkh, p2shP2wpkh, p2tr, p2wpkh, walletCode } from '../bitcoin-fixtures';
import { KEY_G, VALID_SPARK_ADDRESS, encodeSpark, sparkPayload } from '../spark-address.fixtures';
import { encodeLnurl } from '../lnurl/lnurl.fixtures';
import { BOLT11_SPEC, BOLT11_TIMESTAMP, bech32String, bolt11Invoice, expiryField } from '../spark/bolt11.fixtures';

const NOW = (BOLT11_TIMESTAMP + 600) * 1000;
const EXPIRES_AT = new Date((BOLT11_TIMESTAMP + 3600) * 1000).toISOString();
const ADDRESS = p2wpkh(1, MAINNET_PARAMS);
const INVOICE = bolt11Invoice({ hrp: 'lnbc2500u' });
const EXPIRED_INVOICE = bolt11Invoice({ hrp: 'lnbc2500u', fields: [expiryField(600)] });
const TESTNET_INVOICE = bolt11Invoice({ hrp: 'lntb2500u' });

function context(overrides: Partial<DestinationContext> = {}): DestinationContext {
  return { families: { bitcoin: true, spark: true }, network: BITCOIN_NETWORKS.Bitcoin, now: NOW, ...overrides };
}

const SPARK_OFF = context({ families: { bitcoin: true, spark: false } });
const BITCOIN_OFF = context({ families: { bitcoin: false, spark: true } });

function refusal(input: string, with_: DestinationContext = context()): { status: number; code: string } {
  return walletCode(() => classifyDestination(input, with_));
}

const UNRECOGNIZED = { status: 400, code: 'DestinationUnrecognized' };
const UNSUPPORTED = { status: 400, code: 'DestinationUnsupported' };
const OTHER_NETWORK = { status: 400, code: 'DestinationOtherNetwork' };
const EXPIRED = { status: 400, code: 'DestinationExpired' };

describe('a BOLT11 invoice', () => {
  it('answers the invoice in lower case with its amount and expiry', () => {
    const expected = {
      kind: 'bolt11',
      family: 'spark',
      normalized: INVOICE,
      amountSats: 250_000,
      amountSource: 'invoice',
      expiresAt: EXPIRES_AT,
    };
    expect(classifyDestination(INVOICE, context())).toEqual(expected);
    expect(classifyDestination(`  LIGHTNING:${INVOICE.toUpperCase()}\n`, context())).toEqual(expected);
    expect(classifyDestination(`lightning:${INVOICE}`, context())).toEqual(expected);
  });

  it('answers no amount for an invoice without one, and rounds a part of a sat up', () => {
    const open = bolt11Invoice({ hrp: 'lnbc' });
    expect(classifyDestination(open, context())).toEqual({
      kind: 'bolt11',
      family: 'spark',
      normalized: open,
      expiresAt: EXPIRES_AT,
    });
    expect(classifyDestination(bolt11Invoice({ hrp: 'lnbc15n' }), context())).toMatchObject({
      amountSats: 2,
      amountSource: 'invoice',
    });
    expect(classifyDestination(open, context())).not.toHaveProperty('amountSource');
  });

  it('answers 400 DestinationExpired from the second an invoice expires', () => {
    const expiry = (BOLT11_TIMESTAMP + 3600) * 1000;
    expect(classifyDestination(INVOICE, context({ now: expiry - 1 }))).toMatchObject({ kind: 'bolt11' });
    expect(refusal(INVOICE, context({ now: expiry }))).toEqual(EXPIRED);
    expect(refusal(EXPIRED_INVOICE)).toEqual(EXPIRED);
    expect(refusal(BOLT11_SPEC.coffee)).toEqual(EXPIRED);
    expect(refusal(`lightning:${BOLT11_SPEC.pico.toUpperCase()}`)).toEqual(EXPIRED);
  });

  it('answers 400 DestinationOtherNetwork for an invoice of another network, also an expired one', () => {
    expect(refusal(TESTNET_INVOICE)).toEqual(OTHER_NETWORK);
    expect(refusal(bolt11Invoice({ hrp: 'lnbcrt1m' }))).toEqual(OTHER_NETWORK);
    expect(refusal(bolt11Invoice({ hrp: 'lntbs1m' }))).toEqual(OTHER_NETWORK);
    expect(refusal(BOLT11_SPEC.testnet)).toEqual(OTHER_NETWORK);
  });

  it('answers 400 DestinationUnsupported while the spark family is off, whatever the invoice', () => {
    for (const invoice of [INVOICE, EXPIRED_INVOICE, TESTNET_INVOICE]) {
      expect(refusal(invoice, SPARK_OFF)).toEqual(UNSUPPORTED);
    }
  });

  it('answers exactly the invoices POST spark/send takes', () => {
    for (const invoice of [INVOICE, bolt11Invoice({ hrp: 'lnbc' }), `lightning:${INVOICE.toUpperCase()}`]) {
      const answer = classifyDestination(invoice, context());
      expect(classifySparkDestination(invoice)).toEqual({ kind: 'bolt11', destination: answer.normalized });
    }
    for (const invoice of [TESTNET_INVOICE, bech32String('lnbc', 200), bolt11Invoice({ hrp: 'lnbc1p' })]) {
      expect(classifySparkDestination(invoice)).toBeUndefined();
      expect(() => classifyDestination(invoice, context())).toThrow();
    }
  });
});

describe('a Spark address', () => {
  it('answers the address without an amount', () => {
    const expected = { kind: 'sparkAddress', family: 'spark', normalized: VALID_SPARK_ADDRESS };
    expect(classifyDestination(VALID_SPARK_ADDRESS, context())).toEqual(expected);
    expect(classifyDestination(` ${VALID_SPARK_ADDRESS} `, context())).toEqual(expected);
    expect(classifySparkDestination(VALID_SPARK_ADDRESS)).toEqual({
      kind: 'sparkAddress',
      destination: VALID_SPARK_ADDRESS,
    });
  });

  it('answers 400 DestinationOtherNetwork for an address of a test network', () => {
    for (const hrp of ['sparkt', 'sparks', 'sparkrt', 'sparkl']) {
      expect(refusal(encodeSpark(sparkPayload(KEY_G), hrp))).toEqual(OTHER_NETWORK);
    }
  });

  it('answers 400 DestinationUnsupported while the spark family is off', () => {
    expect(refusal(VALID_SPARK_ADDRESS, SPARK_OFF)).toEqual(UNSUPPORTED);
    expect(refusal(encodeSpark(sparkPayload(KEY_G), 'sparkt'), SPARK_OFF)).toEqual(UNSUPPORTED);
  });

  it('answers 400 DestinationUnrecognized for an address in upper case or with a broken checksum', () => {
    expect(refusal(VALID_SPARK_ADDRESS.toUpperCase())).toEqual(UNRECOGNIZED);
    expect(refusal(`${VALID_SPARK_ADDRESS.slice(0, -1)}${VALID_SPARK_ADDRESS.endsWith('q') ? 'p' : 'q'}`)).toEqual(
      UNRECOGNIZED,
    );
  });
});

describe('a Bitcoin address', () => {
  it.each([
    ['P2WPKH', p2wpkh(1, MAINNET_PARAMS)],
    ['P2TR', p2tr(1, MAINNET_PARAMS)],
    ['P2PKH', p2pkh(1, MAINNET_PARAMS)],
    ['P2SH', p2shP2wpkh(1, MAINNET_PARAMS)],
  ])('answers a %s address with the blockchain of the Bitcoin routes', (_type, address) => {
    expect(classifyDestination(address, context())).toEqual({
      kind: 'bitcoinAddress',
      family: 'bitcoin',
      normalized: address,
      blockchain: 'Bitcoin',
    });
    // What `POST prepare` decodes for the same text on the same network.
    expect(decodeDestination(BITCOIN_NETWORKS.Bitcoin, address).address).toBe(address);
  });

  it('answers an upper-case bech32 address in lower case', () => {
    expect(classifyDestination(ADDRESS.toUpperCase(), context()).normalized).toBe(ADDRESS);
  });

  it('reads the address for the network the wallet pays on', () => {
    const testnet = p2wpkh(1, TESTNET_PARAMS);
    const regtest = p2wpkh(1, REGTEST_PARAMS);
    expect(classifyDestination(testnet, context({ network: BITCOIN_NETWORKS.BitcoinTestnet4 }))).toEqual({
      kind: 'bitcoinAddress',
      family: 'bitcoin',
      normalized: testnet,
      blockchain: 'BitcoinTestnet4',
    });
    expect(classifyDestination(regtest, context({ network: BITCOIN_NETWORKS.BitcoinRegtest })).blockchain).toBe(
      'BitcoinRegtest',
    );
  });

  it('answers 400 DestinationOtherNetwork for an address of another Bitcoin network, as prepare does', () => {
    for (const address of [p2wpkh(1, TESTNET_PARAMS), p2wpkh(1, REGTEST_PARAMS), p2pkh(1, TESTNET_PARAMS)]) {
      expect(refusal(address)).toEqual(OTHER_NETWORK);
      expect(walletCode(() => decodeDestination(BITCOIN_NETWORKS.Bitcoin, address)).code).toBe(
        'DestinationWrongNetwork',
      );
    }
    expect(refusal(ADDRESS, context({ network: BITCOIN_NETWORKS.BitcoinRegtest }))).toEqual(OTHER_NETWORK);
  });

  it('answers 400 DestinationUnsupported while the bitcoin family is off, on any network', () => {
    expect(refusal(ADDRESS, BITCOIN_OFF)).toEqual(UNSUPPORTED);
    expect(refusal(p2wpkh(1, TESTNET_PARAMS), BITCOIN_OFF)).toEqual(UNSUPPORTED);
  });
});

describe('what the wallet recognises but does not pay', () => {
  it.each([
    ['an LNURL', `lnurl1${'dp68gurn8ghj7'.repeat(8)}`],
    ['an LNURL in upper case', `LNURL1${'DP68GURN8GHJ7'.repeat(8)}`],
    ['an LNURL with a lightning: prefix', `lightning:lnurl1${'dp68gurn8ghj7'.repeat(8)}`],
    ['an LNURL-pay URI', 'lnurlp://pay.example/lnurlp/alice'],
    ['an LNURL-withdraw URI', 'lnurlw://pay.example/withdraw?k1=abc'],
    ['an LNURL-channel URI', 'lnurlc://pay.example/channel'],
    ['an LNURL-auth URI', 'keyauth://pay.example/auth?k1=abc'],
    ['a Lightning address', 'alice@lightning.example'],
    ['a Lightning address with a lightning: prefix', 'LIGHTNING:Alice.B+tag@pay.lightning.example'],
  ])('answers 400 DestinationUnsupported for %s', (_label, input) => {
    expect(refusal(input)).toEqual(UNSUPPORTED);
    // Also while the families are off: it is recognised all the same.
    expect(refusal(input, context({ families: { bitcoin: false, spark: false } }))).toEqual(UNSUPPORTED);
  });
});

describe('text that is no destination', () => {
  it.each([
    ['blank', '   '],
    ['a word', 'hello'],
    ['a URL', 'https://dfx.swiss/'],
    ['an address without a domain', 'alice@localhost'],
    ['two at signs', 'alice@bob@lightning.example'],
    ['an LNURL with a character outside the charset', 'lnurl1bbbb'],
    ['an invoice with a broken checksum', `${INVOICE.slice(0, -1)}${INVOICE.endsWith('q') ? 'p' : 'q'}`],
    ['an invoice in mixed case', `${INVOICE.slice(0, 10)}${INVOICE.slice(10).toUpperCase()}`],
    ['an invoice whose data is no list of tagged fields', bech32String('lnbc', 200)],
    ['an invoice with a tenth of a millisatoshi', bolt11Invoice({ hrp: 'lnbc1p' })],
    ['an address with a broken checksum', `${ADDRESS.slice(0, -1)}${ADDRESS.endsWith('q') ? 'p' : 'q'}`],
    ['an Ethereum address', '0x52908400098527886E0F7030069857D2E4169EE7'],
    ['an invoice in a lightning: URI with a query', `lightning:${INVOICE}?amount=1`],
  ])('answers 400 DestinationUnrecognized for %s', (_label, input) => {
    expect(refusal(input)).toEqual(UNRECOGNIZED);
    expect(refusal(input, context({ families: { bitcoin: false, spark: false } }))).toEqual(UNRECOGNIZED);
  });
});

describe('a BIP-21 URI', () => {
  const bitcoin = { kind: 'bitcoinAddress', family: 'bitcoin', normalized: ADDRESS, blockchain: 'Bitcoin' };
  const lightning = {
    kind: 'bolt11',
    family: 'spark',
    normalized: INVOICE,
    amountSats: 250_000,
    amountSource: 'invoice',
    expiresAt: EXPIRES_AT,
  };

  it('answers the address, with the amount of the URI in sats', () => {
    expect(classifyDestination(`bitcoin:${ADDRESS}`, context())).toEqual(bitcoin);
    expect(classifyDestination(` bitcoin:${ADDRESS}?amount=0.0025&label=Shop `, context())).toEqual({
      ...bitcoin,
      amountSats: 250_000,
      amountSource: 'uri',
    });
    expect(classifyDestination(`BITCOIN:${ADDRESS.toUpperCase()}?AMOUNT=20.3`, context())).toEqual({
      ...bitcoin,
      amountSats: 2_030_000_000,
      amountSource: 'uri',
    });
    expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0`, context())).toEqual(bitcoin);
  });

  it('answers the lightning invoice first while the spark family is on', () => {
    for (const uri of [
      `bitcoin:${ADDRESS}?amount=0.0025&lightning=${INVOICE}`,
      `BITCOIN:${ADDRESS.toUpperCase()}?AMOUNT=0.0025&LIGHTNING=${INVOICE.toUpperCase()}`,
      `bitcoin:${ADDRESS}?lightning=lightning%3A${INVOICE}`,
      `bitcoin:?lightning=${INVOICE}`,
      // The invoice is answered also when the address is of another network or the bitcoin family is off.
      `bitcoin:${p2wpkh(1, TESTNET_PARAMS)}?lightning=${INVOICE}`,
      `bitcoin:nonsense?lightning=${INVOICE}`,
    ]) {
      expect(classifyDestination(uri, context())).toEqual(lightning);
      expect(classifyDestination(uri, BITCOIN_OFF)).toEqual(lightning);
    }
  });

  it("answers an invoice without an amount with the amount of the URI, marked as the URI's", () => {
    const open = bolt11Invoice({ hrp: 'lnbc' });
    const answer = { kind: 'bolt11', family: 'spark', normalized: open, expiresAt: EXPIRES_AT };
    for (const uri of [`bitcoin:${ADDRESS}?amount=0.5&lightning=${open}`, `bitcoin:?amount=0.5&lightning=${open}`]) {
      expect(classifyDestination(uri, context())).toEqual({ ...answer, amountSats: 50_000_000, amountSource: 'uri' });
    }
    // Converted exactly, as for the address.
    expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0.00000001&lightning=${open}`, context())).toMatchObject({
      amountSats: 1,
      amountSource: 'uri',
    });
    // Without an amount in the URI, or with one of zero, there is none to answer.
    for (const uri of [`bitcoin:${ADDRESS}?lightning=${open}`, `bitcoin:${ADDRESS}?amount=0&lightning=${open}`]) {
      expect(classifyDestination(uri, context())).toEqual(answer);
    }
  });

  it('keeps the amount of an invoice that has one, and answers a URI amount that differs next to it', () => {
    // The same amount in both: nothing to add.
    expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0.0025&lightning=${INVOICE}`, context())).toEqual(lightning);
    // Another amount in the URI: Lightning pays the invoice's amount; the URI's is answered, not dropped.
    for (const uri of [
      `bitcoin:${ADDRESS}?amount=0.5&lightning=${INVOICE}`,
      `bitcoin:?amount=0.5&lightning=${INVOICE}`,
    ]) {
      expect(classifyDestination(uri, context())).toEqual({ ...lightning, uriAmountSats: 50_000_000 });
    }
    // An invoice of 1500 millisatoshi answers 2 sats: a URI amount of 1 sat differs from it, one of 2 does not.
    const part = bolt11Invoice({ hrp: 'lnbc15n' });
    expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0.00000001&lightning=${part}`, context())).toMatchObject({
      amountSats: 2,
      amountSource: 'invoice',
      uriAmountSats: 1,
    });
    expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0.00000002&lightning=${part}`, context())).not.toHaveProperty(
      'uriAmountSats',
    );
  });

  it('gives the amount of the URI to a lightning destination without an address beside it', () => {
    expect(classifyDestination(`bitcoin:?amount=0.001&lightning=${VALID_SPARK_ADDRESS}`, context())).toEqual({
      kind: 'sparkAddress',
      family: 'spark',
      normalized: VALID_SPARK_ADDRESS,
      amountSats: 100_000,
      amountSource: 'uri',
    });
    expect(classifyDestination(`bitcoin:?amount=0.001&lightning=${ADDRESS}`, context())).toEqual({
      ...bitcoin,
      amountSats: 100_000,
      amountSource: 'uri',
    });
  });

  // Owner decision of 2026-12-17: never silently. The answer names the fallback and why the Lightning value was not
  // taken, so the client shows the payment as on-chain, not Lightning, and the user confirms that.
  it('answers the address as the on-chain fallback, with the reason, when the lightning value cannot be paid', () => {
    const withAmount = (reason: string) => ({
      ...bitcoin,
      amountSats: 250_000,
      amountSource: 'uri',
      fallback: { from: 'lightning', reason },
    });
    for (const [value, reason] of [
      [EXPIRED_INVOICE, 'expired'],
      [TESTNET_INVOICE, 'otherNetwork'],
      [VALID_SPARK_ADDRESS, 'unsupported'],
      [`lnurl1${'dp68gurn8ghj7'.repeat(8)}`, 'unsupported'],
      ['nonsense', 'unrecognized'],
      ['', 'unrecognized'],
    ]) {
      expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0.0025&lightning=${value}`, context())).toEqual(
        withAmount(reason),
      );
    }
    expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0.0025&lightning=${INVOICE}`, SPARK_OFF)).toEqual(
      withAmount('unsupported'),
    );
  });

  it('answers a plain address without a lightning value as before, with no fallback', () => {
    expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0.0025`, context())).not.toHaveProperty('fallback');
    expect(classifyDestination(ADDRESS, context())).not.toHaveProperty('fallback');
  });

  it('answers what the lightning value is when the URI has no address', () => {
    expect(refusal(`bitcoin:?lightning=${EXPIRED_INVOICE}`)).toEqual(EXPIRED);
    expect(refusal(`bitcoin:?lightning=${TESTNET_INVOICE}`)).toEqual(OTHER_NETWORK);
    expect(refusal(`bitcoin:?lightning=${INVOICE}`, SPARK_OFF)).toEqual(UNSUPPORTED);
    expect(refusal(`bitcoin:?lightning=lnurl1${'dp68gurn8ghj7'.repeat(8)}`)).toEqual(UNSUPPORTED);
    expect(refusal('bitcoin:?lightning=nonsense')).toEqual(UNRECOGNIZED);
    expect(classifyDestination(`bitcoin:?lightning=${VALID_SPARK_ADDRESS}`, context())).toEqual({
      kind: 'sparkAddress',
      family: 'spark',
      normalized: VALID_SPARK_ADDRESS,
    });
  });

  it('answers 400 DestinationUnsupported for a req- parameter, also with a lightning invoice', () => {
    expect(refusal(`bitcoin:${ADDRESS}?req-somethingyoudontunderstand=50`)).toEqual(UNSUPPORTED);
    expect(refusal(`bitcoin:${ADDRESS}?lightning=${INVOICE}&req-other=1`)).toEqual(UNSUPPORTED);
  });

  it('answers 400 DestinationUnsupported for the address while the bitcoin family is off', () => {
    expect(refusal(`bitcoin:${ADDRESS}?amount=0.0025`, BITCOIN_OFF)).toEqual(UNSUPPORTED);
    expect(refusal(`bitcoin:${ADDRESS}?lightning=${EXPIRED_INVOICE}`, BITCOIN_OFF)).toEqual(UNSUPPORTED);
  });

  it('answers 400 DestinationOtherNetwork for an address of another Bitcoin network', () => {
    expect(refusal(`bitcoin:${p2wpkh(1, TESTNET_PARAMS)}?amount=1`)).toEqual(OTHER_NETWORK);
  });

  it.each([
    ['no address', 'bitcoin:'],
    ['no address and an amount', 'bitcoin:?amount=1'],
    ['an address that is none', 'bitcoin:nonsense?amount=1'],
    ['an amount that is no number', `bitcoin:${ADDRESS}?amount=abc`],
    ['an amount of less than a sat', `bitcoin:${ADDRESS}?amount=0.000000001`],
    ['an amount given twice', `bitcoin:${ADDRESS}?amount=1&amount=1`],
    ['a value that cannot be decoded', `bitcoin:${ADDRESS}?label=%E0%A4%A`],
    ['a malformed URI with a lightning invoice', `bitcoin:${ADDRESS}?amount=abc&lightning=${INVOICE}`],
    ['a slash form', `bitcoin://${ADDRESS}`],
  ])('answers 400 DestinationUnrecognized for a URI with %s', (_label, uri) => {
    expect(refusal(uri)).toEqual(UNRECOGNIZED);
  });
});

describe('LNURL targets while the lookup is on (docs/spark-scan-to-pay.md)', () => {
  const hosts = LnurlHostList.forEnvironment('prd', undefined);
  const on = (overrides: Partial<DestinationContext> = {}) =>
    context({ lnurl: { switches: { lnurl: true, openCryptoPay: true }, hosts }, ...overrides });
  const off = () => context({ lnurl: { switches: { lnurl: false, openCryptoPay: false }, hosts } });
  const link = 'https://api.dfx.swiss/v1/lnurlp/pl_8sJ2Kd9fQ1';
  const address = p2wpkh(1, MAINNET_PARAMS);

  // OpenCryptoPay is a feature of its own (switch openCryptoPay), independent of the lookup lnurl.
  it('answers an OpenCryptoPay link by openCryptoPay alone and every other target by lnurl alone', () => {
    const openCryptoPay = [
      link,
      'https://api.dfx.swiss/v1/lnurlp/plp_1',
      'https://api.dfx.swiss/v1/plp?r=1&a=2',
      'https://api.dfx.swiss/v1/paymentLink/payment?routeId=1',
    ];
    const others = [
      // A Lightning deposit of the DFX API, a third-party server, and the path of a payment link on a third-party server.
      'https://api.dfx.swiss/v1/lnurlp/deposit1',
      'https://pay.example.com/lnurlp/x',
      'https://pay.example.com/v1/lnurlp/pl_1',
    ];
    for (const [switches, answered, refused] of [
      [{ lnurl: false, openCryptoPay: true }, openCryptoPay, others],
      [{ lnurl: true, openCryptoPay: false }, others, openCryptoPay],
    ] as const) {
      const one = context({ lnurl: { switches, hosts } });
      for (const url of answered) {
        expect(classifyDestination(encodeLnurl(url), one)).toMatchObject({ kind: 'lnurlPay', normalized: url });
        expect(classifyDestination(`bitcoin:${address}?lightning=${encodeLnurl(url)}`, one)).toMatchObject({
          kind: 'lnurlPay',
        });
      }
      for (const url of refused) {
        expect([url, refusal(encodeLnurl(url), one)]).toEqual([url, UNSUPPORTED]);
        // Beside an address the address is paid, never silently.
        expect(classifyDestination(`bitcoin:${address}?lightning=${encodeLnurl(url)}`, one)).toMatchObject({
          kind: 'bitcoinAddress',
          fallback: { from: 'lightning', reason: 'unsupported' },
        });
      }
    }
    expect(
      refusal(
        'alice@lightning.example',
        context({ lnurl: { switches: { lnurl: false, openCryptoPay: true }, hosts } }),
      ),
    ).toEqual(UNSUPPORTED);
  });

  it('answers an LNURL-pay of a listed host for a lookup, in every form the scan can bring', () => {
    const expected = { kind: 'lnurlPay', family: 'spark', normalized: link, resolver: 'service', openCryptoPay: true };
    for (const input of [
      encodeLnurl(link),
      `lightning:${encodeLnurl(link).toLowerCase()}`,
      `https://app.dfx.swiss/pl?lightning=${encodeLnurl(link)}`,
      link,
      'lnurlp://api.dfx.swiss/v1/lnurlp/pl_8sJ2Kd9fQ1',
    ]) {
      expect(classifyDestination(input, on())).toEqual(expected);
    }
  });

  // The sync service requests a listed DFX host only on its public lnurlp routes (src/config/lnurl-hosts.ts): the DFX
  // API has no Lightning-address route, so a Lightning address or a link to another path of a listed host is refused,
  // neither looked up nor handed to the device as a third-party server.
  it('refuses a Lightning address and every other path of a listed host', () => {
    for (const input of [
      'Bob@API.dfx.swiss',
      encodeLnurl('https://api.dfx.swiss/v1/auth'),
      'lnurlp://api.dfx.swiss/v1/user',
      encodeLnurl('https://api.dfx.swiss/.well-known/lnurlp/bob'),
    ]) {
      expect([input, refusal(input, on())]).toEqual([input, UNSUPPORTED]);
    }
  });

  // Owner decision D2, reversed flow: a Lightning address or an LNURL-pay of a third-party host is answered for the
  // device, which fetches its invoice itself; this service only classifies it. Only a host that is not reachable is
  // refused. Red on 8cc27dfd, which answered it without a resolver, for a lookup of the sync service.
  it('answers a Lightning address and an LNURL-pay of a third-party host for the device to resolve', () => {
    expect(classifyDestination('Alice@Lightning.Example', on())).toEqual({
      kind: 'lightningAddress',
      family: 'spark',
      normalized: 'https://lightning.example/.well-known/lnurlp/alice',
      resolver: 'device',
      address: 'alice@lightning.example',
    });
    expect(classifyDestination(encodeLnurl('https://pay.example.com/lnurlp/x?id=1'), on())).toEqual({
      kind: 'lnurlPay',
      family: 'spark',
      normalized: 'https://pay.example.com/lnurlp/x?id=1',
      resolver: 'device',
    });
    expect(classifyDestination('lnurlp://pay.example.com/lnurlp/x', on())).toMatchObject({
      kind: 'lnurlPay',
      resolver: 'device',
    });
  });

  it('refuses a target of a host that is not reachable as unsupported', () => {
    for (const input of [
      encodeLnurl('http://api.dfx.swiss/v1/lnurlp/pl_1'),
      encodeLnurl('http://pay.example.com/lnurlp/x'),
      encodeLnurl('https://pay.example.com:8443/lnurlp/x'),
      encodeLnurl('https://u:p@pay.example.com/lnurlp/x'),
      encodeLnurl('https://127.0.0.1/lnurlp/x'),
      encodeLnurl('https://[::1]/lnurlp/x'),
      encodeLnurl('https://localhost/lnurlp/x'),
      encodeLnurl('https://wallet/lnurlp/x'),
      encodeLnurl('https://printer.local/lnurlp/x'),
      'alice@printer.local',
      'alice@10.0.0.1',
    ]) {
      expect(refusal(input, on())).toEqual(UNSUPPORTED);
    }
  });

  it('refuses LNURL-withdraw, -auth and -channel as unsupported, also of a listed host', () => {
    for (const input of [
      'lnurlw://api.dfx.swiss/withdraw?k1=abc',
      encodeLnurl('https://api.dfx.swiss/w?tag=withdrawRequest&k1=00'),
      'keyauth://api.dfx.swiss/auth?k1=abc',
      'lnurlc://api.dfx.swiss/channel',
    ]) {
      expect(refusal(input, on())).toEqual(UNSUPPORTED);
    }
  });

  it('refuses a broken LNURL as unrecognised and a target while spark is off as unsupported', () => {
    expect(refusal(`lnurl1${'dp68gurn8ghj7'.repeat(8)}`, on())).toEqual(UNRECOGNIZED);
    const other = encodeLnurl('https://api.dfx.swiss/v1/lnurlp/deposit1');
    expect(refusal(other, on({ families: { bitcoin: true, spark: false } }))).toEqual(UNSUPPORTED);
    expect(refusal(encodeLnurl(link), on({ families: { bitcoin: false, spark: false } }))).toEqual(UNSUPPORTED);
  });

  // OpenCryptoPay also takes Bitcoin on-chain, so the link stays payable when Lightning is switched off.
  it('answers an OpenCryptoPay link with the family bitcoin when only the network Bitcoin can pay it', () => {
    const answer = {
      kind: 'lnurlPay',
      family: 'bitcoin',
      normalized: link,
      resolver: 'service',
      openCryptoPay: true,
    };
    const bitcoinOnly: Array<Partial<DestinationContext>> = [
      { families: { bitcoin: true, spark: false } },
      { networks: { spark: true, lightning: false } },
    ];
    for (const overrides of bitcoinOnly) {
      expect(classifyDestination(encodeLnurl(link), on(overrides))).toEqual(answer);
      expect(classifyDestination(`bitcoin:${ADDRESS}?lightning=${encodeLnurl(link)}`, on(overrides))).toEqual(answer);
      // Regtest, which only `loc` has, is what a local provider names an address of; another test network never is.
      expect(classifyDestination(link, on({ ...overrides, network: BITCOIN_NETWORKS.BitcoinRegtest }))).toEqual(answer);
      expect(refusal(encodeLnurl(link), on({ ...overrides, network: BITCOIN_NETWORKS.BitcoinTestnet4 }))).toEqual(
        UNSUPPORTED,
      );
    }
    // The path of a payment link on a third-party server is no OpenCryptoPay link: the device resolves it.
    expect(classifyDestination('lnurlp://pay.example.com/v1/lnurlp/pl_1', on())).not.toHaveProperty('openCryptoPay');
  });

  it('refuses every LNURL as before while the lookup is off', () => {
    expect(refusal(encodeLnurl(link), off())).toEqual(UNSUPPORTED);
    expect(refusal(link, off())).toEqual(UNRECOGNIZED);
  });

  describe('in the lightning parameter of a BIP-21 URI next to an address (Lightning first)', () => {
    const onChain = (amountSats?: number) => ({
      kind: 'bitcoinAddress',
      family: 'bitcoin',
      normalized: ADDRESS,
      blockchain: 'Bitcoin',
      ...(amountSats ? { amountSats, amountSource: 'uri' } : {}),
    });

    it('answers the lookup of an LNURL-pay of a listed host, with the URI amount', () => {
      const lnurl = encodeLnurl(link);
      expect(classifyDestination(`bitcoin:${ADDRESS}?lightning=${lnurl}`, on())).toEqual({
        kind: 'lnurlPay',
        family: 'spark',
        normalized: link,
        resolver: 'service',
        openCryptoPay: true,
      });
      expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0.0001&lightning=lightning%3A${lnurl}`, on())).toEqual({
        kind: 'lnurlPay',
        family: 'spark',
        normalized: link,
        resolver: 'service',
        openCryptoPay: true,
        amountSats: 10_000,
        amountSource: 'uri',
      });
      // A Lightning address of a listed DFX host is refused (no such route): the address of the URI is paid.
      expect(classifyDestination(`BITCOIN:${ADDRESS.toUpperCase()}?LIGHTNING=bob%40api.dfx.swiss`, on())).toEqual({
        ...onChain(),
        fallback: { from: 'lightning', reason: 'hostNotAllowed' },
      });
    });

    it('pays the address instead when the lightning value would be refused', () => {
      for (const [value, reason] of [
        [encodeLnurl('https://127.0.0.1/lnurlp/x'), 'hostNotAllowed'],
        ['alice%40printer.local', 'hostNotAllowed'],
        ['lnurlw://api.dfx.swiss/withdraw?k1=abc', 'unsupported'],
        [`lnurl1${'dp68gurn8ghj7'.repeat(8)}`, 'unrecognized'],
        ['nonsense', 'unrecognized'],
      ]) {
        expect(classifyDestination(`bitcoin:${ADDRESS}?amount=0.0001&lightning=${value}`, on())).toEqual({
          ...onChain(10_000),
          fallback: { from: 'lightning', reason },
        });
      }
    });

    it('pays the address while the lookup or the spark family is off', () => {
      const uri = `bitcoin:${ADDRESS}?lightning=${encodeLnurl(link)}`;
      const fallback = { ...onChain(), fallback: { from: 'lightning', reason: 'unsupported' } };
      expect(classifyDestination(uri, off())).toEqual(fallback);
      expect(classifyDestination(uri, context())).toEqual(fallback);
      const other = `bitcoin:${ADDRESS}?lightning=${encodeLnurl('https://api.dfx.swiss/v1/lnurlp/deposit1')}`;
      expect(classifyDestination(other, on({ families: { bitcoin: true, spark: false } }))).toEqual(fallback);
    });

    it('still prefers a payable invoice and still refuses a URI without an address as before', () => {
      expect(classifyDestination(`bitcoin:${ADDRESS}?lightning=${INVOICE}`, on())).toMatchObject({ kind: 'bolt11' });
      expect(refusal(`bitcoin:?lightning=${encodeLnurl('https://localhost/lnurlp/x')}`, on())).toEqual(UNSUPPORTED);
      // A third-party Lightning address beside an address is paid over Lightning first (D2).
      expect(classifyDestination(`bitcoin:${ADDRESS}?lightning=alice%40lightning.example`, on())).toMatchObject({
        kind: 'lightningAddress',
        resolver: 'device',
        address: 'alice@lightning.example',
      });
      expect(classifyDestination(`bitcoin:?lightning=${encodeLnurl(link)}`, on())).toMatchObject({ kind: 'lnurlPay' });
    });
  });

  it('still answers the other destinations while it is on', () => {
    expect(classifyDestination(ADDRESS, on())).toMatchObject({ kind: 'bitcoinAddress' });
    expect(classifyDestination(INVOICE, on())).toMatchObject({ kind: 'bolt11' });
    expect(refusal('hello', on())).toEqual(UNRECOGNIZED);
  });
});
