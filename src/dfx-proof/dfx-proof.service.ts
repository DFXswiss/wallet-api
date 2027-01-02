import { secp256k1 } from '@noble/curves/secp256k1';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { PasskeyService } from '../passkey/passkey.service';
import {
  AddressSigning,
  addressProofMessage,
  addressSigning,
  challengeIsFor,
  newAddressChallenge,
} from './address-signature';
import { DfxProofChallengeDto, DfxProofDto, DfxProofRequestDto } from './dfx-proof.dto';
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
 * The signed statement that an address belongs to the wallet account (README.md, "DFX sign-in statement"): the key of
 * the address signs a challenge of this service first. Everything is read from the database of this service and checked
 * and signed in memory.
 */
@Injectable()
export class DfxProofService {
  private readonly key: string | undefined;
  /** Exactly as configured: the DFX API checks the signature over the same text. */
  private readonly message: string | undefined;

  constructor(
    private readonly store: DfxProofStore,
    private readonly passkeys: PasskeyService,
    config: ConfigService,
  ) {
    const key = config.get<string>(KEY_VARIABLE)?.trim();
    this.key = key ? parsePrivateKey(key) : undefined;
    const message = config.get<string>(MESSAGE_VARIABLE);
    this.message = message?.trim() ? message : undefined;
  }

  /** The text the key of the address has to sign, with a fresh challenge bound to account, session and address. */
  async challenge(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    address: string,
  ): Promise<DfxProofChallengeDto> {
    this.configured();
    const { title } = await this.signingOf(walletAccountId, address);
    const challenge = newAddressChallenge(address);
    const expiresAt = await this.passkeys.storeAddressProof(walletAccountId, sessionKey, client, challenge);
    return {
      challenge,
      message: addressProofMessage(title, { accountId: walletAccountId, address, challenge }),
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * 403 `DfxProofInvalid` unless the key of the address signed the text of a live challenge of this account and session
   * that was made for the same address, byte for byte. The challenge is taken before the rest is checked, so each one is
   * answered once.
   */
  async issue(
    walletAccountId: string,
    sessionKey: string,
    { address, challenge, signature }: DfxProofRequestDto,
  ): Promise<DfxProofDto> {
    const { key, message } = this.configured();
    const { title, verify } = await this.signingOf(walletAccountId, address);
    const taken = await this.store.takeChallenge(walletAccountId, sessionKey, challenge);
    const text = addressProofMessage(title, { accountId: walletAccountId, address, challenge });
    if (!taken || !challengeIsFor(challenge, address) || !verify(text, signature)) {
      throw walletError(403, 'DfxProofInvalid');
    }
    return { signature: signPersonalMessage(proofText(message, address), key) };
  }

  /** 503 `DfxProofNotConfigured` without the key or the message. */
  private configured(): { key: string; message: string } {
    if (!this.key || !this.message) {
      throw walletError(503, 'DfxProofNotConfigured');
    }
    return { key: this.key, message: this.message };
  }

  /**
   * 404 `DfxProofAddressUnknown` for every address that is not one of the account's, and for a kind of address whose
   * signature this service cannot check.
   */
  private async signingOf(walletAccountId: string, address: string): Promise<AddressSigning> {
    const signing = addressSigning(address);
    if (!signing || !(await this.store.holds(walletAccountId, address))) {
      throw walletError(404, 'DfxProofAddressUnknown');
    }
    return signing;
  }
}
