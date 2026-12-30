import { secp256k1 } from '@noble/curves/secp256k1';
import { HDKey } from '@scure/bip32';
import { pbkdf2Sync } from 'node:crypto';
import { AddressChain, descriptorChecksum } from '../src/bitcoin/chain/wallet-descriptor';
import { signedMessageHash } from '../src/bitcoin/signed-message';
import { TestCosigner } from './ultra.fixtures';

/**
 * The 2-of-3 key set of DFXswiss/packages (`packages/wallet/src/__tests__/multisig-fixtures.ts` and
 * `multisig-keys.test.ts`): three published BIP-39 test vectors without passphrase, at `m/48'/coin'/0'/2'`. Both
 * repositories hold the same values, so a key set of the app is the one this service registers. The first seed is the
 * DFX Web Wallet, whose key at this path is a frozen derivation (CONTRIBUTING.md), the others are the devices.
 */
export const WORDS = {
  '73c5da0a': 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  b8688df1: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  '3f635a63': 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong',
} as const;
export type Fingerprint = keyof typeof WORDS;
export const WALLET_KEY = '73c5da0a';
export const DEVICE_A = 'b8688df1';
export const DEVICE_B = '3f635a63';

export type CoinType = 0 | 1;

/** The account keys at `m/48'/0'/0'/2'` and `m/48'/1'/0'/2'`. */
export const XPUBS: Record<CoinType, Record<Fingerprint, string>> = {
  0: {
    '73c5da0a':
      'xpub6DkFAXWQ2dHxq2vatrt9qyA3bXYU4ToWQwCHbf5XB2mSTexcHZCeKS1VZYcPoBd5X8yVcbXFHJR9R8UCVpt82VX1VhR28mCyxUFL4r6KFrf',
    b8688df1:
      'xpub6FQya7zGhR92kacYsNnjreouvnHJMpXYsUXnW6NJJAJRCKsa26TzDy4LdnGhEurr3d6y1J8PJ7EEMKQp74XTqYvmGJNogYXSKDszYHtF8mX',
    '3f635a63':
      'xpub6FHZCoNb3tg3o1GAJQxSwgFNF8mLRtTk2GgkF7n5rwzoxBhUEdFWa8cyZRHqytAzKZWsKz8627cQEMCCfR5GDSv6yXegqirpgDUX41Pxybr',
  },
  1: {
    '73c5da0a':
      'tpubDFH9dgzveyD8zTbPUFuLrGmCydNvxehyNdUXKJAQN8x4aZ4j6UZqGfnqFrD4NqyaTVGKbvEW54tsvPTK2UoSbCC1PJY8iCNiwTL3RWZEheQ',
    b8688df1:
      'tpubDEfobrrtptRTbKf4gysDhoabneABDTAcdj3Vbn4XwPsLE2pmqpizSPRG6zHsbAMuiSgWmWPsYCLHTKTPpyrGJ5rAoTpKoQNZcxodiPf2tSJ',
    '3f635a63':
      'tpubDFPtPArj4GzBEFHohegg1Xatrc1Fi9oSox5LzuSRX91miwQxuUrEpBxpvDRsmZYJKYFhgdK3UStsjC8JKXfUbMinjFqiEM4uNwzVaCaHpys',
  },
};

/** The keys in the order of the text of their extended keys: the one form of the key set. */
export const KEY_ORDER: Record<CoinType, Fingerprint[]> = {
  0: [WALLET_KEY, DEVICE_B, DEVICE_A],
  1: [DEVICE_A, WALLET_KEY, DEVICE_B],
};

type AddressVector = [chain: AddressChain, index: number, address: string];

const TEST_ADDRESSES: AddressVector[] = [
  [0, 0, 'tb1qmv9kucx4tjtyfwddc3698p2flxqvts89n8kllr0hvdv7qs4z476s70nuf5'],
  [0, 7, 'tb1qjfta5chhq5w8ay6mq906spqzg2ynn7m3ax7qaeckvwra92z66zvq353sry'],
  [1, 0, 'tb1qp58f8l2cmpl8wx5ms7gcr7zfamsspr47rn45j4z3v6drakeffk6q6ezllu'],
  [1, 7, 'tb1qcjmz5ssrcljzhhvgwu3s9zkeglsaqvkt5zs0gpdhrznm3jfxutaqdr3myg'],
];

/**
 * The checksums and addresses of the key set, made with Bitcoin Core 29.2, not with this service or its libraries:
 * `getdescriptorinfo` for the checksum and `deriveaddresses "<descriptor>" "[0,7]"` for the addresses, once per network
 * (`-chain=main`, `testnet4`, `signet` for Mutinynet, and `regtest`).
 */
export const CORE_VECTORS: { blockchain: string; coin: CoinType; checksum: string; addresses: AddressVector[] }[] = [
  {
    blockchain: 'Bitcoin',
    coin: 0,
    checksum: 'd9p6ar8k',
    addresses: [
      [0, 0, 'bc1qea2gkgeszr7wm66x2ejkgdxm9nhg9462sszn75zmkhazev0t02vs70kkll'],
      [0, 7, 'bc1qgnpyklrunnuacezmeynsn4qd7hkrwyaluad5p2v8g4khxvdc0z5sng9u9g'],
      [1, 0, 'bc1qc6p3lpt2e2wv0vukgyykx3ca8fhy6pvlfg7sgv8e3qej473jjmxs29860y'],
      [1, 7, 'bc1qgg8643uzrnxyffuhgx40h7qyt9crx75e5h2e7vxewmgnzassa39sgvkgcr'],
    ],
  },
  { blockchain: 'BitcoinTestnet4', coin: 1, checksum: 'dx8qxlh6', addresses: TEST_ADDRESSES },
  { blockchain: 'BitcoinMutinynet', coin: 1, checksum: 'dx8qxlh6', addresses: TEST_ADDRESSES },
  {
    blockchain: 'BitcoinRegtest',
    coin: 1,
    checksum: 'dx8qxlh6',
    addresses: [
      [0, 0, 'bcrt1qmv9kucx4tjtyfwddc3698p2flxqvts89n8kllr0hvdv7qs4z476snke6uw'],
      [0, 7, 'bcrt1qjfta5chhq5w8ay6mq906spqzg2ynn7m3ax7qaeckvwra92z66zvqudmkk7'],
      [1, 0, 'bcrt1qp58f8l2cmpl8wx5ms7gcr7zfamsspr47rn45j4z3v6drakeffk6qhqge2x'],
      [1, 7, 'bcrt1qcjmz5ssrcljzhhvgwu3s9zkeglsaqvkt5zs0gpdhrznm3jfxutaqq6ma3j'],
    ],
  },
];

/** The proof of the wallet key over the nonce `0123456789abcdef` twice, for the key set on mainnet and on regtest. */
export const PROOF_NONCE = '0123456789abcdef0123456789abcdef';
export const WALLET_PROOFS: Record<CoinType, string> = {
  0: '2817ba3571e4d42adf68fc37c71d4b71a746dd6aa629ee74af4a3c985cbe0c3add68534dbe831300cc0f75e9fcf0439ef94d076dc9b8ffe1e6bcd7a3e120fbb0e5',
  1: '287603297ca94d3afd508bc0a66103d085d39250aad5c539c66c7b3fcc18da82d53a3c4737111189b633e52603c6fc6526ecec9f2079bf4ae9cbcd1e1098745692',
};

const VERSIONS = {
  0: { private: 0x0488ade4, public: 0x0488b21e },
  1: { private: 0x04358394, public: 0x043587cf },
};

const keyCache = new Map<string, TestCosigner>();

/** The key of one seed, derived in the test from its words. */
export function keyOf(fingerprint: Fingerprint, coin: CoinType = 1): TestCosigner {
  const name = `${fingerprint}/${coin}`;
  const cached = keyCache.get(name);
  if (cached) {
    return cached;
  }
  // The BIP-39 seed of the words, without passphrase.
  const seed = pbkdf2Sync(WORDS[fingerprint], 'mnemonic', 2048, 64, 'sha512');
  const root = HDKey.fromMasterSeed(seed, VERSIONS[coin]);
  const key = {
    fingerprint: root.fingerprint.toString(16).padStart(8, '0'),
    account: root.derive(`m/48'/${coin}'/0'/2'`),
  };
  keyCache.set(name, key);
  return key;
}

/** One key of a descriptor as a coordinator writes it. */
export const named = (fingerprint: Fingerprint, coin: CoinType = 1, chains = '<0;1>', hardened = 'h'): string =>
  `[${fingerprint}/48${hardened}/${coin}${hardened}/0${hardened}/2${hardened}]${XPUBS[coin][fingerprint]}/${chains}/*`;

/** The key set with its keys in `order`, without a checksum. */
export const keySetBody = (
  order: readonly Fingerprint[] = KEY_ORDER[1],
  coin: CoinType = 1,
  chains?: string,
  hardened?: string,
): string => `wsh(sortedmulti(2,${order.map((key) => named(key, coin, chains, hardened)).join(',')}))`;

export const withChecksum = (body: string): string => `${body}#${descriptorChecksum(body)}`;

/** The proof of one key: the signed message of the key at `<account path>/0/0`, as a BitBox02 or the wallet signs it. */
export function proofOf(cosigner: TestCosigner, message: string): { fingerprint: string; signature: string } {
  const key = cosigner.account.deriveChild(0).deriveChild(0);
  const signature = secp256k1.sign(new Uint8Array(signedMessageHash(message)), key.privateKey as Uint8Array);
  return {
    fingerprint: cosigner.fingerprint,
    signature: Buffer.concat([
      Buffer.from([39 + signature.recovery]),
      Buffer.from(signature.toCompactRawBytes()),
    ]).toString('base64'),
  };
}
