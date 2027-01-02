import { signedMessageHash, verifySignedMessage } from '../../src/bitcoin/signed-message';
import { deviceAccountDescriptor, keyProofMessage } from '../../src/bitcoin/chain/device-account';
import { CORE, deviceKey, signMessage } from './device.fixtures';
import { accountKey, fingerprint } from './fixtures';

const REGTEST = 'BitcoinRegtest';
const { privateKey, publicKey } = deviceKey(0, 0);

describe('a Bitcoin signed message', () => {
  it('accepts what Bitcoin Core signed', () => {
    expect(verifySignedMessage(publicKey, CORE.message, CORE.signature)).toBe(true);
  });

  it('accepts the known signature with the BIP-137 header of a P2WPKH key, and only for its key and message', () => {
    expect(Buffer.from(CORE.signatureP2wpkh, 'base64')[0]).toBe(39);
    expect(verifySignedMessage(publicKey, CORE.message, CORE.signatureP2wpkh)).toBe(true);
    expect(verifySignedMessage(deviceKey(0, 1).publicKey, CORE.message, CORE.signatureP2wpkh)).toBe(false);
    expect(verifySignedMessage(publicKey, `${CORE.message}0`, CORE.signatureP2wpkh)).toBe(false);
  });

  it('accepts the BIP-137 header of a P2WPKH key with either recovery id', () => {
    const headers = new Set<number>();
    for (let index = 0; index < 32; index++) {
      const message = keyProofMessage(CORE.descriptor, index.toString(16).padStart(32, '0'));
      const signature = signMessage(privateKey, message, 39);
      headers.add(Buffer.from(signature, 'base64')[0]);
      expect(verifySignedMessage(publicKey, message, signature)).toBe(true);
    }
    expect([...headers].sort()).toEqual([39, 40]);
  });

  it('refuses the known signature in hexadecimal', () => {
    const hex = Buffer.from(CORE.signatureP2wpkh, 'base64').toString('hex');
    expect(verifySignedMessage(publicKey, CORE.message, hex)).toBe(false);
  });

  it.each([31, 35, 39])('accepts a compact signature with the header of %d', (base) => {
    expect(verifySignedMessage(publicKey, CORE.message, signMessage(privateKey, CORE.message, base))).toBe(true);
  });

  it('refuses another message, another key and the header of an uncompressed key or none', () => {
    expect(verifySignedMessage(publicKey, `${CORE.message}0`, CORE.signature)).toBe(false);
    expect(verifySignedMessage(deviceKey(0, 1).publicKey, CORE.message, CORE.signature)).toBe(false);
    for (const base of [26, 27, 43, 100]) {
      expect(verifySignedMessage(publicKey, CORE.message, signMessage(privateKey, CORE.message, base))).toBe(false);
    }
  });

  it('refuses anything that is no 65 bytes in base64', () => {
    for (const value of [undefined, null, 5, {}, '', CORE.signature.slice(4), `${CORE.signature} `, 'x'.repeat(88)]) {
      expect(verifySignedMessage(publicKey, CORE.message, value)).toBe(false);
    }
  });

  it('refuses r and s that are no signature', () => {
    for (const byte of [0x00, 0xff]) {
      const signature = Buffer.concat([Buffer.from([31]), Buffer.alloc(64, byte)]).toString('base64');
      expect(verifySignedMessage(publicKey, CORE.message, signature)).toBe(false);
    }
  });

  it('hashes no message whose length needs more than one byte', () => {
    expect(signedMessageHash('x'.repeat(252))).toHaveLength(32);
    expect(() => signedMessageHash('x'.repeat(253))).toThrow('signed message is too long');
  });
});

describe('the proof of a device account', () => {
  it('is the checksum of Bitcoin Core and the nonce, whether or not the stored text has its checksum', () => {
    expect(keyProofMessage(CORE.descriptor, CORE.nonce)).toBe(CORE.message);
    expect(keyProofMessage(`${CORE.descriptor}#${CORE.checksum}`, CORE.nonce)).toBe(CORE.message);
  });

  it('is possible only for wpkh at the BIP-84 path of the network with a master fingerprint', () => {
    expect(deviceAccountDescriptor(REGTEST, CORE.descriptor)).toMatchObject({ scriptType: 'wpkh' });
    const key = accountKey('t', "m/84'/1'/0'").publicExtendedKey;
    for (const descriptor of [
      `wpkh([00000000/84h/1h/0h]${key}/<0;1>/*)`,
      `wpkh([${fingerprint()}/44h/1h/0h]${key}/<0;1>/*)`,
      `tr([${fingerprint()}/86h/1h/0h]${key}/<0;1>/*)`,
      'nonsense',
    ]) {
      expect(deviceAccountDescriptor(REGTEST, descriptor)).toBeUndefined();
    }
    expect(deviceAccountDescriptor('Nope', CORE.descriptor)).toBeUndefined();
  });
});
