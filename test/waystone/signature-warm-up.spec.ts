import { WalletFeature } from '../../src/config/wallet-features';
import * as p2mr from '../../src/waystone/p2mr';
import * as secp521r1 from '../../src/waystone/secp521r1-schnorr';
import { warmUpSignatureCheck } from '../../src/waystone/signature-warm-up';
import { WaystoneRegtestModule } from '../../src/waystone/waystone-regtest.module';
import { featuresWith } from '../wallet-features.fixtures';

/** The first submit of a process must not pay for the tables of the two curves (README.md, "Live regtest path"). */
describe('the warm-up of the signature check', () => {
  afterEach(() => jest.restoreAllMocks());

  it('gets past every check of the form on both curves, so the arithmetic itself runs', () => {
    const k1 = jest.spyOn(p2mr, 'verifySchnorr');
    const p521 = jest.spyOn(secp521r1, 'verifyP521Schnorr');
    warmUpSignatureCheck();
    expect(k1).toHaveBeenCalled();
    expect(p521).toHaveBeenCalled();
    for (const [signature, , key] of p521.mock.calls) {
      // The nonce and the key are points, and the scalar (its top bit is 0) is below the order of the group.
      const nonce = Uint8Array.from([signature[0] & 0x0b, ...signature.slice(1, secp521r1.P521_PUBLIC_KEY_BYTES)]);
      expect([signature.length, signature[0]]).toEqual([secp521r1.P521_SIGNATURE_BYTES, 0x18]);
      expect([secp521r1.p521Point(nonce), secp521r1.p521Point(key)]).not.toContain(undefined);
    }
    for (const [signature, , key] of k1.mock.calls) {
      expect([signature.length, p2mr.isXOnlyKey(signature.slice(0, 32)), p2mr.isXOnlyKey(key)]).toEqual([
        64,
        true,
        true,
      ]);
    }
  });

  it.each([[true], [false]])('runs at the start of the service only where the feature is on (%s)', (on) => {
    const check = jest.spyOn(p2mr, 'verifySchnorr');
    const feature: WalletFeature = 'waystoneRegtest';
    new WaystoneRegtestModule(featuresWith({ [feature]: on })).onModuleInit();
    expect(check.mock.calls.length > 0).toBe(on);
  });
});
