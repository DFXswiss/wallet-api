import { createPrivateKey, KeyObject, randomUUID, sign } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../common/wallet-error';
import { DfxProofDto } from './dfx-proof.dto';
import { DfxProofStore } from './dfx-proof.store';

const KEY_VARIABLE = 'WALLET_DFX_PROOF_PRIVATE_KEY';
export const DFX_PROOF_LIFETIME_SECONDS = 120;

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const HEADER = encode({ alg: 'EdDSA', typ: 'dfx-web-wallet-proof+jwt' });

/** A private Ed25519 key from its PKCS#8 DER form in base64; an error otherwise (it never names the value). */
function parsePrivateKey(encoded: string): KeyObject {
  try {
    const key = createPrivateKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'pkcs8' });
    if (key.asymmetricKeyType === 'ed25519') {
      return key;
    }
  } catch {
    // malformed below
  }
  throw new Error(`${KEY_VARIABLE} must be an Ed25519 private key (PKCS#8 DER) in base64`);
}

/**
 * The statement that an address belongs to the wallet account (README.md, "DFX sign-in statement"): read from the
 * database of this service and signed in memory.
 */
@Injectable()
export class DfxProofService {
  private readonly key: KeyObject | undefined;

  constructor(
    private readonly store: DfxProofStore,
    config: ConfigService,
  ) {
    const encoded = config.get<string>(KEY_VARIABLE)?.trim();
    this.key = encoded ? parsePrivateKey(encoded) : undefined;
  }

  /**
   * 503 `DfxProofNotConfigured` without the key, 404 `DfxProofAddressUnknown` for every address that is not one of the
   * account's wallets, whoever else has it.
   */
  async issue(walletAccountId: string, address: string): Promise<DfxProofDto> {
    if (!this.key) {
      throw walletError(503, 'DfxProofNotConfigured');
    }
    if (!(await this.store.holds(walletAccountId, address))) {
      throw walletError(404, 'DfxProofAddressUnknown');
    }
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + DFX_PROOF_LIFETIME_SECONDS;
    const payload = encode({
      iss: 'dfx-wallet-api',
      aud: 'dfx-api',
      purpose: 'dfx-sign-in',
      address,
      iat,
      exp,
      jti: randomUUID(),
    });
    const signature = sign(null, Buffer.from(`${HEADER}.${payload}`), this.key).toString('base64url');
    return { proof: `${HEADER}.${payload}.${signature}`, expiresAt: new Date(exp * 1000).toISOString() };
  }
}
