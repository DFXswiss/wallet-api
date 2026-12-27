import { createHash } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import { bech32, bech32m } from '@scure/base';
import {
  MAINNET_SSP_IDENTITY_PUBLIC_KEY,
  SIMULATED_NODE_PUBLIC_KEY,
  SIMULATED_OPERATORS,
  bytesOf,
  compressedKey,
  encodeInvoice,
  invoiceAmountSats,
  sparkAddressIdentity,
  sparkAddressOf,
  verifyCompact,
} from '../../../support/spark-simulator/simulator-formats';
import { importSparkSdk } from '../../../../src/sync/spark/sdk-port';
import { classifySparkDestination } from '../../../../src/spark/spark-destination';
import { KEY_G, VALID_SPARK_ADDRESS } from '../../../spark-address.fixtures';
import { FakeDevice } from './fake-device';

const invoice = (amountSats: number | null, description = 'tea') =>
  encodeInvoice(
    { paymentHash: '11'.repeat(32), amountSats, description, timestamp: 1_800_000_000, expirySeconds: 86_400 },
    Buffer.alloc(32, 7),
  );

describe('Spark simulator formats (mainnet shapes, no network)', () => {
  it('pins the mainnet SSP identity the device pins, as the installed SDK reports it', async () => {
    const sdk = (await importSparkSdk()) as {
      defaultServerConfig(network: string): { sparkConfig: { sspConfig: { identityPublicKey: string } } };
    };
    expect(sdk.defaultServerConfig('mainnet').sparkConfig.sspConfig.identityPublicKey).toBe(
      MAINNET_SSP_IDENTITY_PUBLIC_KEY,
    );
  });

  it('has three simulated operators with threshold 2, under the operator keys the device pins', async () => {
    const sdk = (await importSparkSdk()) as {
      defaultServerConfig(network: string): {
        sparkConfig: { signingOperators: { id: number; identifier: string; identityPublicKey: string }[] };
      };
    };
    // The device refuses every other operator set (`@dfx.swiss/wallet`, sign policy `pinnedOperators`).
    const real = sdk
      .defaultServerConfig('mainnet')
      .sparkConfig.signingOperators.map((op) => ({ id: op.id, identifier: op.identifier, key: op.identityPublicKey }));
    expect(
      SIMULATED_OPERATORS.map((operator) => ({
        id: operator.id,
        identifier: Buffer.from(operator.identifier.bytes).toString('hex'),
        key: Buffer.from(operator.publicKey).toString('hex'),
      })),
    ).toEqual(real);
    for (const operator of SIMULATED_OPERATORS) {
      expect(compressedKey(Buffer.from(operator.publicKey).toString('hex'))).toBeDefined();
    }
    expect(compressedKey(SIMULATED_NODE_PUBLIC_KEY)).toBeDefined();
  });

  it('writes the plain mainnet Spark address of an identity, the one wallet-api and the device accept', () => {
    expect(sparkAddressOf(KEY_G)).toBe(VALID_SPARK_ADDRESS);
    expect(sparkAddressIdentity(VALID_SPARK_ADDRESS)).toBe(KEY_G);
    const address = sparkAddressOf(new FakeDevice(5).identity);
    expect(classifySparkDestination(address)).toEqual({ kind: 'sparkAddress', destination: address });
  });

  it.each([
    ['no bech32m', 'spark1notanaddress'],
    ['another prefix', bech32m.encode('sparkrt', bech32m.toWords(Buffer.from(`0a21${KEY_G}`, 'hex')))],
    ['a raw key payload', bech32m.encode('spark', bech32m.toWords(Buffer.from(KEY_G, 'hex')))],
    [
      'a key that is no point',
      bech32m.encode('spark', bech32m.toWords(Buffer.from(`0a2102${'ff'.repeat(32)}`, 'hex'))),
    ],
  ])('reads no identity from %s', (_label, address) => {
    expect(sparkAddressIdentity(address)).toBeUndefined();
  });

  it('accepts only compressed keys in lower-case hex', () => {
    expect(compressedKey(KEY_G)?.toString('hex')).toBe(KEY_G);
    expect(compressedKey(KEY_G.toUpperCase())).toBeUndefined();
    expect(compressedKey(`02${'ff'.repeat(32)}`)).toBeUndefined();
    const uncompressed =
      '0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8';
    expect(compressedKey(uncompressed)).toBeUndefined();
  });

  it('signs BOLT11 invoices on Bitcoin mainnet that wallet-api accepts, for every length of description', () => {
    for (let length = 0; length < 9; length++) {
      const text = 'x'.repeat(length);
      for (const amount of [null, 1, 123_456]) {
        const paymentRequest = invoice(amount, text);
        expect(classifySparkDestination(paymentRequest)).toEqual({ kind: 'bolt11', destination: paymentRequest });
        expect(invoiceAmountSats(paymentRequest)).toBe(amount);
      }
    }
    // The node signature recovers to the simulated node's key (BOLT #11: over the HRP and the data words).
    const paymentRequest = invoice(1);
    expect(paymentRequest.startsWith('lnbc10n1')).toBe(true);
    const { prefix, words } = bech32.decode(paymentRequest as `${string}1${string}`, 2048);
    const data = words.slice(0, -104);
    const signature = bech32.fromWords(words.slice(-104));
    let bits = '';
    for (const word of data) {
      bits += word.toString(2).padStart(5, '0');
    }
    bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
    const bytes = Buffer.from((bits.match(/.{8}/g) as string[]).map((byte) => parseInt(byte, 2)));
    const digest = createHash('sha256')
      .update(Buffer.concat([Buffer.from(prefix), bytes]))
      .digest();
    const recovered = secp256k1.Signature.fromCompact(signature.slice(0, 64))
      .addRecoveryBit(signature[64])
      .recoverPublicKey(digest)
      .toRawBytes(true);
    expect(Buffer.from(recovered).toString('hex')).toBe(SIMULATED_NODE_PUBLIC_KEY);
  });

  it.each([
    ['lnbc1m', 100_000],
    ['lnbc1u', 100],
    ['lnbc1n', 1],
    ['lnbc10p', 1],
    ['lnbc1', 100_000_000],
  ])('reads the amount of %s as %d sats (a fraction rounded up)', (hrp, sats) => {
    const words = bech32.decode(invoice(null) as `${string}1${string}`, 2048).words;
    expect(invoiceAmountSats(bech32.encode(hrp, words, 2048))).toBe(sats);
  });

  it.each([
    ['no invoice', 'lnbc1qqqq'],
    [
      'a testnet invoice',
      bech32.encode('lntb10n', bech32.decode(invoice(1) as `${string}1${string}`, 2048).words, 2048),
    ],
    [
      'a fraction of a millisatoshi',
      bech32.encode('lnbc1p', bech32.decode(invoice(1) as `${string}1${string}`, 2048).words, 2048),
    ],
    ['a zero amount', bech32.encode('lnbc0n', bech32.decode(invoice(1) as `${string}1${string}`, 2048).words, 2048)],
    ['too few words', bech32.encode('lnbc10n', [0, 1, 2, 3], 2048)],
  ])('refuses %s', (_label, text) => {
    expect(invoiceAmountSats(text)).toBeUndefined();
  });

  it('verifies compact signatures of SHA-256 of a message by a key', () => {
    const device = new FakeDevice(1);
    const message = Buffer.from('hello');
    const signature = Buffer.from(device.sign(message));
    expect(verifyCompact(signature, message, device.identity)).toBe(true);
    expect(verifyCompact(signature, Buffer.from('other'), device.identity)).toBe(false);
    expect(verifyCompact(signature.subarray(1), message, device.identity)).toBe(false);
    expect(verifyCompact(signature, message, 'not a key')).toBe(false);
    expect(verifyCompact(signature, message, `02${'ff'.repeat(32)}`)).toBe(false);
    expect(verifyCompact(Buffer.alloc(64), message, device.identity)).toBe(false);
  });

  it('reads the byte forms of the SDK', () => {
    expect(bytesOf(new Uint8Array([1, 2]))).toEqual(Buffer.from([1, 2]));
    expect(bytesOf([0, 255])).toEqual(Buffer.from([0, 255]));
    expect(bytesOf([256])).toBeUndefined();
    expect(bytesOf('01')).toBeUndefined();
  });
});
