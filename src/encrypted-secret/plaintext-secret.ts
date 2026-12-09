import { createHash } from 'node:crypto';
import { walletError } from '../common/wallet-error';

/**
 * The guard of the password wallet against plaintext secrets (README, section "Password wallet"): a body that carries a
 * field named like a secret, or a text shaped like a seed or a private key, is refused with 400 `PlaintextSecretRefused`
 * before anything is stored. It looks at the raw JSON body, so a field the validation pipe would drop is refused as
 * well. It cannot prove that a ciphertext is no plaintext; it refuses every plaintext form a client could send by
 * mistake: field names, recovery phrases, WIF and extended private keys, and 32-byte hex keys.
 */

/** Field names (lower case, letters only) that carry a secret and never belong in a body of these routes. */
const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  'seed',
  'words',
  'entropy',
  'privkey',
  'masterkey',
  'wif',
  'xprv',
  'pin',
  'prf',
  'kek',
  'secret',
]);
/** Words that name a secret also inside a longer field name (`newPassword`, `walletMnemonic`, `seedPhraseWords`). */
const SECRET_FIELD_WORDS = [
  'mnemonic',
  'seedphrase',
  'recoveryphrase',
  'privatekey',
  'secretkey',
  'password',
  'passphrase',
  'prfoutput',
  'datakey',
];

/** A recovery phrase: twelve or more words of letters (any script) separated by white space. */
const PHRASE = /^\p{L}+(?:\s+\p{L}+){11,}$/u;
/**
 * A raw 32-byte private key in hex, in any case, with or without `0x`. A wrapped key or ciphertext of the same length in
 * base64url uses 64 letters, digits, `-` and `_`; one made of hex digits only is too unlikely to matter.
 */
const HEX_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;
/** A base58 text as long as a WIF key (51 or 52 characters) or an extended key (111 or 112). */
const BASE58_CANDIDATE = /^[1-9A-HJ-NP-Za-km-z]{50,120}$/;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** The payload of a base58check text, or undefined when the text is not one. */
export function base58check(text: string): Buffer | undefined {
  if (!BASE58_CANDIDATE.test(text)) {
    return undefined;
  }
  let value = 0n;
  for (const character of text) {
    value = value * 58n + BigInt(BASE58_ALPHABET.indexOf(character));
  }
  const hex = value.toString(16);
  const body = Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex');
  const zeros = text.length - text.replace(/^1+/, '').length;
  // At least 50 base58 characters: always more than the 4 bytes of the checksum.
  const bytes = Buffer.concat([Buffer.alloc(zeros), body]);
  const payload = bytes.subarray(0, -4);
  const digest = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest();
  return digest.subarray(0, 4).equals(bytes.subarray(-4)) ? payload : undefined;
}

/** True for a WIF private key (mainnet 0x80, test networks 0xef) or an extended private key (BIP-32, 78 bytes). */
function isBase58PrivateKey(text: string): boolean {
  const payload = base58check(text);
  if (!payload) {
    return false;
  }
  const wif =
    (payload[0] === 0x80 || payload[0] === 0xef) &&
    (payload.length === 33 || (payload.length === 34 && payload[33] === 0x01));
  // An extended private key carries 0x00 before its 32-byte key; a public one carries 0x02 or 0x03 there.
  const extendedPrivate = payload.length === 78 && payload[45] === 0x00;
  return wif || extendedPrivate;
}

/** True when a text is shaped like a recovery phrase or a private key. */
export function looksLikePlaintextSecret(text: string): boolean {
  const trimmed = text.trim();
  return PHRASE.test(trimmed) || HEX_KEY.test(trimmed) || isBase58PrivateKey(trimmed);
}

/** True when a field name names a secret (case, digits, and separators ignored). */
export function isSecretFieldName(name: string): boolean {
  const letters = name.toLowerCase().replace(/[^a-z]/g, '');
  return SECRET_FIELD_NAMES.has(letters) || SECRET_FIELD_WORDS.some((word) => letters.includes(word));
}

/**
 * Refuses (400 `PlaintextSecretRefused`) a raw JSON body that holds, at any depth, a field named like a secret or a
 * string shaped like one. Walks the body without recursion, so a deep body cannot exhaust the stack.
 */
export function assertNoPlaintextSecret(body: unknown): void {
  const pending: unknown[] = [body];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (looksLikePlaintextSecret(value)) {
        throw walletError(400, 'PlaintextSecretRefused');
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        pending.push(item);
      }
    } else if (typeof value === 'object' && value !== null) {
      for (const [name, field] of Object.entries(value)) {
        if (isSecretFieldName(name)) {
          throw walletError(400, 'PlaintextSecretRefused');
        }
        pending.push(field);
      }
    }
  }
}
