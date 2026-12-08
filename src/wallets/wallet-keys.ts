import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { createHash } from 'node:crypto';
import { walletError } from '../common/wallet-error';
import type { BitcoinAddressType, BitcoinNetwork } from '../bitcoin/bitcoin-network';
import {
  DescriptorScriptType,
  WalletDescriptor,
  descriptorChecksum,
  normalizedDescriptor,
  parseWalletDescriptor,
  DESCRIPTOR_SCRIPT_TYPES,
} from '../bitcoin/chain/wallet-descriptor';

/**
 * Keys of the wallets of README section "Wallets": the refusal of every private key, seed, or private extended key in
 * a request (this service never receives one in plaintext), the parsing of an extended public key into the account
 * descriptor the sync service watches, and the addresses of the public key of a private-key wallet. Pure computation:
 * nothing here reaches anything but memory.
 */

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Longest text checked as base58: a private extended key has 111 characters. */
const MAX_BASE58_LENGTH = 120;

/** The bytes of a base58check text (checksum checked and removed), or undefined for any other text. */
export function decodeBase58Check(text: string): Buffer | undefined {
  if (text.length === 0 || text.length > MAX_BASE58_LENGTH) {
    return undefined;
  }
  let value = 0n;
  for (const char of text) {
    const digit = BASE58_ALPHABET.indexOf(char);
    if (digit < 0) {
      return undefined;
    }
    value = value * 58n + BigInt(digit);
  }
  const hex = value === 0n ? '' : value.toString(16);
  const body = Buffer.from(hex.length % 2 === 1 ? `0${hex}` : hex, 'hex');
  const zeros = text.length - text.replace(/^1+/, '').length;
  const bytes = Buffer.concat([Buffer.alloc(zeros), body]);
  if (bytes.length < 5) {
    return undefined;
  }
  const payload = bytes.subarray(0, -4);
  const sha = (data: Buffer) => createHash('sha256').update(data).digest();
  return sha(sha(payload)).subarray(0, 4).equals(bytes.subarray(-4)) ? payload : undefined;
}

/** WIF versions: mainnet and the test networks. */
const WIF_VERSIONS: ReadonlySet<number> = new Set([0x80, 0xef]);

/** A serialized BIP-32 key: version 4, depth 1, parent fingerprint 4, child number 4, chain code 32, key 33. */
const EXTENDED_KEY_BYTES = 78;

/** Whether a text is a private key in a known encoding: WIF (compressed or not), or a private extended key. */
function isPrivateKeyText(text: string): boolean {
  const bytes = decodeBase58Check(text);
  if (!bytes) {
    return false;
  }
  if (WIF_VERSIONS.has(bytes[0]) && (bytes.length === 33 || (bytes.length === 34 && bytes[33] === 0x01))) {
    return true;
  }
  // A private extended key of any version (xprv, yprv, zprv, tprv, uprv, vprv, and the multisig ones): its key data
  // starts with a zero byte, where a public key starts with 2 or 3.
  return bytes.length === EXTENDED_KEY_BYTES && bytes[45] === 0x00;
}

/** Words in a row that count as a mnemonic: the shortest BIP-39 mnemonic has 12. */
const MIN_MNEMONIC_WORDS = 12;
/** What separates the pieces of a text: anything but letters, combining marks, and digits. */
const PIECE_SEPARATOR = /[^\p{L}\p{M}\p{Nd}]+/u;
/** List numbering in front of a word (`1.abandon`, `2)ability`, `3abandon`). */
const LEADING_DIGITS = /^\p{Nd}+/u;
/**
 * One word as a person writes it: in lower case, capitalised, or in capitals (at least 2 letters; every word of the
 * BIP-39 lists of cased scripts has more), or of a script without case (Japanese, Chinese, Korean; any length).
 * Combining marks belong to a word, so a mnemonic in NFKD (the form BIP-39 prescribes, with accents and dakuten as
 * marks) counts. Pieces of mixed case or of one Latin letter, which random base64url is full of, are no words.
 */
const CASED_WORD = /^(?:\p{Ll}[\p{Ll}\p{M}]*|\p{Lu}[\p{Ll}\p{M}]*|\p{Lu}[\p{Lu}\p{M}]*)$/u;
const UNCASED_WORD = /^[\p{Lo}\p{M}]+$/u;
const MIN_CASED_WORD_LETTERS = 2;
/** A Han character: each word of the Chinese BIP-39 lists is one, so each counts as a word, also without separators. */
const HAN_CHARACTER = /\p{Script=Han}/gu;
/** The keys of an object that is a list in disguise (`{ "1": "abandon", "2": "ability", ... }`). */
const INDEX_KEY = /^\d+$/;

function isWord(piece: string): boolean {
  if (UNCASED_WORD.test(piece)) {
    return true;
  }
  return CASED_WORD.test(piece) && piece.replace(/\p{M}/gu, '').length >= MIN_CASED_WORD_LETTERS;
}
/** 32 bytes in hex: a raw private key (a public key has 33 or 65). */
const RAW_PRIVATE_KEY_PATTERN = /^(?:0x)?[0-9a-fA-F]{64}$/;

/** A run of base58 characters at least as long as the shortest private key text (an uncompressed WIF, 51). */
const BASE58_RUN = /[1-9A-HJ-NP-Za-km-z]{51,}/g;

/**
 * The lengths of the base58 texts of private keys, each with the test of its first characters: an uncompressed WIF (51,
 * `5` on mainnet, `9` on the test networks), a compressed WIF (52, `K` or `L`, `c`), and a private extended key (111,
 * and 112 to be safe; `xprv`, `yprv`, `zprv`, `tprv`, `uprv`, `vprv`, and the multisig versions all end in `prv`).
 */
const KEY_WINDOWS: readonly (readonly [number, (window: string) => boolean])[] = [
  [51, (window) => window[0] === '5' || window[0] === '9'],
  [52, (window) => window[0] === 'K' || window[0] === 'L' || window[0] === 'c'],
  [111, (window) => window.startsWith('prv', 1)],
  [112, (window) => window.startsWith('prv', 1)],
];

/** Base58check decodes one scan of a request may spend; a request that needs more counts as carrying a secret. */
export const MAX_KEY_DECODES = 256;

/** What is left of the decodes of one scan ({@link MAX_KEY_DECODES}). */
export type ScanBudget = { decodes: number };

/**
 * Whether a text contains a WIF private key or a private extended key: every window of a key's length inside each run
 * of base58 characters whose first characters fit (so a key is found also with base58 characters right before or after
 * it, or inside a longer run) is decoded, until the budget is spent, which counts as a find.
 */
function containsPrivateKey(text: string, budget: ScanBudget): boolean {
  for (const run of text.match(BASE58_RUN) ?? []) {
    for (const [length, fits] of KEY_WINDOWS) {
      for (let start = 0; start + length <= run.length; start++) {
        const window = run.slice(start, start + length);
        if (fits(window)) {
          budget.decodes -= 1;
          if (budget.decodes < 0 || isPrivateKeyText(window)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * Whether the texts hold {@link MIN_MNEMONIC_WORDS} or more words ({@link isWord}) in a row: a BIP-39 mnemonic or
 * anything that looks like one, whatever separates its words (white space, commas, hyphens, underscores, full stops,
 * list numbering) and whatever stands before or after it (a label, more words). The run goes on from one text to the
 * next, so a mnemonic split over the entries of a list is found; `null` (an entry that is no text) ends it, and so does
 * any piece that is no word (mixed case, one Latin letter, a digit after its first letter). Each Han character is a
 * word of its own (Chinese mnemonics are often written without separators). Pure numbers (list
 * numbering) are skipped. A base64url ciphertext would need eleven separators between twelve such words to look like
 * one.
 */
function containsMnemonic(texts: readonly (string | null)[]): boolean {
  let run = 0;
  for (const text of texts) {
    if (text === null) {
      run = 0;
      continue;
    }
    for (const piece of text.replace(HAN_CHARACTER, ' $& ').split(PIECE_SEPARATOR)) {
      const word = piece.replace(LEADING_DIGITS, '');
      if (word === '') {
        continue;
      }
      run = isWord(word) ? run + 1 : 0;
      if (run >= MIN_MNEMONIC_WORDS) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether a text is or looks like a secret: a mnemonic (12 or more words in a row, also with punctuation, numbering,
 * other separators, or a label), 32 bytes in hex (a raw private key), or a text that contains a WIF private key or a
 * private extended key (`xprv`, `tprv`, ...), alone or inside an origin (`[fingerprint/84'/0'/0']xprv...`), a
 * descriptor (`wpkh(xprv.../<0;1>/*)`), or any other text.
 */
export function looksLikeSecret(text: string, budget: ScanBudget = { decodes: MAX_KEY_DECODES }): boolean {
  const trimmed = text.trim();
  return containsMnemonic([trimmed]) || RAW_PRIVATE_KEY_PATTERN.test(trimmed) || containsPrivateKey(trimmed, budget);
}

/** Depth of the request body walked by {@link findSecret}; deeper values are refused as well. */
const MAX_SECRET_SCAN_DEPTH = 8;

/**
 * Field names (lower case, letters only) that carry a secret and never belong in a body of these routes: a seed, a
 * private key, the personal password, a PRF output, or a key that wraps one.
 */
const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  'mnemonic',
  'seed',
  'seedphrase',
  'recoveryphrase',
  'words',
  'entropy',
  'privatekey',
  'privkey',
  'secretkey',
  'masterkey',
  'wif',
  'xprv',
  'tprv',
  'extendedprivatekey',
  'password',
  'passphrase',
  'pin',
  'prf',
  'prfoutput',
  'datakey',
  'kek',
  'secret',
]);

function isSecretFieldName(key: string): boolean {
  return SECRET_FIELD_NAMES.has(key.toLowerCase().replace(/[^a-z]/g, ''));
}

/**
 * Whether `value` carries a secret: a string (key or value, at any depth) that is or looks like one
 * ({@link looksLikeSecret}), or a field named like one (`password`, `mnemonic`, `privateKey`, ...). Nothing is
 * skipped: the device's ciphertexts are base64url, which has no white space and no base58check checksum, so they never
 * look like a secret by chance (a 64-character one could only if all its characters were hex digits). The text entries
 * of a list, or of an object whose keys are all indexes (`{ "1": "abandon", ... }`), are also read in a row: 12 or more words
 * there, one or several per entry, are a mnemonic. A body nested deeper than {@link MAX_SECRET_SCAN_DEPTH}, or one
 * that needs more than {@link MAX_KEY_DECODES} decodes, counts as one.
 */
export function findSecret(value: unknown, depth = 0, budget: ScanBudget = { decodes: MAX_KEY_DECODES }): boolean {
  if (typeof value === 'string') {
    return looksLikeSecret(value, budget);
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (depth >= MAX_SECRET_SCAN_DEPTH) {
    return true;
  }
  // Only a list, or an object whose keys are all indexes, is read as one text; the fields of any other object are read
  // one by one (a slot's `kind` and the pieces of its ciphertexts never join into a run).
  const list = Array.isArray(value) || Object.keys(value).every((key) => INDEX_KEY.test(key));
  const entries: unknown[] = list ? Object.values(value) : [];
  if (containsMnemonic(entries.map((entry) => (typeof entry === 'string' ? entry : null)))) {
    return true;
  }
  return Object.entries(value).some(
    ([key, entry]) => isSecretFieldName(key) || looksLikeSecret(key, budget) || findSecret(entry, depth + 1, budget),
  );
}

/**
 * Version bytes of the public extended keys accepted (SLIP-132): `xpub`, `ypub`, `zpub` on mainnet and `tpub`, `upub`,
 * `vpub` on the test networks. `ypub`/`upub` name BIP-49 (P2SH-P2WPKH) and `zpub`/`vpub` BIP-84 (P2WPKH); `xpub` and
 * `tpub` name no script type.
 */
const PUBLIC_VERSIONS: ReadonlyMap<number, { mainnet: boolean; scriptType?: DescriptorScriptType }> = new Map([
  [0x0488b21e, { mainnet: true }],
  [0x049d7cb2, { mainnet: true, scriptType: 'sh-wpkh' as const }],
  [0x04b24746, { mainnet: true, scriptType: 'wpkh' as const }],
  [0x043587cf, { mainnet: false }],
  [0x044a5262, { mainnet: false, scriptType: 'sh-wpkh' as const }],
  [0x045f1cf6, { mainnet: false, scriptType: 'wpkh' as const }],
]);

/** `xpub` and `tpub`, the only versions the stored descriptor uses. */
const STORED_VERSIONS = {
  main: { private: 0x0488ade4, public: 0x0488b21e },
  test: { private: 0x04358394, public: 0x043587cf },
};

/** The BIP-44 purpose of each script type, and back. */
const PURPOSES: Readonly<Record<DescriptorScriptType, number>> = Object.freeze({
  wpkh: 84,
  tr: 86,
  'sh-wpkh': 49,
  pkh: 44,
});

const WRAPPERS: Readonly<Record<DescriptorScriptType, [string, string]>> = Object.freeze({
  wpkh: ['wpkh(', ')'],
  tr: ['tr(', ')'],
  'sh-wpkh': ['sh(wpkh(', '))'],
  pkh: ['pkh(', ')'],
});

/** `[fingerprint/purpose'/coin'/account']KEY`, the origin optional; hardened steps written `'`, `h`, or `H`. */
const EXTENDED_KEY_PATTERN =
  /^(?:\[([0-9a-fA-F]{8})\/([0-9]+)['hH]\/([0-9]+)['hH]\/([0-9]+)['hH]\])?([1-9A-HJ-NP-Za-km-z]{100,120})$/;

const HARDENED = 0x80000000;

function keyInvalid(): never {
  throw walletError(400, 'ExtendedKeyInvalid');
}

export type ParsedExtendedKey = {
  /** The stored form of the account descriptor (README, `POST descriptor`), with its checksum. */
  descriptor: string;
  parsed: WalletDescriptor;
};

/**
 * Parses an extended public key of an account (depth 3) into the account descriptor of its script type
 * (`wpkh`, `tr`, `sh-wpkh`, `pkh`) for receive and change. The script type comes from the purpose of the origin when
 * there is one, else from the SLIP-132 version (`ypub`/`upub`: `sh-wpkh`, `zpub`/`vpub`: `wpkh`), else from
 * `scriptType`, else it is `pkh` (an `xpub` or `tpub` without origin, BIP-44). Every source given must agree. Without
 * origin the descriptor gets the fingerprint `00000000` and the account number of the key's child number, which must
 * be hardened. The key must be of the network (mainnet keys on `Bitcoin` only). 400 `ExtendedKeyInvalid` otherwise.
 */
export function parseExtendedKey(network: BitcoinNetwork, raw: string, scriptType?: string): ParsedExtendedKey {
  if (scriptType !== undefined && !DESCRIPTOR_SCRIPT_TYPES.includes(scriptType as DescriptorScriptType)) {
    keyInvalid();
  }
  const match = EXTENDED_KEY_PATTERN.exec(raw.trim());
  const bytes = match ? decodeBase58Check(match[5]) : undefined;
  const version = bytes?.length === EXTENDED_KEY_BYTES ? PUBLIC_VERSIONS.get(bytes.readUInt32BE(0)) : undefined;
  const mainnet = network.params.bech32 === 'bc';
  if (!match || !bytes || !version || version.mainnet !== mainnet || bytes[4] !== 3) {
    keyInvalid();
  }
  const fromOrigin =
    match[2] === undefined ? undefined : DESCRIPTOR_SCRIPT_TYPES.find((t) => PURPOSES[t] === +match[2]);
  if (match[2] !== undefined && !fromOrigin) {
    keyInvalid();
  }
  const sources = [fromOrigin, version.scriptType, scriptType as DescriptorScriptType | undefined].filter(
    (source): source is DescriptorScriptType => source !== undefined,
  );
  if (new Set(sources).size > 1) {
    keyInvalid();
  }
  const type = sources[0] ?? 'pkh';
  let key: HDKey;
  try {
    key = new HDKey({
      versions: mainnet ? STORED_VERSIONS.main : STORED_VERSIONS.test,
      depth: 3,
      parentFingerprint: bytes.readUInt32BE(5),
      index: bytes.readUInt32BE(9),
      chainCode: bytes.subarray(13, 45),
      publicKey: bytes.subarray(45, 78),
    });
  } catch {
    keyInvalid();
  }
  if (match[2] === undefined && key.index < HARDENED) {
    keyInvalid();
  }
  const fingerprint = match[1] ?? '00000000';
  const coin = match[3] ?? (mainnet ? '0' : '1');
  const account = match[4] ?? String(key.index - HARDENED);
  const [open, close] = WRAPPERS[type];
  const text = `${open}[${fingerprint}/${PURPOSES[type]}h/${coin}h/${account}h]${key.publicExtendedKey}/<0;1>/*${close}`;
  try {
    return { descriptor: normalizedDescriptor(text), parsed: parseWalletDescriptor(text, network, [type]) };
  } catch {
    keyInvalid();
  }
}

/** One fixed address of a wallet with its script type and, for a private-key wallet, its single-key descriptor. */
export type FixedAddress = {
  address: string;
  scriptType: DescriptorScriptType | Extract<BitcoinAddressType, 'sh' | 'wsh'>;
  descriptor: string | null;
};

const COMPRESSED_KEY_PATTERN = /^0[23][0-9a-f]{64}$/;
const UNCOMPRESSED_KEY_PATTERN = /^04[0-9a-f]{128}$/;

function withChecksum(body: string): string {
  return `${body}#${descriptorChecksum(body)}`;
}

/**
 * The addresses of the public key of a private-key wallet, one per script type, with their single-key descriptors: a
 * compressed key (33 bytes, hex, lower case) gives P2WPKH (`wpkh(K)`), P2TR key path with the BIP-86 tweak (`tr(X)`,
 * X the x coordinate), P2SH-P2WPKH (`sh(wpkh(K))`), and P2PKH (`pkh(K)`); an uncompressed key (65 bytes) only P2PKH,
 * the one type that takes it. 400 `PublicKeyInvalid` for anything else, also a point not on the curve.
 */
export function publicKeyAddresses(network: BitcoinNetwork, raw: string): FixedAddress[] {
  const params = network.params;
  try {
    if (COMPRESSED_KEY_PATTERN.test(raw)) {
      const key = Buffer.from(raw, 'hex');
      const xOnly = raw.slice(2);
      return [
        {
          address: btc.p2wpkh(key, params).address as string,
          scriptType: 'wpkh',
          descriptor: withChecksum(`wpkh(${raw})`),
        },
        {
          address: btc.p2tr(key.subarray(1), undefined, params).address as string,
          scriptType: 'tr',
          descriptor: withChecksum(`tr(${xOnly})`),
        },
        {
          address: btc.p2sh(btc.p2wpkh(key, params), params).address as string,
          scriptType: 'sh-wpkh',
          descriptor: withChecksum(`sh(wpkh(${raw}))`),
        },
        {
          address: btc.p2pkh(key, params).address as string,
          scriptType: 'pkh',
          descriptor: withChecksum(`pkh(${raw})`),
        },
      ];
    }
    if (UNCOMPRESSED_KEY_PATTERN.test(raw)) {
      const key = Buffer.from(raw, 'hex');
      return [
        {
          address: btc.p2pkh(key, params).address as string,
          scriptType: 'pkh',
          descriptor: withChecksum(`pkh(${raw})`),
        },
      ];
    }
  } catch {
    // A point that is not on the curve.
  }
  throw walletError(400, 'PublicKeyInvalid');
}
