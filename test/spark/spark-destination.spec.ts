import { classifySparkDestination } from '../../src/spark/spark-destination';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { BOLT11_INVOICE, bech32String } from './bolt11.fixtures';

describe('Spark send destinations', () => {
  it('accepts a mainnet Spark address as given', () => {
    expect(classifySparkDestination(` ${VALID_SPARK_ADDRESS}\n`)).toEqual({
      kind: 'sparkAddress',
      destination: VALID_SPARK_ADDRESS,
    });
  });

  it('accepts a mainnet BOLT11 invoice in lower or upper case, with or without a lightning: prefix', () => {
    const expected = { kind: 'bolt11', destination: BOLT11_INVOICE };
    expect(classifySparkDestination(BOLT11_INVOICE)).toEqual(expected);
    expect(classifySparkDestination(`LIGHTNING:${BOLT11_INVOICE.toUpperCase()}`)).toEqual(expected);
    expect(classifySparkDestination(`lightning:${BOLT11_INVOICE}`)).toEqual(expected);
    expect(classifySparkDestination(bech32String('lnbc', 200))).toEqual({
      kind: 'bolt11',
      destination: bech32String('lnbc', 200),
    });
  });

  it.each([
    ['blank', '   '],
    ['a Lightning address', 'alice@lightning.example'],
    ['an LNURL', `lnurl1${'dp68gurn8ghj7'.repeat(8)}`],
    ['a BIP-21 URI', 'bitcoin:bc1qexample?amount=0.001'],
    ['a Bitcoin address', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'],
    ['a testnet invoice', bech32String('lntb10u', 111)],
    ['a regtest invoice', bech32String('lnbcrt10u', 111)],
    ['an invoice with a bad amount', bech32String('lnbc10x', 111)],
    ['a too short invoice', bech32String('lnbc10u', 100)],
    ['an invoice with a bech32m checksum', bech32String('lnbc10u', 111, 0x2bc830a3)],
    ['an invoice with a broken checksum', `${BOLT11_INVOICE.slice(0, -1)}${BOLT11_INVOICE.endsWith('q') ? 'p' : 'q'}`],
    ['an invoice with a character outside the charset', `${BOLT11_INVOICE.slice(0, 20)}b${BOLT11_INVOICE.slice(21)}`],
    ['an invoice in mixed case', `${BOLT11_INVOICE.slice(0, 10)}${BOLT11_INVOICE.slice(10).toUpperCase()}`],
    ['text without a separator', 'lnbcqqqq'],
    ['a test Spark address', VALID_SPARK_ADDRESS.replace(/^spark1/, 'sparkt1')],
  ])('refuses %s', (_label, raw) => {
    expect(classifySparkDestination(raw)).toBeUndefined();
  });
});
