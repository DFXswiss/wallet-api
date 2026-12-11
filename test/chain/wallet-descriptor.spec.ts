import { HDKey } from '@scure/bip32';
import { BITCOIN_NETWORKS } from '../../src/bitcoin/bitcoin-network';
import {
  DESCRIPTOR_SCRIPT_TYPES,
  HARDENED_OFFSET,
  descriptorAccountKey,
  descriptorChecksum,
  descriptorScriptType,
  deriveAddress,
  normalizedDescriptor,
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
        publicKey: account.key(0, 0).publicKey,
      });
      expect(deriveAddress(descriptor, 1, 7).address).toBe(account.address(1, 7));
    }
    expect(account.address(0, 0).startsWith('bcrt1q')).toBe(true);
  });

  it('answers the key origin: the master fingerprint and the hardened account path', () => {
    const parsed = parseWalletDescriptor(account.descriptor, regtest);
    expect(parsed.origin).toEqual({
      fingerprint: account.fingerprint,
      path: [84 + HARDENED_OFFSET, 1 + HARDENED_OFFSET, HARDENED_OFFSET],
    });
    expect(parseWalletDescriptor(`wpkh([DEADBEEF/84H/1H/7H]${key}/<0;1>/*)`, regtest).origin).toEqual({
      fingerprint: 0xdeadbeef,
      path: [84 + HARDENED_OFFSET, 1 + HARDENED_OFFSET, 7 + HARDENED_OFFSET],
    });
    expect(
      parseWalletDescriptor(`sh(wpkh([00000001/49h/1h/2h]${key}/<0;1>/*))`, regtest, DESCRIPTOR_SCRIPT_TYPES).origin,
    ).toEqual({ fingerprint: 1, path: [49 + HARDENED_OFFSET, 1 + HARDENED_OFFSET, 2 + HARDENED_OFFSET] });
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

describe('account descriptors of an imported seed (M-03 part B)', () => {
  // The BIP-39 seed of "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
  // without passphrase, the mnemonic of the test vectors of BIP-44, BIP-49, BIP-84, and BIP-86.
  const SEED = Buffer.from(
    '5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4',
    'hex',
  );
  const testnet = BITCOIN_NETWORKS.BitcoinTestnet4;
  const master = HDKey.fromMasterSeed(SEED);
  const testMaster = HDKey.fromMasterSeed(SEED, TEST_VERSIONS);
  const fingerprint = master.fingerprint.toString(16).padStart(8, '0');
  const xpub = (path: string) => master.derive(path).publicExtendedKey;
  const tpub = (path: string) => testMaster.derive(path).publicExtendedKey;

  it.each([
    // BIP-84 test vector.
    [
      `wpkh([${fingerprint}/84h/0h/0h]${xpub("m/84'/0'/0'")}/<0;1>/*)`,
      'wpkh',
      ['bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el'],
    ],
    // BIP-86 test vector.
    [
      `tr([${fingerprint}/86h/0h/0h]${xpub("m/86'/0'/0'")}/<0;1>/*)`,
      'tr',
      [
        'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
        'bc1p3qkhfews2uk44qtvauqyr2ttdsw7svhkl9nkm9s9c3x4ax5h60wqwruhk7',
      ],
    ],
    // BIP-44: the first receive address of the mnemonic.
    [`pkh([${fingerprint}/44h/0h/0h]${xpub("m/44'/0'/0'")}/<0;1>/*)`, 'pkh', ['1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA']],
  ])('derives the vectors of %s', (text, scriptType, [receive, change]) => {
    const descriptor = parseWalletDescriptor(text, mainnet, DESCRIPTOR_SCRIPT_TYPES);
    expect(descriptor.scriptType).toBe(scriptType);
    expect(descriptorScriptType(text)).toBe(scriptType);
    expect(deriveAddress(descriptor, 0, 0).address).toBe(receive);
    if (change) {
      expect(deriveAddress(descriptor, 1, 0).address).toBe(change);
    }
  });

  it('derives the BIP-49 test vector (testnet)', () => {
    const text = `sh(wpkh([${fingerprint}/49h/1h/0h]${tpub("m/49'/1'/0'")}/<0;1>/*))`;
    const descriptor = parseWalletDescriptor(text, testnet, DESCRIPTOR_SCRIPT_TYPES);
    expect(descriptor.scriptType).toBe('sh-wpkh');
    expect(descriptorScriptType(text)).toBe('sh-wpkh');
    expect(deriveAddress(descriptor, 0, 0).address).toBe('2Mww8dCYPUpKHofjgcXcBCEGmniw9CoaiD2');
  });

  it('keeps the passkey wallet to BIP-84 unless the caller allows more', () => {
    const tr = `tr([${fingerprint}/86h/0h/0h]${xpub("m/86'/0'/0'")}/<0;1>/*)`;
    expect(() => parseWalletDescriptor(tr, mainnet)).toThrow('not a BIP-84 account descriptor');
    expect(() => parseWalletDescriptor(tr, mainnet, ['wpkh', 'pkh'])).toThrow(
      'not an account descriptor of the types wpkh, pkh',
    );
  });

  it.each([
    ['the BIP-84 purpose under tr', `tr([deadbeef/84h/0h/0h]KEY/<0;1>/*)`, "m/84'/0'/0'"],
    ['the BIP-49 purpose under pkh', `pkh([deadbeef/49h/0h/0h]KEY/<0;1>/*)`, "m/49'/0'/0'"],
    ['wpkh without sh for BIP-49', `wpkh([deadbeef/49h/0h/0h]KEY/<0;1>/*)`, "m/49'/0'/0'"],
    ['sh without wpkh', `sh([deadbeef/49h/0h/0h]KEY/<0;1>/*)`, "m/49'/0'/0'"],
  ])('refuses %s', (_name, template, path) => {
    expect(() => parseWalletDescriptor(template.replace('KEY', xpub(path)), mainnet, DESCRIPTOR_SCRIPT_TYPES)).toThrow(
      'not an account descriptor',
    );
  });

  it('names the purpose of the type in the path and depth errors', () => {
    expect(() =>
      parseWalletDescriptor(`tr([deadbeef/86h/1h/0h]${xpub("m/86'/0'/0'")}/<0;1>/*)`, mainnet, DESCRIPTOR_SCRIPT_TYPES),
    ).toThrow('not the BIP-86 account path');
    expect(() =>
      parseWalletDescriptor(`pkh([deadbeef/44h/0h/0h]${xpub("m/44'/0'")}/<0;1>/*)`, mainnet, DESCRIPTOR_SCRIPT_TYPES),
    ).toThrow('not at the depth of a BIP-44 account key');
  });

  it('knows no type of another text', () => {
    expect(descriptorScriptType('raw(deadbeef)')).toBeUndefined();
  });

  it('stores every type with a lower-case fingerprint, h steps, and its checksum', () => {
    const key = xpub("m/49'/0'/0'");
    const stored = normalizedDescriptor(`sh(wpkh([DEADBEEF/49'/0'/0']${key}/<0;1>/*))`);
    const body = `sh(wpkh([deadbeef/49h/0h/0h]${key}/<0;1>/*))`;
    expect(stored).toBe(`${body}#${descriptorChecksum(body)}`);
    expect(() => parseWalletDescriptor(stored, mainnet, DESCRIPTOR_SCRIPT_TYPES)).not.toThrow();
  });
});

describe('account descriptors of an xpub wallet with any origin (POST wallets/descriptor)', () => {
  const master = HDKey.fromMasterSeed(Buffer.alloc(32, 9));
  const testMaster = HDKey.fromMasterSeed(Buffer.alloc(32, 9), TEST_VERSIONS);
  const xpub = (path: string) => master.derive(path).publicExtendedKey;
  const any = { anyOrigin: true };

  it('takes any origin path with the key at its depth, and answers that origin', () => {
    const multisigPath = `wpkh([deadbeef/48h/0h/0h/2h]${xpub("m/48'/0'/0'/2'")}/<0;1>/*)`;
    const parsed = parseWalletDescriptor(multisigPath, mainnet, DESCRIPTOR_SCRIPT_TYPES, any);
    expect(parsed.origin).toEqual({
      fingerprint: 0xdeadbeef,
      path: [48, 0, 0, 2].map((step) => step + HARDENED_OFFSET),
    });
    expect(deriveAddress(parsed, 1, 3).publicKey).toEqual(master.derive("m/48'/0'/0'/2'/1/3").publicKey);
    // Unhardened steps, the master key alone, and the account path of another network.
    expect(
      parseWalletDescriptor(`pkh([00000001/0/7]${xpub('m/0/7')}/<0;1>/*)`, mainnet, DESCRIPTOR_SCRIPT_TYPES, any)
        .origin,
    ).toEqual({ fingerprint: 1, path: [0, 7] });
    expect(
      parseWalletDescriptor(`tr([00000002]${xpub('m')}/<0;1>/*)`, mainnet, DESCRIPTOR_SCRIPT_TYPES, any).origin,
    ).toEqual({ fingerprint: 2, path: [] });
    const coin = `wpkh([00000003/84h/0h/0h]${testMaster.derive("m/84'/0'/0'").publicExtendedKey}/<0;1>/*)`;
    expect(parseWalletDescriptor(coin, regtest, DESCRIPTOR_SCRIPT_TYPES, any).scriptType).toBe('wpkh');
    // Without the option, a registered descriptor keeps the account path of its script type and network.
    expect(() => parseWalletDescriptor(multisigPath, mainnet, DESCRIPTOR_SCRIPT_TYPES)).toThrow();
    expect(() => parseWalletDescriptor(coin, regtest, DESCRIPTOR_SCRIPT_TYPES)).toThrow('account path');
    // A standard account descriptor reads the same with the option.
    const standard = `sh(wpkh([deadbeef/49h/0h/0h]${xpub("m/49'/0'/0'")}/<0;1>/*))`;
    expect(parseWalletDescriptor(standard, mainnet, DESCRIPTOR_SCRIPT_TYPES, any)).toEqual(
      parseWalletDescriptor(standard, mainnet, DESCRIPTOR_SCRIPT_TYPES),
    );
  });

  it.each([
    ['a key not at the depth of its origin', `wpkh([deadbeef/48h/0h/0h]${xpub("m/48'/0'/0'/2'")}/<0;1>/*)`, 'depth'],
    ['a key of another network', `wpkh([deadbeef/48h/1h]${xpub("m/48'/1'")}/<0;1>/*)`, 'extended public key'],
    ['a private key', `wpkh([deadbeef/48h]${master.derive("m/48'").privateExtendedKey}/<0;1>/*)`, 'private key'],
    ['a text that is no account descriptor', 'wpkh([deadbeef/48h]not-a-key/<0;1>/*)', 'account descriptor'],
    ['a step beyond 2^31', `wpkh([deadbeef/2147483648]${xpub('m/0')}/<0;1>/*)`, 'account descriptor'],
    ['a script type that is not allowed', `tr([deadbeef/48h]${xpub("m/48'")}/<0;1>/*)`, 'account descriptor'],
  ])('refuses %s', (_case, text, message) => {
    const network = message === 'extended public key' ? regtest : mainnet;
    const allowed = text.startsWith('tr(') ? (['wpkh'] as const) : DESCRIPTOR_SCRIPT_TYPES;
    expect(() => parseWalletDescriptor(text, network, allowed, any)).toThrow(message);
  });
});
