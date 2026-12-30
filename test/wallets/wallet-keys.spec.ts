import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { createHash } from 'node:crypto';
import { BITCOIN_NETWORKS } from '../../src/bitcoin/bitcoin-network';
import { deriveAddress, descriptorChecksum } from '../../src/bitcoin/chain/wallet-descriptor';
import {
  MAX_KEY_DECODES,
  base58check as decodeBase58Check,
  findPlaintextSecret as findSecret,
  looksLikePlaintextSecret as looksLikeSecret,
} from '../../src/encrypted-secret/plaintext-secret';
import {
  candidateAddresses,
  extendedKeyCandidates,
  parseAccountDescriptor,
  parseExtendedKey,
  publicKeyAddresses,
} from '../../src/wallets/wallet-keys';
import {
  COMPRESSED_G,
  MNEMONIC,
  UNCOMPRESSED_G,
  VERSIONS,
  WIF_MAIN,
  WIF_TEST,
  WIF_UNCOMPRESSED,
  accountKey,
  base58check,
  fingerprint,
  master,
} from './fixtures';

/** A ciphertext of the largest size, 4096 pseudo-random bytes in base64url, as the device sends one. */
const CIPHERTEXT = Buffer.concat(
  Array.from({ length: 128 }, (_v, n) => createHash('sha256').update(`block ${n}`).digest()),
).toString('base64url');

const MAIN = BITCOIN_NETWORKS.Bitcoin;
const REGTEST = BITCOIN_NETWORKS.BitcoinRegtest;

/** The code of the wallet error `run` throws. */
function code(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return `${(error as any).getStatus()} ${(error as any).getResponse().code}`;
  }
  throw new Error('Expected a refusal');
}

describe('secrets in a request', () => {
  it.each([
    ['a compressed WIF on mainnet', WIF_MAIN],
    ['a compressed WIF on testnet', WIF_TEST],
    ['an uncompressed WIF', WIF_UNCOMPRESSED],
    ['an xprv', master('x').privateExtendedKey],
    ['a zprv', accountKey('z', "m/84'/0'/0'").privateExtendedKey],
    ['a tprv', accountKey('t', "m/84'/1'/0'").privateExtendedKey],
    ['a mnemonic of 12 words', MNEMONIC],
    ['a mnemonic of 24 words with other white space', `${MNEMONIC}\n${MNEMONIC.replace(/ /g, '\t')}`],
    ['a mnemonic in another script', Array.from({ length: 12 }, () => 'слово').join(' ')],
    ['a raw private key in hex', 'ab'.repeat(32)],
    ['a raw private key with 0x', `0x${'AB'.repeat(32)}`],
    ['a secret with white space around it', `  ${WIF_MAIN}\n`],
  ])('finds %s', (_case, text) => {
    expect(looksLikeSecret(text)).toBe(true);
  });

  it.each([
    ['an address', 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080'],
    ['an xpub', master('x').publicExtendedKey],
    ['a tpub', accountKey('t', "m/84'/1'/0'").publicExtendedKey],
    ['a UUID', '00000000-0000-4000-8000-000000000001'],
    ['eleven words', MNEMONIC.split(' ').slice(1).join(' ')],
    ['a compressed public key', COMPRESSED_G],
    ['a base58 text with a wrong checksum', `${WIF_MAIN.slice(0, -1)}${WIF_MAIN.endsWith('1') ? '2' : '1'}`],
    ['a base58check text of another version', base58check(Buffer.concat([Buffer.from([0x81]), Buffer.alloc(32, 1)]))],
    [
      'a WIF payload without the compression flag',
      base58check(Buffer.concat([Buffer.from([0x80]), Buffer.alloc(33, 2)])),
    ],
    ['an empty text', ''],
  ])('does not take %s for a secret', (_case, text) => {
    expect(looksLikeSecret(text)).toBe(false);
  });

  it('decodes base58check texts and nothing else', () => {
    expect(decodeBase58Check('')).toBeUndefined();
    expect(decodeBase58Check('1'.repeat(121))).toBeUndefined();
    expect(decodeBase58Check('0OIl')).toBeUndefined();
    // Leading zeros and a too short text.
    expect(decodeBase58Check('1111')).toBeUndefined();
    expect(decodeBase58Check(base58check(Buffer.from([0, 0, 5])))).toEqual(Buffer.from([0, 0, 5]));
  });

  it('walks a body: values, keys, field names, depth, and the opaque fields', () => {
    expect(findSecret(undefined)).toBe(false);
    expect(findSecret(null)).toBe(false);
    expect(findSecret(42)).toBe(false);
    expect(findSecret({ blockchain: 'Bitcoin', addresses: ['a', 'b'], n: 1 })).toBe(false);
    expect(findSecret({ addresses: ['a', WIF_MAIN] })).toBe(true);
    expect(findSecret({ nested: { deeper: [{ value: MNEMONIC }] } })).toBe(true);
    expect(findSecret({ [WIF_MAIN]: 1 })).toBe(true);
    expect(findSecret({ password: 'x' })).toBe(true);
    expect(findSecret({ private_key: 'x' })).toBe(true);
    expect(findSecret({ Mnemonic: 'x' })).toBe(true);
    let deep: unknown = 'leaf';
    for (let n = 0; n < 9; n++) {
      deep = { n: deep };
    }
    expect(findSecret(deep)).toBe(true);
    // The device's ciphertexts are scanned as well: a secret next to or inside them is found, the ciphertext is not.
    expect(findSecret({ payload: { v: 1, ciphertext: CIPHERTEXT, nonce: 'Q'.repeat(16) } })).toBe(false);
    expect(findSecret({ payload: { ciphertext: CIPHERTEXT, mnemonic: 'x' } })).toBe(true);
    expect(findSecret({ slots: [{ wrappedKey: 'Q'.repeat(64), password: 'x' }] })).toBe(true);
    expect(findSecret({ slots: [{ credentialId: WIF_MAIN }] })).toBe(true);
  });

  it('finds a private key inside a longer text', () => {
    const xprv = accountKey('x', "m/84'/0'/0'").privateExtendedKey;
    expect(looksLikeSecret(`[01020304/84'/0'/0']${xprv}`)).toBe(true);
    expect(looksLikeSecret(`wpkh([01020304/84h/0h/0h]${xprv}/<0;1>/*)#abcdefgh`)).toBe(true);
    expect(looksLikeSecret(`my key is ${WIF_MAIN}, keep it`)).toBe(true);
    // The public key in the same places is no secret, and neither is a long ciphertext.
    expect(looksLikeSecret(`[01020304/84'/0'/0']${accountKey('x', "m/84'/0'/0'").publicExtendedKey}`)).toBe(false);
    expect(looksLikeSecret(CIPHERTEXT)).toBe(false);
    // Glued to other base58 characters, or inside a run longer than any key.
    expect(looksLikeSecret(`abc${WIF_MAIN}xyz`)).toBe(true);
    expect(looksLikeSecret(`${'z'.repeat(100)}${xprv}${'z'.repeat(100)}`)).toBe(true);
    expect(looksLikeSecret(`9${WIF_TEST}`)).toBe(true);
  });

  it('finds a mnemonic with punctuation, numbering, or as a list of words', () => {
    const words = MNEMONIC.split(' ');
    expect(looksLikeSecret(words.join(','))).toBe(true);
    expect(looksLikeSecret(`${words.join(', ')}.`)).toBe(true);
    expect(looksLikeSecret(words.map((word, n) => `${n + 1}. ${word}`).join(' '))).toBe(true);
    expect(looksLikeSecret(words.map((word, n) => `${n + 1})${word}`).join(';'))).toBe(true);
    expect(findSecret({ phrase: words })).toBe(true);
    expect(findSecret({ phrase: words.map((word) => ` ${word} `) })).toBe(true);
    // Fewer words, or a list whose run of words other entries break, are no mnemonic.
    expect(findSecret({ phrase: words.slice(1) })).toBe(false);
    expect(findSecret({ addresses: [...words.slice(1), 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'] })).toBe(false);
    expect(findSecret({ list: [1, ...words.slice(1)] })).toBe(false);
    expect(findSecret({ list: [...words.slice(0, 6), { n: 1 }, ...words.slice(6)] })).toBe(false);
    expect(findSecret({ list: [...words.slice(0, 6), 'x1y', ...words.slice(6)] })).toBe(false);
  });

  it('finds a mnemonic with any separator, a label, more words, or numbered list entries', () => {
    const words = MNEMONIC.split(' ');
    for (const separator of ['-', '_', '.', '/', '|']) {
      expect(looksLikeSecret(words.join(separator))).toBe(true);
    }
    expect(looksLikeSecret(`Seed phrase: ${words.join(' ')}`)).toBe(true);
    expect(looksLikeSecret([...words, ...words, 'zoo'].join(' '))).toBe(true);
    expect(looksLikeSecret(words.map((word, n) => `${n + 1}${word}`).join(' '))).toBe(true);
    expect(findSecret({ list: [...words, ...words, 'x'] })).toBe(true);
    expect(findSecret({ phrase: words.map((word, n) => `${n + 1}. ${word}`) })).toBe(true);
    expect(findSecret({ phrase: words.map((word, n) => `${n + 1} ${word}`) })).toBe(true);
    expect(findSecret({ phrase: words.map((word) => `${word},`) })).toBe(true);
    expect(findSecret({ phrase: [...words.slice(0, -1), `${words[words.length - 1]}.`] })).toBe(true);
    expect(findSecret({ phrase: [words.slice(0, 6).join(' '), words.slice(6).join(' ')] })).toBe(true);
    expect(findSecret({ phrase: Object.fromEntries(words.map((word, n) => [String(n + 1), word])) })).toBe(true);
    // The texts of a body without a mnemonic stay accepted: script types, descriptors, many addresses.
    expect(looksLikeSecret('sh-wpkh')).toBe(false);
    expect(looksLikeSecret(`wpkh([01020304/84h/0h/0h]${master('x').publicExtendedKey}/<0;1>/*)`)).toBe(false);
    expect(
      findSecret({
        blockchain: 'Bitcoin',
        addresses: Array.from({ length: 50 }, () => 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'),
      }),
    ).toBe(false);
    // Device ciphertexts of every size up to 300 bytes.
    for (let size = 1; size <= 300; size++) {
      const bytes = Buffer.concat(
        Array.from({ length: Math.ceil(size / 32) }, (_v, n) => createHash('sha256').update(`${size}/${n}`).digest()),
      ).subarray(0, size);
      expect(findSecret({ ciphertext: bytes.toString('base64url') })).toBe(false);
    }
  });

  it('counts words as a person writes them, and joins only lists, never the fields of an object', () => {
    const words = MNEMONIC.split(' ');
    expect(looksLikeSecret(words.map((word) => word.toUpperCase()).join(' '))).toBe(true);
    expect(looksLikeSecret(words.map((word) => word[0].toUpperCase() + word.slice(1)).join(' '))).toBe(true);
    expect(looksLikeSecret(Array.from({ length: 12 }, () => '中').join(' '))).toBe(true);
    // A Chinese mnemonic is often written without separators: each Han character is a word.
    expect(findSecret({ note: '的一是在不了有和人这中大' })).toBe(true);
    expect(looksLikeSecret('助记词：的一是在不了有和人这中大。')).toBe(true);
    expect(looksLikeSecret('的一是在不了有和人这中')).toBe(false);
    // Mixed case and single letters are pieces of base64url, not words.
    expect(looksLikeSecret(words.map((word) => `${word.slice(0, -1)}${word.slice(-1).toUpperCase()}`).join(' '))).toBe(
      false,
    );
    expect(looksLikeSecret(Array.from({ length: 12 }, () => 'a').join('-'))).toBe(false);
    expect(findSecret(Object.fromEntries(words.map((word, n) => [`field${n}`, word])))).toBe(false);
    // A slot whose kind and ciphertext pieces once made twelve words in a row.
    const slotBody = {
      v: 1,
      id: '53a7d15e-0000-4000-8000-000000000001',
      kind: 'passkey-prf',
      credentialId: '_FVt_kF-JMcmSGlWcHXZGclQFizc-2I',
      nonce: 'sTchrU-73XrEfN-X',
      wrappedKey: 'rwIICTQ-D-NEwsLPDY_xT79blEX3UykgCDbUDkM2MA3tef0BwwxEU8SJ8mkg8U1v',
    };
    expect(findSecret({ slots: [slotBody] })).toBe(false);
    // Random slot bodies as the device sends them.
    for (let n = 0; n < 20_000; n++) {
      const random = (bytes: number, label: string) =>
        createHash('sha512').update(`${n}/${label}`).digest().subarray(0, bytes).toString('base64url');
      const body = {
        id: '00000000-0000-4000-8000-000000000001',
        payload: { v: 1, alg: 'A256GCM', nonce: random(12, 'p'), ciphertext: random(64, 'c') },
        slots: [{ ...slotBody, credentialId: random(16, 'k'), nonce: random(12, 'n'), wrappedKey: random(48, 'w') }],
      };
      expect(findSecret(body)).toBe(false);
    }
  });

  it('finds a mnemonic in NFKD, with its accents and dakuten as combining marks', () => {
    const spanish = Array.from({ length: 24 }, (_v, n) => (n % 2 ? 'ábaco' : 'acción').normalize('NFKD'));
    const japanese = Array.from({ length: 12 }, () => 'がっこう'.normalize('NFKD'));
    expect(spanish[0]).not.toBe(spanish[0].normalize('NFC'));
    expect(looksLikeSecret(spanish.join(' '))).toBe(true);
    expect(looksLikeSecret(japanese.join('　'))).toBe(true);
    expect(findSecret({ phrase: spanish.slice(0, 12) })).toBe(true);
    expect(findSecret({ phrase: japanese })).toBe(true);
  });

  it('counts a text that needs more decodes than the budget as a secret', () => {
    expect(looksLikeSecret('K'.repeat(MAX_KEY_DECODES + 60))).toBe(true);
    // The budget is shared by all strings of one body.
    const half = 'K'.repeat(MAX_KEY_DECODES / 2 + 51);
    expect(findSecret({ a: half })).toBe(false);
    expect(findSecret({ a: half, b: half, c: half })).toBe(true);
  });
});

describe('extended public keys', () => {
  it('turns a zpub without origin into a BIP-84 descriptor and derives the wallet addresses', () => {
    const key = accountKey('z', "m/84'/0'/0'");
    const { descriptor, parsed } = parseExtendedKey(MAIN, key.publicExtendedKey);
    const xpub = accountKey('x', "m/84'/0'/0'").publicExtendedKey;
    const body = `wpkh([00000000/84h/0h/0h]${xpub}/<0;1>/*)`;
    expect(descriptor).toBe(`${body}#${descriptorChecksum(body)}`);
    expect(parsed.scriptType).toBe('wpkh');
    expect(deriveAddress(parsed, 0, 0).address).toBe(
      btc.p2wpkh(key.deriveChild(0).deriveChild(0).publicKey as Uint8Array).address,
    );
  });

  it.each([
    ['ypub', MAIN, 'y', "m/49'/0'/0'", undefined, 'sh(wpkh([00000000/49h/0h/0h]'],
    ['vpub', REGTEST, 'v', "m/84'/1'/0'", undefined, 'wpkh([00000000/84h/1h/0h]'],
    ['upub', REGTEST, 'u', "m/49'/1'/0'", undefined, 'sh(wpkh([00000000/49h/1h/0h]'],
    ['tpub without origin', REGTEST, 't', "m/44'/1'/0'", undefined, 'pkh([00000000/44h/1h/0h]'],
    ['tpub with a script type', REGTEST, 't', "m/86'/1'/3'", 'tr', 'tr([00000000/86h/1h/3h]'],
    ['zpub with the same script type', MAIN, 'z', "m/84'/0'/0'", 'wpkh', 'wpkh([00000000/84h/0h/0h]'],
  ] as const)('reads a %s', (_case, network, prefix, path, scriptType, start) => {
    const { descriptor } = parseExtendedKey(network, accountKey(prefix, path).publicExtendedKey, scriptType);
    expect(descriptor.startsWith(start)).toBe(true);
  });

  it('takes the script type and the origin from an origin', () => {
    const key = accountKey('x', "m/86'/0'/0'").publicExtendedKey;
    const fp = fingerprint().toUpperCase();
    const { descriptor, parsed } = parseExtendedKey(MAIN, ` [${fp}/86'/0'/0']${key} `);
    expect(parsed.scriptType).toBe('tr');
    expect(descriptor.startsWith(`tr([${fp.toLowerCase()}/86h/0h/0h]${key}/<0;1>/*)#`)).toBe(true);
    // An origin also allows a key whose own child number is not hardened.
    const unhardened = accountKey('x', "m/84'/0'/0").publicExtendedKey;
    expect(parseExtendedKey(MAIN, `[${fp}/84h/0h/0h]${unhardened}`).parsed.scriptType).toBe('wpkh');
  });

  it.each([
    ['an unknown script type', MAIN, accountKey('x', "m/84'/0'/0'").publicExtendedKey, 'p2wpkh'],
    ['a zpub with another script type', MAIN, accountKey('z', "m/84'/0'/0'").publicExtendedKey, 'pkh'],
    [
      'an origin of another purpose than the version',
      MAIN,
      `[00000000/44h/0h/0h]${accountKey('z', "m/84'/0'/0'").publicExtendedKey}`,
      undefined,
    ],
    [
      'an origin of an unknown purpose',
      MAIN,
      `[00000000/45h/0h/0h]${accountKey('x', "m/45'/0'/0'").publicExtendedKey}`,
      undefined,
    ],
    [
      'an origin of another coin',
      MAIN,
      `[00000000/84h/1h/0h]${accountKey('x', "m/84'/0'/0'").publicExtendedKey}`,
      undefined,
    ],
    ['a mainnet key on regtest', REGTEST, accountKey('z', "m/84'/0'/0'").publicExtendedKey, undefined],
    ['a test key on mainnet', MAIN, accountKey('v', "m/84'/1'/0'").publicExtendedKey, undefined],
    ['a master key', MAIN, master('x').publicExtendedKey, undefined],
    [
      'a key without origin and an unhardened child number',
      MAIN,
      accountKey('z', "m/84'/0'/0").publicExtendedKey,
      undefined,
    ],
    ['a private extended key', MAIN, accountKey('z', "m/84'/0'/0'").privateExtendedKey, undefined],
    ['a text that is no key', MAIN, 'zpub-not-a-key', undefined],
    [
      'a key with a wrong checksum',
      MAIN,
      `${accountKey('x', "m/84'/0'/0'").publicExtendedKey.slice(0, -1)}1`,
      undefined,
    ],
    [
      'a key that is no curve point',
      MAIN,
      base58check(
        Buffer.concat([
          Buffer.from('04b24746', 'hex'),
          Buffer.from([3]),
          Buffer.alloc(4),
          Buffer.from('80000000', 'hex'),
          Buffer.alloc(32, 1),
          Buffer.from(`02${'ff'.repeat(32)}`, 'hex'),
        ]),
      ),
      undefined,
    ],
  ])('refuses %s with 400 ExtendedKeyInvalid', (_case, network, text, scriptType) => {
    expect(code(() => parseExtendedKey(network, text, scriptType))).toBe('400 ExtendedKeyInvalid');
  });

  it('knows the version pairs it encodes', () => {
    expect(Object.keys(VERSIONS)).toEqual(['x', 'y', 'z', 't', 'u', 'v']);
  });
});

describe('the script-type candidates of an extended public key', () => {
  it('admits all four script types of an xpub without origin, each as POST wallets/xpub stores it', () => {
    const key = accountKey('x', "m/84'/0'/0'").publicExtendedKey;
    const candidates = extendedKeyCandidates(MAIN, key);
    expect(candidates.map((candidate) => candidate.parsed.scriptType)).toEqual(['wpkh', 'tr', 'sh-wpkh', 'pkh']);
    for (const candidate of candidates) {
      expect(candidate.descriptor).toBe(parseExtendedKey(MAIN, key, candidate.parsed.scriptType).descriptor);
    }
  });

  it.each([
    ['a zpub', MAIN, accountKey('z', "m/84'/0'/0'").publicExtendedKey, 'wpkh'],
    ['a upub', REGTEST, accountKey('u', "m/49'/1'/0'").publicExtendedKey, 'sh-wpkh'],
    [
      'an xpub with a BIP-86 origin',
      MAIN,
      `[${fingerprint()}/86h/0h/0h]${accountKey('x', "m/86'/0'/0'").publicExtendedKey}`,
      'tr',
    ],
    [
      'a tpub with a BIP-44 origin',
      REGTEST,
      `[${fingerprint()}/44'/1'/0']${accountKey('t', "m/44'/1'/0'").publicExtendedKey}`,
      'pkh',
    ],
  ] as const)('admits the one script type that %s fixes', (_case, network, key, type) => {
    expect(extendedKeyCandidates(network, key).map((candidate) => candidate.parsed.scriptType)).toEqual([type]);
  });

  it.each([
    ['all four script types', MAIN, accountKey('x', "m/84'/0'/0'").publicExtendedKey, 4],
    ['all four script types of a test network', REGTEST, accountKey('t', "m/84'/1'/0'").publicExtendedKey, 4],
    ['the one script type of a zpub', MAIN, accountKey('z', "m/84'/0'/0'").publicExtendedKey, 1],
  ])('derives the addresses of %s, receive then change, as the wallet does', (_case, network, key, types) => {
    const candidates = extendedKeyCandidates(network, key);
    const wanted = candidates.map(({ parsed }) =>
      ([0, 1] as const).flatMap((chain) => [0, 1, 2].map((index) => deriveAddress(parsed, chain, index).address)),
    );
    expect(wanted).toHaveLength(types);
    expect(candidateAddresses(candidates, 3)).toEqual(wanted);
  });

  it('derives each key once for all script types', () => {
    const candidates = extendedKeyCandidates(MAIN, accountKey('x', "m/84'/0'/0'").publicExtendedKey);
    const derive = jest.spyOn(HDKey.prototype, 'deriveChild');
    try {
      expect(candidateAddresses(candidates, 10)).toHaveLength(4);
      // The two chains and ten keys of each.
      expect(derive).toHaveBeenCalledTimes(2 + 2 * 10);
    } finally {
      derive.mockRestore();
    }
  });

  it('refuses what POST wallets/xpub refuses with 400 ExtendedKeyInvalid', () => {
    expect(code(() => extendedKeyCandidates(MAIN, 'xpub-not-a-key'))).toBe('400 ExtendedKeyInvalid');
    expect(code(() => extendedKeyCandidates(REGTEST, accountKey('x', "m/84'/0'/0'").publicExtendedKey))).toBe(
      '400 ExtendedKeyInvalid',
    );
  });
});

describe('output descriptors of one account', () => {
  const fp = fingerprint();
  const xpub = (path: string) => accountKey('x', path).publicExtendedKey;
  const tpub = (path: string) => accountKey('t', path).publicExtendedKey;
  const withChecksum = (body: string) => `${body}#${descriptorChecksum(body)}`;

  it.each([
    [
      'wpkh with origin',
      `wpkh([${fp}/84'/0'/0']${xpub("m/84'/0'/0'")}/<0;1>/*)`,
      `[${fp}/84'/0'/0']${xpub("m/84'/0'/0'")}`,
      undefined,
    ],
    ['tr without origin', `tr(${xpub("m/86'/0'/5'")}/<0;1>/*)`, xpub("m/86'/0'/5'"), 'tr'],
    [
      'sh(wpkh) with the receive chain',
      `sh(wpkh([${fp}/49h/0h/0h]${xpub("m/49'/0'/0'")}/0/*))`,
      `[${fp}/49h/0h/0h]${xpub("m/49'/0'/0'")}`,
      undefined,
    ],
    [
      'pkh with the change chain',
      `pkh([${fp.toUpperCase()}/44H/0H/0H]${xpub("m/44'/0'/0'")}/1/*)`,
      `[${fp}/44h/0h/0h]${xpub("m/44'/0'/0'")}`,
      undefined,
    ],
    [
      'wpkh without origin, with checksum',
      withChecksum(`wpkh(${xpub("m/84'/0'/1'")}/<0;1>/*)`),
      xpub("m/84'/0'/1'"),
      'wpkh',
    ],
  ] as const)('stores %s exactly as POST wallets/xpub stores the key', (_case, text, key, type) => {
    expect(parseAccountDescriptor(MAIN, ` ${text} `).descriptor).toBe(parseExtendedKey(MAIN, key, type).descriptor);
  });

  it('stores another origin path as it is, with receive and change, and derives below the key', () => {
    const key = accountKey('x', "m/48'/0'/0'/2'");
    const { descriptor, parsed } = parseAccountDescriptor(
      MAIN,
      `wpkh([${fp.toUpperCase()}/48'/0'/0'/2']${key.publicExtendedKey}/0/*)`,
    );
    expect(descriptor).toBe(withChecksum(`wpkh([${fp}/48h/0h/0h/2h]${key.publicExtendedKey}/<0;1>/*)`));
    expect(deriveAddress(parsed, 1, 4).address).toBe(
      btc.p2wpkh(key.deriveChild(1).deriveChild(4).publicKey as Uint8Array).address,
    );
    // The account path of another network, an unhardened path, and a master key are other origins as well.
    const coin = parseAccountDescriptor(REGTEST, `wpkh([${fp}/84h/0h/0h]${tpub("m/84'/0'/0'")}/<0;1>/*)`);
    expect(coin.descriptor.startsWith(`wpkh([${fp}/84h/0h/0h]`)).toBe(true);
    expect(parseAccountDescriptor(MAIN, `pkh([${fp}/0/7]${xpub('m/0/7')}/<0;1>/*)`).parsed.origin.path).toEqual([0, 7]);
    expect(
      parseAccountDescriptor(MAIN, `tr([${fp}]${master('x').publicExtendedKey}/<0;1>/*)`).parsed.origin.path,
    ).toEqual([]);
    // A non-standard purpose on the test networks.
    expect(
      parseAccountDescriptor(REGTEST, `sh(wpkh([${fp}/45h/1h/0h]${tpub("m/45'/1'/0'")}/<0;1>/*))`).parsed.scriptType,
    ).toBe('sh-wpkh');
  });

  it('refuses a wrong checksum with 400 DescriptorChecksumInvalid', () => {
    const body = `wpkh([${fp}/84h/0h/0h]${xpub("m/84'/0'/0'")}/<0;1>/*)`;
    expect(code(() => parseAccountDescriptor(MAIN, `${body}#aaaaaaaa`))).toBe('400 DescriptorChecksumInvalid');
    expect(code(() => parseAccountDescriptor(MAIN, `${body}#${descriptorChecksum(`${body} `)}`))).toBe(
      '400 DescriptorChecksumInvalid',
    );
  });

  it.each([
    ['multisig in wsh', `wsh(sortedmulti(2,${xpub("m/48'/0'/0'/2'")}/0/*,${xpub("m/48'/0'/1'/2'")}/0/*))`],
    ['multisig in sh', `sh(multi(1,${xpub("m/45'")}/0/*))`],
    ['bare multisig', `multi(1,${xpub("m/45'")}/0/*)`],
    ['sh of pkh', `sh(pkh(${xpub("m/44'/0'/0'")}/0/*))`],
    ['wsh of a key', `wsh(pk(${xpub("m/44'/0'/0'")}/0/*))`],
    ['combo', `combo(${xpub("m/44'/0'/0'")}/0/*)`],
    ['raw', 'raw(deadbeef)'],
    ['addr', 'addr(bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4)'],
    ['a script tree', `tr(${xpub("m/86'/0'/0'")}/0/*,{pk(${COMPRESSED_G})})`],
    ['a fixed key', `wpkh(${COMPRESSED_G})`],
    ['a fixed key with origin', `wpkh([${fp}/84h/0h/0h/0/0]${COMPRESSED_G})`],
    ['an x-only key', `tr(${COMPRESSED_G.slice(2)})`],
    ['an extended key without range', `wpkh(${xpub("m/84'/0'/0'")})`],
    ['a fixed child', `wpkh(${xpub("m/84'/0'/0'")}/0/5)`],
    ['a hardened wildcard', `wpkh(${xpub("m/84'/0'/0'")}/0/*')`],
    ['a hardened wildcard with h', `wpkh(${xpub("m/84'/0'/0'")}/<0;1>/*h)`],
    ['a wildcard on the key', `wpkh(${xpub("m/84'/0'/0'")}/*)`],
    ['another chain', `wpkh(${xpub("m/84'/0'/0'")}/2/*)`],
    ['a deeper path', `wpkh(${xpub("m/84'/0'/0'")}/0/0/*)`],
    ['three chains', `wpkh(${xpub("m/84'/0'/0'")}/<0;1;2>/*)`],
    ['a miniscript', `wsh(and_v(v:pk(${COMPRESSED_G}),older(144)))`],
  ])('refuses %s with 400 DescriptorKindNotSupported', (_case, text) => {
    expect(code(() => parseAccountDescriptor(MAIN, text))).toBe('400 DescriptorKindNotSupported');
  });

  it.each([
    ['no descriptor', MAIN, 'hello'],
    ['an empty function', MAIN, 'wpkh()'],
    ['two checksums', MAIN, `wpkh(${xpub("m/84'/0'/0'")}/<0;1>/*)#aaaaaaaa#bbbbbbbb`],
    ['a checksum of a text outside the descriptor set', MAIN, `wpkh(ä)#aaaaaaaa`],
    ['a text that is no key', MAIN, `wpkh(${'z'.repeat(100)}/<0;1>/*)`],
    ['a broken range', MAIN, `wpkh(${xpub("m/84'/0'/0'")}/<0;1>/x)`],
    ['a test key on mainnet', MAIN, `wpkh([${fp}/84h/0h/0h]${tpub("m/84'/0'/0'")}/<0;1>/*)`],
    ['a mainnet key on regtest', REGTEST, `wpkh([${fp}/48h/1h/0h/2h]${xpub("m/48'/1'/0'/2'")}/<0;1>/*)`],
    ['a zpub inside a descriptor', MAIN, `wpkh(${accountKey('z', "m/84'/0'/0'").publicExtendedKey}/<0;1>/*)`],
    ['a zpub with origin', MAIN, `wpkh([${fp}/84h/0h/0h]${accountKey('z', "m/84'/0'/0'").publicExtendedKey}/<0;1>/*)`],
    ['a key not at the depth of its origin', MAIN, `wpkh([${fp}/48h/0h/0h/2h]${xpub("m/48'/0'/0'")}/<0;1>/*)`],
    ['a key not at depth 3 without origin', MAIN, `wpkh(${xpub("m/84'/0'")}/<0;1>/*)`],
    ['a key without origin and an unhardened child', MAIN, `wpkh(${xpub("m/84'/0'/0")}/<0;1>/*)`],
    ['an origin step beyond 2^31', MAIN, `wpkh([${fp}/2147483648]${xpub('m/0')}/<0;1>/*)`],
    ['a broken origin', MAIN, `wpkh([${fp}/84x]${xpub('m/0')}/<0;1>/*)`],
    ['an extra closing bracket', MAIN, `wpkh(${xpub("m/84'/0'/0'")}/0/*))`],
    ['an extra opening bracket', MAIN, `wpkh((${xpub("m/84'/0'/0'")}/0/*)`],
    ['a key in brackets', MAIN, `wpkh((${xpub("m/84'/0'/0'")}/0/*))`],
    ['a closing bracket of another kind', MAIN, `wpkh([${fp}/84h/0h/0h)${xpub("m/84'/0'/0'")}/0/*]`],
    ['an unclosed range', MAIN, `sh(wpkh(${xpub("m/49'/0'/0'")}/<0;1/*))`],
    ['an unbalanced multisig', MAIN, `wsh(sortedmulti(2,${xpub("m/48'/0'/0'/2'")}/0/*)`],
  ] as const)('refuses %s with 400 DescriptorInvalid', (_case, network, text) => {
    expect(code(() => parseAccountDescriptor(network, text))).toBe('400 DescriptorInvalid');
  });
});

describe('the addresses of a public key', () => {
  it('gives the four script types of a compressed key with their single-key descriptors', () => {
    const key = Buffer.from(COMPRESSED_G, 'hex');
    const addresses = publicKeyAddresses(MAIN, COMPRESSED_G);
    const withChecksum = (body: string) => `${body}#${descriptorChecksum(body)}`;
    expect(addresses).toEqual([
      {
        address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
        scriptType: 'wpkh',
        descriptor: withChecksum(`wpkh(${COMPRESSED_G})`),
      },
      {
        address: btc.p2tr(key.subarray(1)).address,
        scriptType: 'tr',
        descriptor: withChecksum(`tr(${COMPRESSED_G.slice(2)})`),
      },
      {
        address: '3JvL6Ymt8MVWiCNHC7oWU6nLeHNJKLZGLN',
        scriptType: 'sh-wpkh',
        descriptor: withChecksum(`sh(wpkh(${COMPRESSED_G}))`),
      },
      {
        address: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH',
        scriptType: 'pkh',
        descriptor: withChecksum(`pkh(${COMPRESSED_G})`),
      },
    ]);
    expect(publicKeyAddresses(REGTEST, COMPRESSED_G)[0].address).toBe('bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080');
  });

  it('gives only P2PKH for an uncompressed key', () => {
    expect(publicKeyAddresses(MAIN, UNCOMPRESSED_G)).toEqual([
      {
        address: '1EHNa6Q4Jz2uvNExL497mE43ikXhwF6kZm',
        scriptType: 'pkh',
        descriptor: `pkh(${UNCOMPRESSED_G})#${descriptorChecksum(`pkh(${UNCOMPRESSED_G})`)}`,
      },
    ]);
  });

  it.each([
    ['a compressed text that is no curve point', `02${'ff'.repeat(32)}`],
    ['an uncompressed text that is no curve point', `04${'ff'.repeat(64)}`],
    ['an x-only key', COMPRESSED_G.slice(2)],
    ['upper case', COMPRESSED_G.toUpperCase()],
    ['another prefix', `05${COMPRESSED_G.slice(2)}`],
  ])('refuses %s with 400 PublicKeyInvalid', (_case, text) => {
    expect(code(() => publicKeyAddresses(MAIN, text))).toBe('400 PublicKeyInvalid');
  });
});
