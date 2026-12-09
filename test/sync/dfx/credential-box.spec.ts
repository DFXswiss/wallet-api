import { credentialKeyId, parseX25519PublicKey, sealCredential } from '../../../src/dfx-history/credential-seal';
import { CredentialBox } from '../../../src/sync/dfx/credential-box';
import { CREDENTIAL, testKeys } from './fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';

describe('sealed DFX history credential', () => {
  const keys = testKeys();
  const box = CredentialBox.fromEncoded(keys.privateKey, 'KEY');
  const recipient = parseX25519PublicKey(keys.publicKey, 'PUB');

  it('opens what wallet-api sealed to its key for the same account only', () => {
    const sealed = sealCredential(CREDENTIAL, ACCOUNT, recipient);
    expect(sealed.length).toBe(1 + 32 + 12 + CREDENTIAL.length + 16);
    expect(sealed.toString('utf8')).not.toContain(CREDENTIAL);
    expect(box.open(sealed, ACCOUNT)).toBe(CREDENTIAL);
    expect(box.open(sealed, OTHER)).toBeUndefined();
    // every seal is new
    expect(sealCredential(CREDENTIAL, ACCOUNT, recipient).equals(sealed)).toBe(false);
  });

  it('names the key the same on both sides', () => {
    expect(box.keyId).toBe(credentialKeyId(recipient));
    expect(box.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(box.publicKey()).toBe(keys.publicKey);
  });

  it('opens nothing that is not such a credential', () => {
    const sealed = sealCredential(CREDENTIAL, ACCOUNT, recipient);
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] ^= 1;
    const version = Buffer.from(sealed);
    version[0] = 2;
    const otherBox = CredentialBox.fromEncoded(testKeys().privateKey, 'KEY');
    expect(box.open(tampered, ACCOUNT)).toBeUndefined();
    expect(box.open(version, ACCOUNT)).toBeUndefined();
    expect(box.open(sealed.subarray(0, 61), ACCOUNT)).toBeUndefined();
    expect(otherBox.open(sealed, ACCOUNT)).toBeUndefined();
    // a sealed text that is no credential
    expect(box.open(sealCredential('not a credential', ACCOUNT, recipient), ACCOUNT)).toBeUndefined();
    // an ephemeral key of the wrong length
    expect(box.open(Buffer.concat([Buffer.from([1]), Buffer.alloc(80)]), ACCOUNT)).toBeUndefined();
  });

  it.each([
    ['too short', 'AAAA'],
    ['not base64url', `${'A'.repeat(42)}+`],
    ['padded', `${'A'.repeat(43)}=`],
  ])('refuses a key that is %s, naming the variable only', (_case, value) => {
    expect(() => CredentialBox.fromEncoded(value, 'SYNC_DFX_CREDENTIAL_KEY')).toThrow(
      'SYNC_DFX_CREDENTIAL_KEY must be a 32-byte X25519 private key in base64url',
    );
    expect(() => parseX25519PublicKey(value, 'WALLET_DFX_CREDENTIAL_PUBLIC_KEY')).toThrow(
      'WALLET_DFX_CREDENTIAL_PUBLIC_KEY must be a 32-byte X25519 public key in base64url',
    );
  });
});
