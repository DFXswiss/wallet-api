import { HDKey } from '@scure/bip32';
import { BITCOIN_NETWORKS } from '../../src/bitcoin/bitcoin-network';
import { descriptorChecksum, deriveAddress, parseWalletDescriptor } from '../../src/bitcoin/chain/wallet-descriptor';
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

  it('accepts an origin with apostrophes and none at all', () => {
    const key = account.body.match(/\](tpub[^/]+)\//)?.[1] as string;
    expect(() => parseWalletDescriptor(`wpkh([deadbeef/84'/1'/0']${key}/<0;1>/*)`, regtest)).not.toThrow();
    expect(() => parseWalletDescriptor(`wpkh(${key}/<0;1>/*)`, regtest)).not.toThrow();
  });

  it.each([
    ['a wrong checksum', () => `${account.body}#aaaaaaaa`, 'checksum does not match'],
    ['two checksums', () => `${account.descriptor}#x`, 'checksum does not match'],
    ['another script type', () => account.body.replace('wpkh(', 'tr('), 'not a BIP-84 account descriptor'],
    ['only receive addresses', () => account.body.replace('<0;1>', '0'), 'not a BIP-84 account descriptor'],
  ])('refuses %s', (_name, text, message) => {
    expect(() => parseWalletDescriptor(text(), regtest)).toThrow(message);
  });

  it('refuses the key of another network', () => {
    expect(() => parseWalletDescriptor(account.body, mainnet)).toThrow(
      'descriptor key is not an extended public key of this network',
    );
  });

  it('refuses a private key', () => {
    const master = HDKey.fromMasterSeed(Buffer.alloc(32, 9), TEST_VERSIONS);
    const xprv = master.derive("m/84'/1'/0'").privateExtendedKey;
    expect(() => parseWalletDescriptor(`wpkh(${xprv}/<0;1>/*)`, regtest)).toThrow('descriptor holds a private key');
  });
});
