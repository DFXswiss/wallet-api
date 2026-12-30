import { schnorr } from '@noble/curves/secp256k1';
import { fromHex, sha256, toHex } from '../../src/waystone/p2mr';
import { WaystoneRegtestService } from '../../src/waystone/waystone-regtest.service';

// A known answer of POST prepare, computed with the BIP-340 and BIP-360 reference implementations of
// bitcoin/bips@01b72c1d9261c9c8fef2708387824180c217ee4f, independently of this service and of the device's
// implementation in DFXswiss/packages. The private key is public and worthless: SHA256('dfx.swiss/waystone-regtest/kat/v1').
const KAT = {
  privateKey: '268732d6edb7db4eb548bfa9b90930e1fed3378869d16c9a2f32e0c49023d26f',
  publicKey: 'd23ef0d0f6f46a8589629c46a3252e710f77d1ee62138cd9f10c30a190735ad1',
  leaves: [
    {
      leafVersion: 192,
      script: '20d23ef0d0f6f46a8589629c46a3252e710f77d1ee62138cd9f10c30a190735ad1ac',
      leafHash: 'de78184e0ad8d0e78e24efbeffccaa0ae47c1945c9461487dea303d4417f38ef',
      controlBlock: 'c19779aea53eae4eea7387d2389057b7140c43bacfab4e51c521d9e8ee7295d55b',
    },
    {
      leafVersion: 192,
      script: '029000b27520d23ef0d0f6f46a8589629c46a3252e710f77d1ee62138cd9f10c30a190735ad1ac',
      leafHash: '9779aea53eae4eea7387d2389057b7140c43bacfab4e51c521d9e8ee7295d55b',
      controlBlock: 'c1de78184e0ad8d0e78e24efbeffccaa0ae47c1945c9461487dea303d4417f38ef',
    },
  ],
  merkleRoot: '25beb00f0cd6329f699a80a9f562b96bf3a7f1c770add0125cdfa441f7547367',
  scriptPubKey: '522025beb00f0cd6329f699a80a9f562b96bf3a7f1c770add0125cdfa441f7547367',
  address: 'bcrt1zykltqrcv6cef76v6sz5l2c4ed0e60uw8wzkaqyjum7jyra65wdnszqk3f4',
  unsignedTx:
    '0200000001947864ae21739c63339cfd0c4f304c65790bdf837cb4ec142c8c948e768f12940000000000fdffffff02b882010000000000' +
    '22522025beb00f0cd6329f699a80a9f562b96bf3a7f1c770add0125cdfa441f75473670000000000000000216a1f6466782d7761797374' +
    '6f6e652d726567746573742d6578706572696d656e7400000000',
  sigHash: '0c5b95fb0d6c08399808ceef2dd8a1d57694d88eed8d6b672b11ae81b9059487',
  signatureAuxZero:
    'db922c875d1e83b423ae1116f168e5b37e4fe48b16614b1054b205174597c802' +
    '0511ada9a3d83e006d10c843bd95d8fef0b07ec0b6ef3f60dfb1aaa4af65454d',
};

describe('the known answer of POST prepare (BIP-340 and BIP-360 reference implementations)', () => {
  const service = new WaystoneRegtestService();
  const answer = service.prepare(KAT.publicKey);
  const verifyRequest = (signature: string) => ({
    unsignedTx: answer.spend.unsignedTx,
    prevouts: answer.spend.prevouts,
    inputIndex: 0,
    witness: [signature, answer.leaves[0].script, answer.leaves[0].controlBlock],
  });

  it('has the key of the stated private key', () => {
    expect(toHex(sha256(new TextEncoder().encode('dfx.swiss/waystone-regtest/kat/v1')))).toBe(KAT.privateKey);
    expect(toHex(schnorr.getPublicKey(fromHex(KAT.privateKey)))).toBe(KAT.publicKey);
  });

  it('answers the leaves, the output, the unsigned spend and its sigHash of the known answer', () => {
    expect(answer.leaves).toEqual(KAT.leaves);
    expect(answer.output).toEqual({ merkleRoot: KAT.merkleRoot, scriptPubKey: KAT.scriptPubKey, address: KAT.address });
    expect(answer.spend).toEqual({
      unsignedTx: KAT.unsignedTx,
      inputIndex: 0,
      prevouts: [{ amountSats: 100_000, scriptPubKey: KAT.scriptPubKey }],
      leafIndex: 0,
      hashType: 0,
      sigHash: KAT.sigHash,
    });
  });

  it('signs the sigHash to the known signature (BIP-340, all-zero aux)', () => {
    const signature = schnorr.sign(fromHex(KAT.sigHash), fromHex(KAT.privateKey), new Uint8Array(32));
    expect(toHex(signature)).toBe(KAT.signatureAuxZero);
  });

  it('verifies the known signature through leaf 0 and refuses it with its first byte flipped', () => {
    expect(service.verify(verifyRequest(KAT.signatureAuxZero))).toEqual({
      valid: true,
      leafVersion: 192,
      merkleRoot: KAT.merkleRoot,
    });
    const flipped = ((parseInt(KAT.signatureAuxZero.slice(0, 2), 16) ^ 0xff) & 0xff).toString(16).padStart(2, '0');
    expect(service.verify(verifyRequest(`${flipped}${KAT.signatureAuxZero.slice(2)}`))).toEqual({
      valid: false,
      error: 'invalid-signature',
      leafVersion: 192,
      merkleRoot: KAT.merkleRoot,
    });
  });
});
