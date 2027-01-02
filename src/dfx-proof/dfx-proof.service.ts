import { secp256k1 } from '@noble/curves/secp256k1';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../common/wallet-error';
import { DfxProofDto } from './dfx-proof.dto';
import { proofText, signPersonalMessage } from './dfx-proof.signature';
import { DfxProofStore } from './dfx-proof.store';

const KEY_VARIABLE = 'WALLET_DFX_PROOF_PRIVATE_KEY';
const MESSAGE_VARIABLE = 'WALLET_DFX_PROOF_MESSAGE';

/** The private key as it is configured; an error when it is none (it never names the value). */
function parsePrivateKey(value: string): string {
  if (!/^[0-9a-f]{64}$/.test(value) || !secp256k1.utils.isValidPrivateKey(value)) {
    throw new Error(`${KEY_VARIABLE} must be a secp256k1 private key as 64 lower-case hex digits`);
  }
  return value;
}

/**
 * The signed statement that an address belongs to the wallet account (README.md, "DFX sign-in statement"): read from the
 * database of this service and signed in memory.
 */
@Injectable()
export class DfxProofService {
  private readonly key: string | undefined;
  /** Exactly as configured: the DFX API checks the signature over the same text. */
  private readonly message: string | undefined;

  constructor(
    private readonly store: DfxProofStore,
    config: ConfigService,
  ) {
    const key = config.get<string>(KEY_VARIABLE)?.trim();
    this.key = key ? parsePrivateKey(key) : undefined;
    const message = config.get<string>(MESSAGE_VARIABLE);
    this.message = message?.trim() ? message : undefined;
  }

  /**
   * 503 `DfxProofNotConfigured` without the key or the message, 404 `DfxProofAddressUnknown` for every address that is
   * not one of the account's wallets, whoever else has it.
   */
  async issue(walletAccountId: string, address: string): Promise<DfxProofDto> {
    if (!this.key || !this.message) {
      throw walletError(503, 'DfxProofNotConfigured');
    }
    if (!(await this.store.holds(walletAccountId, address))) {
      throw walletError(404, 'DfxProofAddressUnknown');
    }
    return { signature: signPersonalMessage(proofText(this.message, address), this.key) };
  }
}
