import { HDKey } from '@scure/bip32';
import { BITCOIN_NETWORKS } from '../../src/bitcoin/bitcoin-network';
import {
  descriptorAccountKey,
  descriptorChecksum,
  deriveAddress,
  parseWalletDescriptor,
} from '../../src/bitcoin/chain/wallet-descriptor';
import { TEST_VERSIONS, testAccount } from '../sync/support/chain-fixtures';

const regtest = BITCOIN_NETWORKS.BitcoinRegtest;
const mainnet = BITCOIN_NETWORKS.Bitcoin;

describe('descriptor checksum (BIP-380)', () => {
  it('matches the test vectors', () => {
    expect(descriptorChecksum('raw(deadbeef)')).toBe('89f8spxm');
    expect(
      descriptorChecksum(
        "sh(multi(2,[00000000/111'/222]xprvA1RpRA33e1JQ7ifknakTFpgNXPmW2YvmhqLQYMmrj4xJXXWYpDPS3xz7iAxn8L39njGVyuoseXzU6rcxFLJ8HFsTjSyQbLYnMpCqE2VbFWc,xprv9uPDJpEQgRQfDcW7BkF7eTya6RPxXeJCqCJGHuCJ4GiRVLzkTXBAJMu2qaMWPrS7AANYqdq6vcBcBUdJCVVFceUvJFjaPdGZ2y9WACViL4L/0))",
      ),
    ).toBe('ggrsrxfy');
  });

  it('refuses characters outside the descriptor set', () => {
    expect(descriptorChecksum('wpkh(ä)')).toBeUndefined();
  });

  it('covers inputs whose length leaves one or two symbols in the last group', () => {
    expect(descriptorChecksum('a')).toHaveLength(8);
    expect(descriptorChecksum('ab')).toHaveLength(8);
  });
});

describe('wallet descriptor', () => {
  const account = testAccount(Buffer.alloc(32, 7));

  it('parses a BIP-84 account descriptor with or without checksum and derives its addresses', () => {
    for (const text of [account.descriptor, account.body, `  ${account.descriptor} `]) {
      const descriptor = parseWalletDescriptor(text, regtest);
      expect(deriveAddress(descriptor, 0, 0)).toEqual({
        chain: 0,
        index: 0,
        address: account.address(0, 0),
        script: account.script(0, 0),
      });
      expect(deriveAddress(descriptor, 1, 7).address).toBe(account.address(1, 7));
    }
    expect(account.address(0, 0).startsWith('bcrt1q')).toBe(true);
  });

  const key = account.body.match(/\](tpub[^/]+)\//)?.[1] as string;

  it('accepts hardened steps written with apostrophes or H, and any account number', () => {
    expect(() => parseWalletDescriptor(`wpkh([deadbeef/84'/1'/0']${key}/<0;1>/*)`, regtest)).not.toThrow();
    expect(() => parseWalletDescriptor(`wpkh([DEADBEEF/84H/1H/7H]${key}/<0;1>/*)`, regtest)).not.toThrow();
  });

  it.each([
    ['a wrong checksum', () => `${account.body}#aaaaaaaa`, 'checksum does not match'],
    ['two checksums', () => `${account.descriptor}#x`, 'checksum does not match'],
    ['another script type', () => account.body.replace('wpkh(', 'tr('), 'not a BIP-84 account descriptor'],
    ['only receive addresses', () => account.body.replace('<0;1>', '0'), 'not a BIP-84 account descriptor'],
    ['no origin', () => `wpkh(${key}/<0;1>/*)`, 'not a BIP-84 account descriptor'],
    ['another purpose', () => `wpkh([deadbeef/44h/1h/0h]${key}/<0;1>/*)`, 'not a BIP-84 account descriptor'],
    ['an unhardened step', () => `wpkh([deadbeef/84h/1h/0]${key}/<0;1>/*)`, 'not a BIP-84 account descriptor'],
    ['a longer path', () => `wpkh([deadbeef/84h/1h/0h/0]${key}/<0;1>/*)`, 'not a BIP-84 account descriptor'],
    ['the mainnet coin type', () => `wpkh([deadbeef/84h/0h/0h]${key}/<0;1>/*)`, 'not the BIP-84 account path'],
    [
      'an account beyond 2^31',
      () => `wpkh([deadbeef/84h/1h/2147483648h]${key}/<0;1>/*)`,
      'not the BIP-84 account path',
    ],
  ])('refuses %s', (_name, text, message) => {
    expect(() => parseWalletDescriptor(text(), regtest)).toThrow(message);
  });

  it('refuses the testnet coin type on mainnet', () => {
    const master = HDKey.fromMasterSeed(Buffer.alloc(32, 9));
    const xpub = master.derive("m/84'/0'/0'").publicExtendedKey;
    expect(() => parseWalletDescriptor(`wpkh([deadbeef/84h/0h/0h]${xpub}/<0;1>/*)`, mainnet)).not.toThrow();
    expect(() => parseWalletDescriptor(`wpkh([deadbeef/84h/1h/0h]${xpub}/<0;1>/*)`, mainnet)).toThrow(
      'not the BIP-84 account path',
    );
  });

  it('refuses a key that is not at the depth of an account key', () => {
    const master = HDKey.fromMasterSeed(Buffer.alloc(32, 9), TEST_VERSIONS);
    for (const path of ["m/84'/1'", "m/84'/1'/0'/0"]) {
      const tpub = master.derive(path).publicExtendedKey;
      expect(() => parseWalletDescriptor(`wpkh([deadbeef/84h/1h/0h]${tpub}/<0;1>/*)`, regtest)).toThrow(
        'not at the depth of a BIP-84 account key',
      );
    }
  });

  it('refuses the key of another network', () => {
    expect(() => parseWalletDescriptor(`wpkh([deadbeef/84h/0h/0h]${key}/<0;1>/*)`, mainnet)).toThrow(
      'descriptor key is not an extended public key of this network',
    );
  });

  it('identifies the account key by chain code and public key, not by its encoding', () => {
    const parsed = parseWalletDescriptor(account.descriptor, regtest);
    const identity = descriptorAccountKey(parsed);
    expect(identity).toBe(
      Buffer.concat([parsed.key.chainCode as Uint8Array, parsed.key.publicKey as Uint8Array]).toString('hex'),
    );
    expect(identity).toMatch(/^[0-9a-f]{130}$/);
    const other = new HDKey({
      versions: TEST_VERSIONS,
      depth: 3,
      parentFingerprint: 0x01020304,
      index: 0x80000005,
      chainCode: parsed.key.chainCode as Uint8Array,
      publicKey: parsed.key.publicKey as Uint8Array,
    }).publicExtendedKey;
    expect(other).not.toBe(key);
    const reencoded = parseWalletDescriptor(`wpkh([deadbeef/84h/1h/5h]${other}/<0;1>/*)`, regtest);
    expect(descriptorAccountKey(reencoded)).toBe(identity);
    expect(descriptorAccountKey(parseWalletDescriptor(testAccount(Buffer.alloc(32, 8)).descriptor, regtest))).not.toBe(
      identity,
    );
  });

  it('refuses a private key', () => {
    const master = HDKey.fromMasterSeed(Buffer.alloc(32, 9), TEST_VERSIONS);
    const xprv = master.derive("m/84'/1'/0'").privateExtendedKey;
    expect(() => parseWalletDescriptor(`wpkh([deadbeef/84h/1h/0h]${xprv}/<0;1>/*)`, regtest)).toThrow(
      'descriptor holds a private key',
    );
  });
});
