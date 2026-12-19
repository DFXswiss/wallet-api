import { createHash, randomBytes } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import type { SdkSignerObject, SdkUnsignedPackage } from '../../../../src/sync/spark/sdk-port';

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest();

/** A private key whose last byte is `n` (1: the generator G, 2: 2G, …): public test keys, never funds. */
function privateKey(n: number): Uint8Array {
  const key = new Uint8Array(32);
  key[31] = n;
  return key;
}

/**
 * A device for the simulator's tests: the Spark signer of `@dfx.swiss/wallet` in the shapes of the SDK (0.27.2), with
 * the scheme the real one uses (ECDSA over SHA-256, 64-byte compact signatures, `{ bytes }` answers). Every call is
 * recorded; `refuse` makes a method throw like a refusal of the device.
 */
export class FakeDevice {
  readonly calls: { method: string; args: unknown[] }[] = [];
  readonly refuse = new Set<string>();
  readonly identity: string;
  private readonly key: Uint8Array;

  constructor(n: number) {
    this.key = privateKey(n);
    this.identity = Buffer.from(secp256k1.getPublicKey(this.key, true)).toString('hex');
  }

  /** Signs SHA-256 of `message` with the identity key, compact. */
  sign(message: Uint8Array): number[] {
    return [...secp256k1.sign(sha256(message), this.key).toCompactRawBytes()];
  }

  /** The device's Spark signer as the SDK gets it (here directly; in the sync service through the proxy signers). */
  signer(): SdkSignerObject {
    const call =
      (method: string, answer: (...args: any[]) => unknown) =>
      async (...args: unknown[]) => {
        this.calls.push({ method, args });
        if (this.refuse.has(method)) {
          throw new Error(`signer request refused: ${method}`);
        }
        return answer(...args);
      };
    return {
      getIdentityPublicKey: call('getIdentityPublicKey', () => ({ bytes: [...Buffer.from(this.identity, 'hex')] })),
      signAuthenticationChallenge: call('signAuthenticationChallenge', (challenge: Uint8Array) => ({
        bytes: this.sign(challenge),
      })),
      signMessage: call('signMessage', (message: Uint8Array) => ({ bytes: this.sign(message) })),
      prepareLightningReceive: call('prepareLightningReceive', (request: { operatorRecipients: unknown[] }) => ({
        paymentHash: [...sha256(randomBytes(32))],
        operatorPreimagePackages: request.operatorRecipients.map(() => ({ encryptedPackage: [1] })),
      })),
      prepareClaim: call('prepareClaim', () => ({ operatorPackages: [] })),
    };
  }

  /** What the device posts for a prepared send it checked (`SparkDeviceSession.send`): its signed transfer. */
  signTransfer(unsigned: SdkUnsignedPackage): { type: 'transfer'; signed: Record<string, unknown> } {
    const prepare = unsigned.prepareTransfer as { transferId: string; operatorRecipients: unknown[] };
    return {
      type: 'transfer',
      signed: {
        operatorPackages: prepare.operatorRecipients.map(() => ({ encryptedPackage: [2] })),
        newLeafKeys: [],
        transferUserSignature: { bytes: this.sign(Buffer.from(prepare.transferId)) },
      },
    };
  }
}
