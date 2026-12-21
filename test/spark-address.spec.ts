import {
  SPARK_ADDRESS_LENGTH,
  SPARK_MAINNET_HRP,
  assertSparkAddress,
  decodeSparkAddress,
  sparkAddressNetwork,
} from '../src/addresses/spark-address';
import { walletCode } from './bitcoin-fixtures';
import {
  BECH32_CONST,
  KEY_2G,
  KEY_3G,
  KEY_G,
  KEY_MINUS_G,
  VALID_SPARK_ADDRESS,
  encodeSpark,
  encodeWords,
  hex,
  sparkAddress,
  sparkPayload,
  toWords,
} from './spark-address.fixtures';

const G_X = KEY_G.slice(2);
const SECP256K1_P_HEX = 'fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f';

describe('test-side bech32 encoder', () => {
  // The encoder that builds the Spark vectors below must reproduce the published vectors first.
  it('reproduces the BIP-173 bech32 vectors', () => {
    const program = toWords(hex('751e76e8199196d454941c45d1b3a323f1433bd6'));
    expect(encodeWords('a', [], BECH32_CONST)).toBe('a12uel5l');
    expect(encodeWords('bc', [0, ...program], BECH32_CONST)).toBe('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
  });

  it('reproduces the BIP-350 bech32m vectors', () => {
    const program = toWords(hex(G_X));
    expect(encodeWords('a', [])).toBe('a1lqfn3a');
    expect(encodeWords('bc', [1, ...program])).toBe('bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0');
  });
});

describe('decodeSparkAddress', () => {
  it('fixes the mainnet prefix and the address length', () => {
    expect(SPARK_MAINNET_HRP).toBe('spark');
    expect(SPARK_ADDRESS_LENGTH).toBe(68);
    expect(VALID_SPARK_ADDRESS).toHaveLength(SPARK_ADDRESS_LENGTH);
    expect(VALID_SPARK_ADDRESS.startsWith('spark1')).toBe(true);
  });

  it.each([
    ['G', KEY_G],
    ['-G (odd y)', KEY_MINUS_G],
    ['2G', KEY_2G],
    ['3G', KEY_3G],
  ])('accepts the address of the identity key %s', (_case, key) => {
    const address = sparkAddress(key);
    expect(decodeSparkAddress(address)).toEqual({ address, identityPublicKey: key });
    expect(assertSparkAddress(address)).toBe(address);
  });

  it('tells the network of an address, by the same rules for every prefix', () => {
    expect(sparkAddressNetwork(VALID_SPARK_ADDRESS)?.name).toBe('mainnet');
    for (const [hrp, name] of [
      ['sparkt', 'testnet'],
      ['sparks', 'signet'],
      ['sparkrt', 'regtest'],
      ['sparkl', 'regtest'],
    ]) {
      const address = encodeSpark(sparkPayload(KEY_2G), hrp);
      expect(sparkAddressNetwork(address)?.name).toBe(name);
      // Only the mainnet prefix is an address of this service.
      expect(decodeSparkAddress(address)).toBeUndefined();
      expect(sparkAddressNetwork(address.toUpperCase())).toBeUndefined();
      expect(sparkAddressNetwork(encodeSpark(sparkPayload(KEY_2G), hrp, BECH32_CONST))).toBeUndefined();
      expect(sparkAddressNetwork(`${address}q`)).toBeUndefined();
    }
    // The legacy form, an unknown prefix, the mainnet payload under a changed prefix, and no string at all.
    expect(sparkAddressNetwork(encodeSpark(sparkPayload(KEY_2G), 'sp'))).toBeUndefined();
    expect(sparkAddressNetwork(encodeSpark(sparkPayload(KEY_2G), 'sparkx'))).toBeUndefined();
    expect(sparkAddressNetwork(VALID_SPARK_ADDRESS.replace(/^spark1/, 'sparkt1'))).toBeUndefined();
    expect(sparkAddressNetwork(42)).toBeUndefined();
  });

  it.each([
    ['a number', 42],
    ['null', null],
    ['undefined', undefined],
    ['an object', { address: VALID_SPARK_ADDRESS }],
    ['an array', [VALID_SPARK_ADDRESS]],
  ])('refuses %s', (_case, value) => {
    expect(decodeSparkAddress(value)).toBeUndefined();
  });

  it.each([
    ['an empty string', ''],
    ['one character short', VALID_SPARK_ADDRESS.slice(0, -1)],
    ['one character long', `${VALID_SPARK_ADDRESS}q`],
    ['surrounding whitespace', ` ${VALID_SPARK_ADDRESS}`],
    ['an oversized string', VALID_SPARK_ADDRESS.repeat(8)],
  ])('refuses %s', (_case, value) => {
    expect(decodeSparkAddress(value)).toBeUndefined();
  });

  it('refuses an all upper case address', () => {
    const upper = VALID_SPARK_ADDRESS.toUpperCase();
    expect(upper).toHaveLength(SPARK_ADDRESS_LENGTH);
    expect(decodeSparkAddress(upper)).toBeUndefined();
  });

  it('refuses upper case data after a lower-case prefix', () => {
    expect(decodeSparkAddress(`spark1${VALID_SPARK_ADDRESS.slice(6).toUpperCase()}`)).toBeUndefined();
  });

  it('refuses a single upper-case character', () => {
    const index = [...VALID_SPARK_ADDRESS].findIndex((char, i) => i > 6 && /[a-z]/.test(char));
    expect(index).toBeGreaterThan(6);
    const upper = VALID_SPARK_ADDRESS[index].toUpperCase();
    const mixed = `${VALID_SPARK_ADDRESS.slice(0, index)}${upper}${VALID_SPARK_ADDRESS.slice(index + 1)}`;
    expect(mixed.toLowerCase()).toBe(VALID_SPARK_ADDRESS);
    expect(decodeSparkAddress(mixed)).toBeUndefined();
  });

  it.each([
    ['b', 'b'],
    ['i', 'i'],
    ['o', 'o'],
    ['a second separator', '1'],
  ])('refuses a data character outside the bech32 charset (%s)', (_case, char) => {
    const value = `${VALID_SPARK_ADDRESS.slice(0, 20)}${char}${VALID_SPARK_ADDRESS.slice(21)}`;
    expect(value).toHaveLength(SPARK_ADDRESS_LENGTH);
    expect(decodeSparkAddress(value)).toBeUndefined();
  });

  it('refuses a changed checksum character', () => {
    const last = VALID_SPARK_ADDRESS[VALID_SPARK_ADDRESS.length - 1];
    const changed = `${VALID_SPARK_ADDRESS.slice(0, -1)}${last === 'q' ? 'p' : 'q'}`;
    expect(decodeSparkAddress(changed)).toBeUndefined();
  });

  it('refuses a changed data character', () => {
    const at = VALID_SPARK_ADDRESS[30];
    const changed = `${VALID_SPARK_ADDRESS.slice(0, 30)}${at === 'q' ? 'p' : 'q'}${VALID_SPARK_ADDRESS.slice(31)}`;
    expect(decodeSparkAddress(changed)).toBeUndefined();
  });

  it('refuses a bech32 (BIP-173) checksum on the same payload', () => {
    const bech32 = encodeSpark(sparkPayload(KEY_G), 'spark', BECH32_CONST);
    expect(bech32).toHaveLength(SPARK_ADDRESS_LENGTH);
    expect(decodeSparkAddress(bech32)).toBeUndefined();
  });

  it.each([
    ['Spark testnet', 'sparkt'],
    ['Spark regtest', 'sparkrt'],
    ['Spark signet', 'sparks'],
    ['Spark local', 'sparkl'],
    ['legacy Spark mainnet', 'sp'],
    ['legacy Spark testnet', 'spt'],
    ['legacy Spark regtest', 'sprt'],
    ['Bitcoin mainnet', 'bc'],
  ])('refuses the %s prefix', (_case, hrp) => {
    expect(decodeSparkAddress(encodeSpark(sparkPayload(KEY_G), hrp))).toBeUndefined();
  });

  it('refuses another prefix of the same length', () => {
    const other = encodeSpark(sparkPayload(KEY_G), 'sparx');
    expect(other).toHaveLength(SPARK_ADDRESS_LENGTH);
    expect(decodeSparkAddress(other)).toBeUndefined();
  });

  it.each([
    ['invoice fields (field 2)', [...sparkPayload(KEY_G), 0x12, 0x04, 0x0a, 0x02, 0x08, 0x01]],
    ['a signature (field 3)', [...sparkPayload(KEY_G), 0x1a, 0x40, ...new Array(64).fill(1)]],
    ['invoice fields and a signature', [...sparkPayload(KEY_G), 0x12, 0x00, 0x1a, 0x40, ...new Array(64).fill(1)]],
    ['an x-only key', [0x0a, 0x20, ...hex(G_X)]],
    ['an uncompressed key', [0x0a, 0x41, 0x04, ...hex(G_X), ...new Array(32).fill(7)]],
    ['no key', [0x0a, 0x00]],
    ['an empty payload', []],
  ])('refuses a payload with %s', (_case, payload) => {
    expect(decodeSparkAddress(encodeSpark(payload))).toBeUndefined();
  });

  it.each([
    ['another field tag', [0x12, 0x21, ...hex(KEY_G)]],
    ['a wrong key length byte', [0x0a, 0x20, ...hex(KEY_G)]],
    ['a key prefix 0x04', [0x0a, 0x21, 0x04, ...hex(G_X)]],
    ['a key prefix 0x00', [0x0a, 0x21, 0x00, ...hex(G_X)]],
    ['an x equal to the field prime', sparkPayload(`02${SECP256K1_P_HEX}`)],
    ['an x above the field prime', sparkPayload(`03${'ff'.repeat(32)}`)],
    // 7 is no square mod p (p ≡ 1 mod 7 and p ≡ 3 mod 4), so no curve point has x = 0.
    ['an x that is on no curve point', sparkPayload(`02${'00'.repeat(32)}`)],
  ])('refuses a 35-byte payload with %s', (_case, payload) => {
    expect(payload).toHaveLength(35);
    const address = encodeSpark(payload);
    expect(address).toHaveLength(SPARK_ADDRESS_LENGTH);
    expect(decodeSparkAddress(address)).toBeUndefined();
  });

  it('answers 400 AddressInvalid through assertSparkAddress', () => {
    expect(walletCode(() => assertSparkAddress('sp1example'))).toEqual({ status: 400, code: 'AddressInvalid' });
    expect(walletCode(() => assertSparkAddress(VALID_SPARK_ADDRESS.toUpperCase()))).toEqual({
      status: 400,
      code: 'AddressInvalid',
    });
    expect(walletCode(() => assertSparkAddress(undefined))).toEqual({ status: 400, code: 'AddressInvalid' });
  });
});
