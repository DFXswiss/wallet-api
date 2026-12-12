import { HDKey } from '@scure/bip32';
import { createHash } from 'node:crypto';
import {
  MAX_SECRET_SCAN_DEPTH,
  assertNoPlaintextSecret,
  base58check,
  isSecretFieldName,
  looksLikePlaintextSecret,
} from '../../src/encrypted-secret/plaintext-secret';
import { TEST_VERSIONS } from '../sync/support/chain-fixtures';
import { b64, codeOf, passphraseSlot, payload, slot } from './fixtures';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** base58check of `payload`, written here independently of the code under test. */
function encode58check(payloadBytes: Buffer): string {
  const checksum = createHash('sha256').update(createHash('sha256').update(payloadBytes).digest()).digest();
  const bytes = Buffer.concat([payloadBytes, checksum.subarray(0, 4)]);
  let value = BigInt(`0x${bytes.toString('hex')}`);
  let text = '';
  while (value > 0n) {
    text = ALPHABET[Number(value % 58n)] + text;
    value /= 58n;
  }
  const zeros = bytes.length - bytes.toString('hex').replace(/^(00)+/, '').length / 2;
  return '1'.repeat(zeros) + text;
}

const key = Buffer.alloc(32, 0x11);
const wif = (version: number, compressed: boolean) =>
  encode58check(Buffer.concat([Buffer.from([version]), key, compressed ? Buffer.from([1]) : Buffer.alloc(0)]));
const master = HDKey.fromMasterSeed(Buffer.alloc(32, 9));
const testMaster = HDKey.fromMasterSeed(Buffer.alloc(32, 9), TEST_VERSIONS);
const words = (n: number, word = 'abandon') => Array(n).fill(word).join(' ');

const refused = (body: unknown) => codeOf(() => assertNoPlaintextSecret(body));

describe('the plaintext guard of the password wallet', () => {
  it('lets the bodies of the contract through', () => {
    const body = { id: '00000000-0000-4000-8000-0000000000d1', payload: payload(), slots: [passphraseSlot()] };
    expect(refused(body)).toBe('ok');
    expect(refused(passphraseSlot())).toBe('ok');
    expect(refused({ id: 'x', payload: payload(), slots: [slot(), passphraseSlot()] })).toBe('ok');
    for (const value of [undefined, null, 7, true, 'text', [], {}, [1, [2, ['x']]]]) {
      expect(refused(value)).toBe('ok');
    }
  });

  it('refuses a field named like a secret at any depth, in any spelling', () => {
    for (const name of [
      'mnemonic',
      'Mnemonic',
      'seed_phrase',
      'private-key',
      'PASSWORD',
      'wif',
      'xprv',
      'dataKey',
      'newPassword',
      'old_password',
      'walletMnemonic',
      'userPassphrase',
      'btcPrivateKey',
    ]) {
      expect(isSecretFieldName(name)).toBe(true);
      expect(refused({ [name]: 1 })).toBe('PlaintextSecretRefused');
    }
    expect(refused({ slots: [passphraseSlot({ kdf: { password: 'x' } })] })).toBe('PlaintextSecretRefused');
    expect(refused([{ payload: { nested: [{ passphrase: null }] } }])).toBe('PlaintextSecretRefused');
    // The fields of the bodies, and those of a WebAuthn assertion (the step-up of a password change).
    for (const name of [
      'id',
      'payload',
      'slots',
      'slot',
      'kind',
      'kdf',
      'salt',
      'wrappedKey',
      'credentialId',
      'nonce',
      'challengeId',
      'response',
      'rawId',
      'clientDataJSON',
      'authenticatorData',
      'signature',
      'userHandle',
      'clientExtensionResults',
      'authenticatorAttachment',
    ]) {
      expect(isSecretFieldName(name)).toBe(false);
    }
  });

  it('refuses a recovery phrase of twelve or more words, in any script and spacing', () => {
    for (const phrase of [
      words(12),
      words(24),
      ` ${words(12).replace(/ /g, '\n')} `,
      Array(12).fill('あいこくしん').join('　'),
    ]) {
      expect(looksLikePlaintextSecret(phrase)).toBe(true);
      expect(refused({ payload: { ciphertext: phrase } })).toBe('PlaintextSecretRefused');
    }
    expect(looksLikePlaintextSecret(words(11))).toBe(false);
    expect(looksLikePlaintextSecret(`${words(11)} 1x`)).toBe(false);
  });

  it('refuses a private key in hex, WIF, or as an extended private key', () => {
    const secrets = [
      key.toString('hex'),
      `0x${key.toString('hex').toUpperCase()}`,
      // Upper and mixed case without 0x as well.
      key.toString('hex').toUpperCase(),
      `${key.toString('hex').slice(0, 32)}${key.toString('hex').slice(32).toUpperCase()}`,
      // A 64-byte BIP-39 seed in hex, also with 0x.
      Buffer.alloc(64, 0x5a).toString('hex'),
      `0x${Buffer.alloc(64, 0x5a).toString('hex')}`,
      // The uncompressed mainnet example of the Bitcoin wiki.
      '5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ',
      wif(0x80, true),
      wif(0xef, false),
      wif(0xef, true),
      master.privateExtendedKey,
      testMaster.privateExtendedKey,
      master.derive("m/84'/0'/0'").privateExtendedKey,
    ];
    for (const secret of secrets) {
      expect(looksLikePlaintextSecret(secret)).toBe(true);
      expect(refused({ slots: [{ wrappedKey: secret }] })).toBe('PlaintextSecretRefused');
    }
  });

  it('lets public keys and other base58check texts through', () => {
    for (const text of [
      master.publicExtendedKey,
      testMaster.publicExtendedKey,
      // Another version byte, and a WIF-sized payload whose compression flag is not 0x01.
      encode58check(Buffer.concat([Buffer.from([0x81]), key])),
      encode58check(Buffer.concat([Buffer.from([0x80]), key, Buffer.from([2])])),
      // A 78-byte payload whose key does not start with the 0x00 of a private key, and one long enough but of no known
      // size.
      encode58check(Buffer.concat([Buffer.from([0x01, 0x02, 0x03, 0x04]), Buffer.alloc(74, 0x80)])),
      encode58check(Buffer.alloc(60, 0x80)),
      key.toString('hex').slice(2),
      // An uncompressed public key in hex (65 bytes) and 63 bytes in hex.
      `04${'ab'.repeat(64)}`,
      'cd'.repeat(63),
      b64(48, 3),
      // A base64url wrapped key of 48 bytes with letters outside the hex digits.
      'Q'.repeat(64),
    ]) {
      expect(looksLikePlaintextSecret(text)).toBe(false);
    }
  });

  it('decodes base58check with its leading zero bytes and checks the checksum', () => {
    const zeroLed = Buffer.concat([Buffer.alloc(2), Buffer.alloc(40, 0x42)]);
    expect(base58check(encode58check(zeroLed))).toEqual(zeroLed);
    const odd = Buffer.alloc(41, 0x0f);
    expect(base58check(encode58check(odd))).toEqual(odd);
    const valid = wif(0x80, true);
    const broken = valid.slice(0, -1) + (valid.endsWith('a') ? 'b' : 'a');
    expect(base58check(broken)).toBeUndefined();
    expect(base58check('0OIl'.repeat(15))).toBeUndefined();
    expect(base58check('short')).toBeUndefined();
  });

  it('refuses a body nested deeper than it walks, without exhausting the stack, and takes a wide one', () => {
    let deep: unknown = 'end';
    for (let n = 0; n < 100_000; n++) {
      deep = n % 2 === 0 ? [deep] : { next: deep };
    }
    expect(refused(deep)).toBe('PlaintextSecretRefused');
    // Exactly as deep as it walks: still read.
    let shallow: unknown = 'end';
    for (let n = 0; n < MAX_SECRET_SCAN_DEPTH; n++) {
      shallow = { next: shallow };
    }
    expect(refused(shallow)).toBe('ok');
    expect(refused({ next: shallow })).toBe('PlaintextSecretRefused');
    expect(refused({ items: Array(200_000).fill(0) })).toBe('ok');
  });
});
