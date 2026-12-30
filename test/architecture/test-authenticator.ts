import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

/**
 * A software passkey for the architecture test: a P-256 key pair that answers WebAuthn registration ("none"
 * attestation) and authentication ceremonies exactly like a platform authenticator with user verification. The
 * service verifies the answers with its real verifier, so the success path of every ceremony runs offline.
 */
export class TestAuthenticator {
  readonly credentialId: string;
  private readonly privateKey: KeyObject;
  private readonly x: Buffer;
  private readonly y: Buffer;

  constructor(
    private readonly rpId: string,
    private readonly origin: string,
  ) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    this.privateKey = privateKey;
    this.x = Buffer.from(jwk.x, 'base64url');
    this.y = Buffer.from(jwk.y, 'base64url');
    this.credentialId = randomBytes(16).toString('base64url');
  }

  /** The answer to `register/begin` options (`challenge` as the service sent it). */
  register(challenge: string): Record<string, unknown> {
    const clientDataJSON = this.clientData('webauthn.create', challenge);
    const credentialId = Buffer.from(this.credentialId, 'base64url');
    const coseKey = isoCBOR.encode(
      new Map<number, any>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, new Uint8Array(this.x)],
        [-3, new Uint8Array(this.y)],
      ]),
    );
    const length = Buffer.alloc(2);
    length.writeUInt16BE(credentialId.length);
    const authenticatorData = Buffer.concat([
      this.authenticatorData(0x45), // user present, user verified, attested credential data
      Buffer.alloc(16), // AAGUID
      length,
      credentialId,
      Buffer.from(coseKey),
    ]);
    const attestationObject = isoCBOR.encode(
      new Map<string, any>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', new Uint8Array(authenticatorData)],
      ]),
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: Buffer.from(attestationObject).toString('base64url'),
        transports: ['internal'],
      },
    };
  }

  /**
   * The answer to `authenticate/begin` or `revoke/begin` options (`challenge` as the service sent it). With
   * `userVerified: false` the authenticator signs flags that say user present only (0x01), as one without user
   * verification would; by default user present and user verified (0x05). `origin` and `rpId` make an assertion for
   * another origin (in the client data) or another relying party (its hash in the authenticator data); by default the
   * ones the authenticator was made for.
   */
  authenticate(
    challenge: string,
    options: { userVerified?: boolean; origin?: string; rpId?: string } = {},
  ): Record<string, unknown> {
    const clientDataJSON = this.clientData('webauthn.get', challenge, options.origin);
    // user present, user verified; or user present only
    const authenticatorData = this.authenticatorData(options.userVerified === false ? 0x01 : 0x05, options.rpId);
    const signature = sign(
      'sha256',
      Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]),
      this.privateKey,
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    };
  }

  private clientData(type: string, challenge: string, origin = this.origin): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
  }

  private authenticatorData(flags: number, rpId = this.rpId): Buffer {
    const rpIdHash = createHash('sha256').update(rpId).digest();
    return Buffer.concat([rpIdHash, Buffer.from([flags]), Buffer.alloc(4)]);
  }
}
