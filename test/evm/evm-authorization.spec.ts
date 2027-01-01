import { secp256k1 } from '@noble/curves/secp256k1';
import { addressOf, encodeRlp } from '../../simulators/evm/transaction';
import { keccak256 } from '../../src/ens/keccak';
import { EvmAuthorization, authorityOf, authorizationDigest } from '../../src/evm/evm-authorization';
import { Hex, bytesOf } from '../../src/evm/evm-hex';

const KEY = new Uint8Array(32).fill(7);
const SIGNER = addressOf(secp256k1.getPublicKey(KEY, false));
const CONTRACT: Hex = `0x${'7c'.repeat(20)}`;

const sign = (chainId: bigint, nonce: bigint): EvmAuthorization => {
  const fields = { chainId, address: CONTRACT, nonce };
  const { r, s, recovery } = secp256k1.sign(authorizationDigest(fields), KEY);
  return { ...fields, r, s, yParity: BigInt(recovery) };
};

describe('an authorization of EIP-7702', () => {
  const bytes = (value: bigint): Buffer => {
    const hex = value === 0n ? '' : value.toString(16);
    return Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  };

  it.each([
    [0n, 0n],
    [1n, 1n],
    [127n, 128n],
    [42_161n, 256n],
    // So long that the length of the list takes a byte of its own.
    [2n ** 256n - 1n, 2n ** 64n - 1n],
  ])('is signed over its fields as RLP: chain %i, nonce %i', (chainId, nonce) => {
    // The encoder of the simulator is another one, which its signed transactions prove.
    const list = encodeRlp([bytes(chainId), bytesOf(CONTRACT), bytes(nonce)]);
    const digest = keccak256(Buffer.concat([Buffer.from([5]), list]));
    expect(authorizationDigest({ chainId, address: CONTRACT, nonce })).toEqual(digest);
    expect(authorityOf(sign(chainId, nonce))).toBe(SIGNER);
  });

  it('names nobody without a canonical signature, and somebody else for other fields', () => {
    const authorization = sign(1n, 3n);
    const { s, yParity } = authorization;
    const high = { ...authorization, s: secp256k1.CURVE.n - s, yParity: 1n - yParity };
    for (const invalid of [high, { ...authorization, r: 0n }, { ...authorization, yParity: 4n }]) {
      expect(authorityOf(invalid)).toBeNull();
    }
    expect(authorityOf({ ...authorization, nonce: 4n })).not.toBe(SIGNER);
  });
});
