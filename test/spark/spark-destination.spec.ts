import { classifySparkDestination, readSparkInput } from '../../src/spark/spark-destination';
import { SPARK_NETWORKS, sparkNetwork } from '../../src/spark/spark-network';
import { KEY_G, VALID_SPARK_ADDRESS, encodeSpark, sparkPayload } from '../spark-address.fixtures';
import {
  BOLT11_INVOICE,
  BOLT11_SPEC,
  BOLT11_SPEC_INVALID,
  SPEC_PAYMENT_HASH,
  bech32String,
  bolt11Invoice,
  expiryField,
} from './bolt11.fixtures';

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
    const withFields = bolt11Invoice({ hrp: 'lnbc', fields: [{ tag: 'd', words: [1, 2, 3] }, expiryField(600)] });
    expect(classifySparkDestination(withFields)).toEqual({ kind: 'bolt11', destination: withFields });
    expect(classifySparkDestination(BOLT11_SPEC.coffee.toUpperCase())).toEqual({
      kind: 'bolt11',
      destination: BOLT11_SPEC.coffee,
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
    ['the mixed-case example of the specification', BOLT11_SPEC_INVALID.mixedCase],
    ['an invoice whose data is no list of tagged fields', bech32String('lnbc', 200)],
    ['text without a separator', 'lnbcqqqq'],
    ['a test Spark address', VALID_SPARK_ADDRESS.replace(/^spark1/, 'sparkt1')],
    ['a Spark address of the test network', encodeSpark(sparkPayload(KEY_G), 'sparkt')],
  ])('refuses %s', (_label, raw) => {
    expect(classifySparkDestination(raw)).toBeUndefined();
  });
});

describe('Spark input of any network', () => {
  it('names mainnet as the network of this service', () => {
    expect(sparkNetwork()).toBe(SPARK_NETWORKS[0]);
    expect(sparkNetwork()).toEqual({ name: 'mainnet', addressHrps: ['spark'], invoicePrefix: 'lnbc' });
    expect(SPARK_NETWORKS.map((network) => network.name)).toEqual(['mainnet', 'testnet', 'signet', 'regtest']);
  });

  it('reads a Spark address with its network', () => {
    expect(readSparkInput(`lightning:${VALID_SPARK_ADDRESS}`)).toEqual({
      kind: 'sparkAddress',
      network: sparkNetwork(),
      destination: VALID_SPARK_ADDRESS,
    });
    for (const [hrp, name] of [
      ['sparkt', 'testnet'],
      ['sparks', 'signet'],
      ['sparkrt', 'regtest'],
      ['sparkl', 'regtest'],
    ]) {
      const address = encodeSpark(sparkPayload(KEY_G), hrp);
      expect(readSparkInput(address)).toMatchObject({ kind: 'sparkAddress', network: { name }, destination: address });
    }
  });

  it('reads an invoice with its network and what it decodes to', () => {
    expect(readSparkInput(BOLT11_SPEC.coffee)).toEqual({
      kind: 'bolt11',
      network: sparkNetwork(),
      destination: BOLT11_SPEC.coffee,
      invoice: {
        invoice: BOLT11_SPEC.coffee,
        prefix: 'lnbc',
        amountMsat: 250_000_000n,
        timestamp: 1496314658,
        expirySeconds: 60,
        paymentHash: SPEC_PAYMENT_HASH,
        descriptionHash: null,
      },
    });
    for (const [hrp, name] of [
      ['lntb10u', 'testnet'],
      ['lntbs10u', 'signet'],
      ['lnbcrt10u', 'regtest'],
    ]) {
      const invoice = bolt11Invoice({ hrp });
      expect(readSparkInput(invoice.toUpperCase())).toMatchObject({
        kind: 'bolt11',
        network: { name },
        destination: invoice,
      });
    }
    expect(readSparkInput(BOLT11_SPEC.testnet)).toMatchObject({ network: { name: 'testnet' } });
  });

  it('reads nothing else', () => {
    expect(readSparkInput('alice@lightning.example')).toBeUndefined();
    expect(readSparkInput('')).toBeUndefined();
  });
});
