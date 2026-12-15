import { Inject, Injectable, Optional } from '@nestjs/common';
import { ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { AuthenticateBeginResult, PasskeyService, VerifiedConfirmation } from '../passkey/passkey.service';
import { ConfirmationTarget } from '../passkey/transaction-confirmation';

export type { ConfirmationTarget, VerifiedConfirmation };

/** The provider token of {@link PasswordConfirmations} (README.md, "Transaction confirmation", "E-mail accounts"). */
export const PASSWORD_CONFIRMATIONS = Symbol('PASSWORD_CONFIRMATIONS');

/**
 * The confirmation key of an e-mail account, which has no passkey (feature `emailPasswordLogin`, wallet-api#183). The
 * provider owns the key: its storage, its algorithm and the throttle of wrong signatures. It reads the database: the
 * request never says which kind its account is. Until a provider is registered every account is checked as a passkey
 * account.
 */
export interface PasswordConfirmations {
  /** True when the account signs in with e-mail and password (it has the e-mail login row of #183). */
  isPasswordAccount(walletAccountId: string): Promise<boolean>;
  /**
   * What the device needs to derive the account's confirmation key from the entered password (for example the public
   * Argon2id parameters with their salt, the algorithm and its version); answered by `confirm/begin`.
   */
  keyParameters(walletAccountId: string): Promise<Record<string, unknown>>;
  /**
   * Verifies `signature` (as the device sent it) over the 64 challenge bytes with the account's stored public key
   * (`verifyEmailConfirmationSignature` of `src/passkey/transaction-confirmation.ts` for Ed25519), counting a wrong one
   * in the failure throttle of the e-mail login and refusing while it holds (its 429 passes on). False for an account
   * without a key.
   */
  verifyConfirmationSignature(walletAccountId: string, challenge: Buffer, signature: string): Promise<boolean>;
}

/** `POST prepare/:prepareId/confirm/begin`: WebAuthn options for a passkey account, key parameters for an e-mail one. */
export type ConfirmationBegin =
  | (AuthenticateBeginResult & { kind: 'passkey' })
  | { kind: 'password'; challenge: string; challengeId: string; keyParameters: Record<string, unknown> };

/**
 * The server check of a transaction confirmation (feature `transactionPasskeyConfirmation`, README.md, "Transaction
 * confirmation"), the one check every route that queues a signed payment calls:
 *
 * 1. before the spend lock, through `BitcoinSendService.confirmationOrQueued`, `check(account, sessionKey, target,
 *    dto.confirmation)` (null while the feature is off; 403 `TransactionConfirmationRequired` without `confirmation`,
 *    400 `TransactionConfirmationInvalid` for one that is not a fresh confirmation of this account for exactly `target`
 *    in this session; after such a refusal the payment's outgoing row is read again, and a payment an earlier attempt
 *    queued meanwhile is answered like a repeat);
 * 2. under the spend lock, right before `spend.queue(...)`, `await spend.useConfirmation(confirmed)`, which uses the
 *    challenge up in the same database transaction (400 `TransactionConfirmationInvalid` when a parallel submit used it
 *    first). A payment refused afterwards rolls that back, so its confirmation stays usable until it expires.
 *
 * A passkey account answers its challenge with a user-verified passkey assertion. An e-mail account (a
 * {@link PasswordConfirmations} provider says so, and the account has never had a passkey) answers the same bound,
 * single-use challenge with a signature of the key its device derives from the wallet password. A passkey account is
 * always checked with its assertion, whatever the provider says.
 *
 * A submit that only repeats an already queued payment, or asks for its outcome, answers before step 1: a retry of a
 * signed payment whose outcome the client does not know needs no second ceremony.
 */
@Injectable()
export class TransactionConfirmations {
  constructor(
    private readonly features: WalletFeatures,
    private readonly passkeys: PasskeyService,
    @Optional() @Inject(PASSWORD_CONFIRMATIONS) private readonly passwords?: PasswordConfirmations,
  ) {}

  get required(): boolean {
    return this.features.isEnabled('transactionPasskeyConfirmation');
  }

  /** The begin of a confirmation of `target` in this session, in the form of the account's kind. */
  async begin(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    target: ConfirmationTarget,
    origin?: string,
  ): Promise<ConfirmationBegin> {
    if (await this.isPasswordAccount(walletAccountId)) {
      const passwords = this.passwords as PasswordConfirmations;
      const keyParameters = await passwords.keyParameters(walletAccountId);
      const begun = await this.passkeys.beginPasswordConfirmation(walletAccountId, sessionKey, client, target);
      return { kind: 'password', ...begun, keyParameters };
    }
    const begun = await this.passkeys.beginConfirmation(walletAccountId, sessionKey, client, target, origin);
    return { kind: 'passkey', ...begun };
  }

  async check(
    walletAccountId: string,
    sessionKey: string | undefined,
    target: ConfirmationTarget,
    confirmation: unknown,
  ): Promise<VerifiedConfirmation | null> {
    if (!this.required) {
      return null;
    }
    if (confirmation === undefined || confirmation === null) {
      throw walletError(403, 'TransactionConfirmationRequired');
    }
    if (!sessionKey) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
    if (await this.isPasswordAccount(walletAccountId)) {
      const passwords = this.passwords as PasswordConfirmations;
      return this.passkeys.verifyPasswordConfirmation(walletAccountId, sessionKey, target, confirmation, (bytes, sig) =>
        passwords.verifyConfirmationSignature(walletAccountId, bytes, sig),
      );
    }
    return this.passkeys.verifyConfirmation(walletAccountId, sessionKey, target, confirmation);
  }

  /** An e-mail account: the provider says so and the account has never had a passkey. Never from the request. */
  private async isPasswordAccount(walletAccountId: string): Promise<boolean> {
    if (!this.passwords || !(await this.passwords.isPasswordAccount(walletAccountId))) {
      return false;
    }
    return !(await this.passkeys.hasAnyCredential(walletAccountId));
  }
}
